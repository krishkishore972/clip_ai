import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Express } from "express";
import { withHttpApp } from "./helpers/http.js";
import {
  buildCurationRequest,
  validateCandidates,
  CurationFailure,
  type CurationRequest,
} from "../src/curation/contracts.js";
import {
  createCurationClient,
  loadCurationConfig,
} from "../src/curation/client.js";
import {
  CurationProcessor,
  type CurationDependencies,
} from "../src/curation/processor.js";
import type { CurationClaim } from "../src/curation/store.js";

const assetId = "a".repeat(32);
function transcript() {
  return {
    schemaVersion: 1,
    assetId,
    sourceDurationMs: 2000,
    audioStartMs: -17,
    words: [
      { word: "one", punctuatedWord: "One,", startMs: 0, endMs: 500 },
      { word: "two", startMs: 500, endMs: 1000 },
      { word: "three", startMs: 1000, endMs: 1500 },
    ],
  };
}
const constraints = {
  candidateCount: 2,
  minDurationMs: 500,
  maxDurationMs: 1500,
};
function snapshot(raw = transcript()): CurationClaim {
  const bytes = Buffer.from(JSON.stringify(raw));
  return {
    assetId,
    bucket: "bucket",
    key: `uploads/${assetId}/transcript.json`,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    sizeBytes: bytes.length,
    wordCount: raw.words.length,
    sourceDurationMs: 2000,
    constraints,
    token: "b".repeat(32),
    attempt: 1,
  };
}
const proposal = {
  startWordIndex: 0,
  endWordIndexExclusive: 2,
  title: "Title",
  hook: "Hook",
  reason: "Reason",
};
function request(): CurationRequest {
  return buildCurationRequest(transcript(), snapshot(), constraints);
}

test("curation projects saved source-relative words without applying audio offset again", () => {
  assert.deepEqual(request(), {
    transcriptHash: `sha256:${snapshot().sha256}`,
    words: [
      { index: 0, text: "One,", startMs: 0, endMs: 500 },
      { index: 1, text: "two", startMs: 500, endMs: 1000 },
      { index: 2, text: "three", startMs: 1000, endMs: 1500 },
    ],
    constraints,
  });
});

test("transcript identity, count, order, duration and word budgets fail closed", () => {
  for (const raw of [
    { ...transcript(), assetId: "c".repeat(32) },
    { ...transcript(), sourceDurationMs: 3000 },
    { ...transcript(), words: [] },
    { ...transcript(), words: [{ word: "x", startMs: -1, endMs: 1 }] },
    { ...transcript(), words: [{ word: "x", startMs: 0, endMs: 3000 }] },
    {
      ...transcript(),
      words: [
        { word: "x".repeat(513), startMs: 0, endMs: 1 },
        ...transcript().words.slice(1),
      ],
    },
    { ...transcript(), words: transcript().words.toReversed() },
  ])
    assert.throws(
      () => buildCurationRequest(raw, snapshot(), constraints),
      CurationFailure,
    );
});

test("candidates derive range timing, allow distinct overlaps and zero/fewer proposals", () => {
  const result = validateCandidates(
    {
      candidates: [
        proposal,
        {
          ...proposal,
          startWordIndex: 1,
          endWordIndexExclusive: 3,
        },
      ],
    },
    request(),
  );
  assert.equal(result[0]?.startMs, 0);
  assert.equal(result[0]?.endMs, 1000);
  assert.equal(result[1]?.startMs, 500);
  assert.equal(result[1]?.endMs, 1500);
  assert.deepEqual(validateCandidates({ candidates: [] }, request()), []);
  assert.equal(
    validateCandidates({ candidates: [proposal] }, request()).length,
    1,
  );
  const input = request();
  input.words[0]!.endMs = 1200; // Decreasing ends are legal.
  assert.equal(
    validateCandidates({ candidates: [proposal] }, input)[0]?.endMs,
    1200,
  );
});

test("invalid model proposals reject the whole batch", () => {
  for (const candidates of [
    [proposal, proposal],
    [proposal, { ...proposal, endWordIndexExclusive: 99 }],
    [{ ...proposal, startWordIndex: 2, endWordIndexExclusive: 1 }],
    [{ ...proposal, title: "" }],
    [{ ...proposal, reason: "x".repeat(1001) }],
    [{ ...proposal, title: "\0" }],
    [{ ...proposal, startMs: 0 }],
    [
      proposal,
      { ...proposal, startWordIndex: 1 },
      { ...proposal, endWordIndexExclusive: 3 },
    ],
  ])
    assert.throws(
      () => validateCandidates({ candidates }, request()),
      CurationFailure,
    );
  assert.throws(
    () =>
      validateCandidates(
        { candidates: [proposal] },
        {
          ...request(),
          constraints: { ...constraints, minDurationMs: 1100 },
        },
      ),
    CurationFailure,
  );
  assert.throws(
    () =>
      validateCandidates(
        { candidates: [proposal] },
        {
          ...request(),
          constraints: { ...constraints, maxDurationMs: 900 },
        },
      ),
    CurationFailure,
  );
});

test("private service configuration rejects credential URLs, redirects and insecure remote HTTP", () => {
  for (const url of [
    "http://remote.invalid/internal/curate",
    "https://user:password@private.invalid/internal/curate",
    "https://private.invalid/internal/curate?token=x",
    "https://private.invalid/internal/curate#secret",
    "https://private.invalid/other",
  ])
    assert.throws(
      () =>
        loadCurationConfig({
          CURATION_SERVICE_URL: url,
          CURATION_SERVICE_TOKEN: "t".repeat(32),
        }),
      CurationFailure,
    );
});

test("TypeScript client integrates with actual LLM HTTP auth/contract without model calls", async () => {
  // Runtime URL avoids compiling a second application's source into ts-api.
  const moduleUrl = new URL("../../llm/src/http/app.ts", import.meta.url).href;
  const llm = (await import(moduleUrl)) as {
    createApp(service: {
      token: string;
      curate(input: unknown, signal: AbortSignal): Promise<unknown>;
    }): Express;
  };
  const token = "t".repeat(32);
  let calls = 0;
  const app = llm.createApp({
    token,
    curate: async (input) => {
      calls++;
      assert.deepEqual(input, request());
      return { candidates: [proposal] };
    },
  });
  await withHttpApp(app, async (url) => {
    const config = {
      CURATION_SERVICE_URL: `${url}/internal/curate`,
      CURATION_SERVICE_TOKEN: token,
    };
    const output = await createCurationClient(config)(
      request(),
      new AbortController().signal,
    );
    assert.equal(validateCandidates(output, request())[0]?.endMs, 1000);
    await assert.rejects(
      createCurationClient({
        ...config,
        CURATION_SERVICE_TOKEN: "u".repeat(32),
      })(request(), new AbortController().signal),
      (error: unknown) => {
        assert.ok(error instanceof CurationFailure);
        assert.equal(error.code, "CURATION_SERVICE_AUTH");
        assert.equal(error.retryable, false);
        return true;
      },
    );
  });
  assert.equal(calls, 1);
});

for (const status of [400, 413, 429, 500, 503]) {
  test(`HTTP ${status} is classified without leaking service responses or retrying in client`, async () => {
    let calls = 0;
    const client = createCurationClient(
      {
        CURATION_SERVICE_URL: "http://localhost:8090/internal/curate",
        CURATION_SERVICE_TOKEN: "t".repeat(32),
      },
      async (_url, init) => {
        calls++;
        assert.equal(init?.redirect, "error");
        assert.equal(init?.credentials, "omit");
        return Response.json({ message: "secret-content" }, { status });
      },
    );
    await assert.rejects(
      client(request(), new AbortController().signal),
      (error: unknown) => {
        assert.ok(error instanceof CurationFailure);
        assert.equal(error.retryable, status === 429 || status >= 500);
        assert.doesNotMatch(error.message, /secret-content/);
        return true;
      },
    );
    assert.equal(calls, 1);
  });
}

test("request and response byte limits fail closed", async () => {
  let calls = 0;
  const client = createCurationClient(
    {
      CURATION_SERVICE_URL: "http://localhost:8090/internal/curate",
      CURATION_SERVICE_TOKEN: "t".repeat(32),
    },
    async () => {
      calls++;
      return new Response("x".repeat(65_537));
    },
  );
  await assert.rejects(
    client(request(), new AbortController().signal),
    CurationFailure,
  );
  const large = request();
  large.words[0]!.text = "x".repeat(1024 * 1024);
  await assert.rejects(
    client(large, new AbortController().signal),
    CurationFailure,
  );
  assert.equal(calls, 1);
});

test("invalid JSON and cancellation never leak service content", async () => {
  let calls = 0;
  const client = createCurationClient(
    {
      CURATION_SERVICE_URL: "http://localhost:8090/internal/curate",
      CURATION_SERVICE_TOKEN: "t".repeat(32),
    },
    async () => {
      calls++;
      return new Response("private invalid JSON");
    },
  );
  await assert.rejects(client(request(), AbortSignal.abort()), CurationFailure);
  assert.equal(calls, 0);
  await assert.rejects(
    client(request(), new AbortController().signal),
    (error: unknown) => {
      assert.ok(error instanceof CurationFailure);
      assert.equal(error.code, "CURATION_RESPONSE_INVALID");
      assert.equal(error.retryable, false);
      assert.doesNotMatch(error.message, /private/);
      return true;
    },
  );
});

for (const mode of [
  "success",
  "silent",
  "hash",
  "identity",
  "service",
  "invalid",
  "commit",
  "skip",
  "cancel",
] as const) {
  test(`curation processor ${mode} verifies input and cleans up without retranscribing`, async () => {
    const raw = transcript();
    if (mode === "silent") raw.words = [];
    const claim = snapshot(raw);
    if (mode === "identity") raw.assetId = "f".repeat(32);
    const bytes = Buffer.from(JSON.stringify(raw));
    if (mode === "identity") {
      claim.sha256 = createHash("sha256").update(bytes).digest("hex");
      claim.sizeBytes = bytes.length;
    }
    const root = await mkdtemp("/tmp/opencode/curation-processor-");
    const path = join(root, "transcript.json");
    await writeFile(
      path,
      mode === "hash" ? Buffer.alloc(bytes.length, 32) : bytes,
    );
    let cleaned = 0;
    let calls = 0;
    const shutdown = new AbortController();
    const outcomes: unknown[] = [];
    const deps: CurationDependencies = {
      store: {
        claim: async () => (mode === "skip" ? null : claim),
        finish: async (_claim, outcome) => {
          outcomes.push(outcome);
          if (mode === "commit") throw new Error("commit unavailable");
        },
      },
      downloader: {
        download: async () => ({
          path,
          directory: root,
          sizeBytes: bytes.length,
          cleanup: async () => {
            cleaned++;
          },
        }),
      },
      curate: async (_request, signal) => {
        calls++;
        if (mode === "cancel") {
          shutdown.abort();
          signal.throwIfAborted();
        }
        if (mode === "service")
          throw new CurationFailure("CURATION_SERVICE_UNAVAILABLE", true);
        return {
          candidates: mode === "invalid" ? [proposal, proposal] : [proposal],
        };
      },
      report: () => {},
    };
    try {
      const run = new CurationProcessor(deps).process(
        { assetId },
        shutdown.signal,
      );
      if (mode === "commit") await assert.rejects(run);
      else await run;
      assert.equal(cleaned, mode === "skip" ? 0 : 1);
      assert.equal(
        calls,
        ["skip", "silent", "hash", "identity"].includes(mode) ? 0 : 1,
      );
      if (mode === "skip") assert.deepEqual(outcomes, []);
      else {
        if (mode === "cancel") {
          assert.deepEqual(outcomes[0], {
            kind: "failed",
            code: "CURATION_IO_UNAVAILABLE",
            retryable: true,
          });
        }
        assert.equal(
          (outcomes[0] as { kind: string }).kind,
          ["success", "silent", "commit"].includes(mode) ? "ready" : "failed",
        );
        if (mode === "silent")
          assert.deepEqual(outcomes[0], { kind: "ready", candidates: [] });
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}
