import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { DeepgramClient } from "@deepgram/sdk";
import {
  normalizeTranscript,
  timingDiagnosticSchema,
  TranscriptionFailure,
} from "../src/transcription/contracts.js";
import {
  boundedDeepgramFetch,
  createDeepgramTranscriber,
} from "../src/transcription/deepgram.js";
import {
  TranscriptProcessor,
  type TranscriptDependencies,
} from "../src/transcription/processor.js";
import type { TranscriptClaim } from "../src/transcription/store.js";
import {
  HeadObjectCommand,
  PutObjectCommand,
  type S3Client,
} from "@aws-sdk/client-s3";
import { createTranscriptUploader } from "../src/transcription/artifact.js";

const claim: TranscriptClaim = {
  assetId: "a".repeat(32),
  bucket: "bucket",
  key: "audio.wav",
  sha256: createHash("sha256").update("wav").digest("hex"),
  sizeBytes: 3,
  audioStartMs: 300,
  sourceDurationMs: 2000,
  token: "b".repeat(32),
  outputId: "c".repeat(32),
  attempt: 1,
};
function response() {
  return {
    metadata: { duration: 1, channels: 1 },
    results: {
      channels: [
        {
          alternatives: [
            {
              transcript: "Hello.",
              words: [
                {
                  word: "hello",
                  punctuated_word: "Hello.",
                  start: 0,
                  end: 0.5,
                  confidence: 0.9,
                },
              ],
            },
          ],
        },
      ],
    },
  };
}

test("transcript normalization preserves source offset and integer word times", () => {
  const { document } = normalizeTranscript(response(), claim);
  assert.equal(document.words[0]?.startMs, 300);
  assert.equal(document.words[0]?.endMs, 800);
  assert.equal(document.model, "nova-3");
  assert.equal(document.requestedLanguage, "multi");
});

for (const reason of [
  "WORD_REVERSED",
  "WORD_AFTER_AUDIO",
  "WORD_BEFORE_SOURCE",
  "WORD_COLLAPSED",
  "WORD_AFTER_SOURCE",
  "WORDS_OUT_OF_ORDER",
] as const) {
  test(`timing diagnostics identify ${reason} without including spoken content`, () => {
    const raw = response();
    const input = { ...claim };
    const words = raw.results.channels[0]!.alternatives[0]!.words;
    const first = words[0]!;
    if (reason === "WORD_REVERSED") first.end = 0;
    if (reason === "WORD_AFTER_AUDIO") first.end = 3.001;
    if (reason === "WORD_BEFORE_SOURCE") input.audioStartMs = -17;
    if (reason === "WORD_COLLAPSED") first.end = 0.0001;
    if (reason === "WORD_AFTER_SOURCE") input.sourceDurationMs = 300;
    if (reason === "WORDS_OUT_OF_ORDER") {
      first.start = 0.2;
      words.push({ ...first, start: 0.1, end: 0.3 });
    }
    assert.throws(
      () => normalizeTranscript(raw, input),
      (error: unknown) => {
        assert.ok(error instanceof TranscriptionFailure);
        assert.equal(error.code, "TRANSCRIPT_TIMING_INVALID");
        assert.equal(error.retryable, false);
        assert.equal(error.timing?.reason, reason);
        assert.equal(
          error.timing?.wordIndex,
          reason === "WORDS_OUT_OF_ORDER" ? 1 : 0,
        );
        assert.ok(timingDiagnosticSchema.safeParse(error.timing).success);
        assert.doesNotMatch(
          JSON.stringify(error.timing),
          /hello|Hello|transcript|bucket|key|token/,
        );
        if (reason === "WORD_BEFORE_SOURCE") {
          assert.equal(error.timing?.sourceStartMs, -17);
          assert.equal(error.timing?.providerStartMs, 0);
          assert.equal(error.timing?.audioOffsetMs, -17);
        }
        return true;
      },
    );
  });
}

test("diagnostics strip unknown content and reject nonfinite numbers or arbitrary reasons", () => {
  let timing: unknown;
  try {
    normalizeTranscript(response(), { ...claim, audioStartMs: -17 });
  } catch (error) {
    assert.ok(error instanceof TranscriptionFailure);
    timing = error.timing;
  }
  const safe = timingDiagnosticSchema.parse(timing);
  assert.deepEqual(
    timingDiagnosticSchema.parse({
      ...safe,
      transcript: "private-content",
      token: "secret",
    }),
    safe,
  );
  assert.equal(
    timingDiagnosticSchema.safeParse({ ...safe, sourceEndMs: Infinity })
      .success,
    false,
  );
  assert.equal(
    timingDiagnosticSchema.safeParse({ ...safe, reason: "private-content" })
      .success,
    false,
  );
});

test("valid silence is a ready empty transcript", () => {
  const raw = response();
  raw.results.channels[0]!.alternatives[0] = { transcript: "", words: [] };
  assert.equal(normalizeTranscript(raw, claim).document.words.length, 0);
});

for (const boundary of ["audio", "source"] as const) {
  for (const overrunMs of [0, 518, 1999, 2000, 2000.1]) {
    test(`${boundary} end overrun ${overrunMs} ms: cap only within two seconds`, () => {
      const raw = response();
      raw.metadata.duration = boundary === "audio" ? 1 : 10;
      const limitMs = boundary === "audio" ? 1000 : 2000;
      const word = raw.results.channels[0]!.alternatives[0]!.words[0]!;
      word.start = (limitMs - 200) / 1000;
      word.end = (limitMs + overrunMs) / 1000;
      const input = {
        ...claim,
        audioStartMs: 0,
        sourceDurationMs: boundary === "audio" ? 10_000 : limitMs,
      };
      const before = structuredClone(raw);
      if (overrunMs > 2000) {
        assert.throws(
          () => normalizeTranscript(raw, input),
          (error: unknown) => {
            assert.ok(error instanceof TranscriptionFailure);
            assert.equal(
              error.timing?.reason,
              boundary === "audio" ? "WORD_AFTER_AUDIO" : "WORD_AFTER_SOURCE",
            );
            return true;
          },
        );
      } else {
        const corrected = normalizeTranscript(raw, input).document.words[0]!;
        assert.equal(corrected.startMs, limitMs - 200);
        assert.equal(corrected.endMs, limitMs);
      }
      assert.deepEqual(raw, before);
    });
  }
}

test("reported 534.64 ms audio overrun caps at the earlier mapped audio boundary", () => {
  const raw = response();
  raw.metadata.duration = 402.117;
  const word = raw.results.channels[0]!.alternatives[0]!.words[0]!;
  word.start = 401.77164;
  word.end = 402.65164;
  const corrected = normalizeTranscript(raw, {
    ...claim,
    audioStartMs: -17,
    sourceDurationMs: 402117,
  }).document.words[0]!;
  assert.equal(corrected.startMs, 401755);
  assert.equal(corrected.endMs, 402100);
});

test("positive offset caps at source boundary when it is earlier than audio end", () => {
  const raw = response();
  raw.results.channels[0]!.alternatives[0]!.words[0]!.end = 1.2;
  const corrected = normalizeTranscript(raw, {
    ...claim,
    sourceDurationMs: 1100,
  }).document.words[0]!;
  assert.equal(corrected.startMs, 300);
  assert.equal(corrected.endMs, 1100);
});

for (const boundary of ["audio", "source", "rounded"] as const) {
  test(`end tolerance never admits a word starting outside ${boundary} boundary`, () => {
    const raw = response();
    const word = raw.results.channels[0]!.alternatives[0]!.words[0]!;
    const input = { ...claim, audioStartMs: 0 };
    if (boundary === "audio") {
      word.start = 1;
      word.end = 1.1;
    } else if (boundary === "source") {
      raw.metadata.duration = 10;
      word.start = 2;
      word.end = 2.1;
    } else {
      word.start = 0.9996;
      word.end = 1.001;
    }
    assert.throws(() => normalizeTranscript(raw, input), TranscriptionFailure);
  });
}

test("normalization rejects malformed, reversed, nonfinite and out-of-source timing", () => {
  for (const value of [null, {}, { ...response(), metadata: { channels: 2 } }])
    assert.throws(
      () => normalizeTranscript(value, claim),
      TranscriptionFailure,
    );
  for (const end of [-1, 0, Infinity, 3.001]) {
    const raw = response();
    raw.results.channels[0]!.alternatives[0]!.words[0]!.end = end;
    assert.throws(() => normalizeTranscript(raw, claim), TranscriptionFailure);
  }
  assert.throws(
    () => normalizeTranscript(response(), { ...claim, audioStartMs: -100 }),
    TranscriptionFailure,
  );
  assert.throws(
    () => normalizeTranscript(response(), { ...claim, sourceDurationMs: 300 }),
    TranscriptionFailure,
  );
});

test("SDK sends WAV, approved query options, and no encoding/sample_rate", async () => {
  const root = await mkdtemp("/tmp/opencode/transcript-sdk-");
  const path = join(root, "audio.wav");
  await writeFile(path, "wav");
  let calls = 0;
  const client = new DeepgramClient({
    apiKey: "offline-test-only",
    maxRetries: 0,
    logging: { silent: true },
    fetch: async (url, init) => {
      calls++;
      const target = new URL(String(url));
      assert.equal(target.origin, "https://api.deepgram.com");
      assert.equal(target.searchParams.get("model"), "nova-3");
      assert.equal(target.searchParams.get("language"), "multi");
      assert.equal(target.searchParams.get("punctuate"), "true");
      assert.equal(target.searchParams.get("smart_format"), "true");
      assert.equal(target.searchParams.has("encoding"), false);
      assert.equal(target.searchParams.has("sample_rate"), false);
      assert.equal(new Headers(init?.headers).get("content-type"), "audio/wav");
      return Response.json(response());
    },
  });
  try {
    await createDeepgramTranscriber(client)(path, new AbortController().signal);
    assert.equal(calls, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

for (const status of [400, 401, 403, 429, 500]) {
  test(`SDK safely classifies HTTP ${status} without automatic retries`, async () => {
    const root = await mkdtemp("/tmp/opencode/transcript-sdk-");
    const path = join(root, "audio.wav");
    await writeFile(path, "wav");
    let calls = 0;
    const client = new DeepgramClient({
      apiKey: "offline-test-only",
      logging: { silent: true },
      fetch: async () => {
        calls++;
        return Response.json({ message: "private-data" }, { status });
      },
    });
    try {
      await assert.rejects(
        createDeepgramTranscriber(client)(path, new AbortController().signal),
        (error: unknown) => {
          assert.ok(error instanceof TranscriptionFailure);
          assert.equal(error.retryable, status === 429 || status === 500);
          assert.doesNotMatch(error.message, /private-data/);
          return true;
        },
      );
      assert.equal(calls, 1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}

for (const mode of [
  "success",
  "provider",
  "hash",
  "upload",
  "commit",
  "skip",
  "timing",
] as const) {
  test(`processor ${mode}: cleanup, outcomes and no duplicate provider call`, async () => {
    const root = await mkdtemp("/tmp/opencode/transcript-processor-");
    const path = join(root, "audio.wav");
    await writeFile(path, mode === "hash" ? "bad" : "wav");
    let cleaned = 0;
    let calls = 0;
    const outcomes: unknown[] = [];
    const events: { event: string; assetId: string; timing: unknown }[] = [];
    const deps: TranscriptDependencies = {
      store: {
        claim: async () =>
          mode === "skip"
            ? null
            : mode === "timing"
              ? { ...claim, audioStartMs: -17 }
              : claim,
        finish: async (_claim, outcome) => {
          outcomes.push(outcome);
          if (mode === "commit") throw new Error("commit unavailable");
        },
      },
      downloader: {
        download: async () => ({
          path,
          directory: root,
          sizeBytes: 3,
          cleanup: async () => {
            cleaned++;
          },
        }),
      },
      transcribe: async () => {
        calls++;
        if (mode === "provider")
          throw new TranscriptionFailure("TRANSCRIPT_PROVIDER_AUTH");
        return response();
      },
      upload: async (key, bytes, sha256) => {
        assert.match(key, /\/transcript\.json$/);
        assert.equal(createHash("sha256").update(bytes).digest("hex"), sha256);
        if (mode === "upload") throw new Error("unavailable");
      },
      report: (event, assetId, timing) => {
        events.push({ event, assetId, timing });
      },
    };
    try {
      const run = new TranscriptProcessor(deps).process({
        assetId: claim.assetId,
      });
      if (mode === "commit") await assert.rejects(run);
      else await run;
      assert.equal(cleaned, mode === "skip" ? 0 : 1);
      assert.equal(calls, ["skip", "hash"].includes(mode) ? 0 : 1);
      const rejected = events.filter(
        ({ event }) => event === "TRANSCRIPT_TIMING_REJECTED",
      );
      assert.equal(rejected.length, mode === "timing" ? 1 : 0);
      if (mode === "timing") {
        assert.equal(rejected[0]?.assetId, claim.assetId);
        assert.equal(
          timingDiagnosticSchema.parse(rejected[0]?.timing).sourceStartMs,
          -17,
        );
        assert.doesNotMatch(
          JSON.stringify(events),
          /Hello|hello|secret|audio\.wav/,
        );
        assert.deepEqual(outcomes[0], {
          kind: "failed",
          code: "TRANSCRIPT_TIMING_INVALID",
          retryable: false,
        });
      }
      if (mode === "skip") assert.deepEqual(outcomes, []);
      else
        assert.equal(
          (outcomes[0] as { kind: string }).kind,
          ["success", "commit"].includes(mode) ? "ready" : "failed",
        );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}

test("transcript uploader uses checksum and verifies S3 identity before success", async () => {
  const bytes = Buffer.from("{}");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  let calls = 0;
  const client = {
    send: async (command: unknown) => {
      calls++;
      if (command instanceof PutObjectCommand) {
        assert.equal(command.input.ContentType, "application/json");
        assert.equal(command.input.ContentLength, bytes.length);
        assert.equal(
          command.input.ChecksumSHA256,
          Buffer.from(sha256, "hex").toString("base64"),
        );
        return {};
      }
      assert.ok(command instanceof HeadObjectCommand);
      return {
        ContentType: "application/json",
        ContentLength: bytes.length,
        Metadata: { sha256 },
      };
    },
  } as unknown as S3Client;
  const key = `uploads/${claim.assetId}/derived/v1/${claim.outputId}/transcript.json`;
  await createTranscriptUploader(client, claim.bucket)(
    key,
    bytes,
    sha256,
    new AbortController().signal,
  );
  assert.equal(calls, 2);
  await assert.rejects(
    createTranscriptUploader(client, claim.bucket)(
      "untrusted",
      bytes,
      sha256,
      new AbortController().signal,
    ),
  );
  assert.equal(calls, 2);
  const mismatch = {
    send: async () => ({ ContentLength: 1 }),
  } as unknown as S3Client;
  await assert.rejects(
    createTranscriptUploader(mismatch, claim.bucket)(
      key,
      bytes,
      sha256,
      new AbortController().signal,
    ),
  );
});

test("provider transport rejects redirects/endpoints and bounds response bytes", async (t) => {
  let calls = 0;
  t.mock.method(
    globalThis,
    "fetch",
    async (_input: unknown, init?: RequestInit) => {
      calls++;
      assert.equal(init?.redirect, "error");
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(16_777_216));
            controller.enqueue(new Uint8Array(1));
            controller.close();
          },
        }),
      );
    },
  );
  await assert.rejects(
    boundedDeepgramFetch("https://untrusted.invalid/v1/listen"),
  );
  assert.equal(calls, 0);
  await assert.rejects(
    boundedDeepgramFetch("https://api.deepgram.com/v1/listen"),
    TranscriptionFailure,
  );
  assert.equal(calls, 1);
});
