import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type {
  ClaimedMedia,
  MediaClaimResult,
  MediaFinishOutcome,
} from "../src/job/media-claims.js";
import { MediaProcessor } from "../src/job/media-processor.js";
import { AudioArtifactFailure } from "../src/media/audio-upload.js";
import { DownloadFailure } from "../src/media/download.js";
import { ExtractionFailure } from "../src/media/extract-audio.js";
import { ProbeFailure } from "../src/media/probe.js";
import {
  MediaPolicyRejection,
  validateInspectedMedia,
  type ValidatedMedia,
} from "../src/media/validation-policy.js";

const assetId = "a".repeat(32);
const fakeRoot = mkdtempSync(join(tmpdir(), "ts-media-processor-"));
const fakeSource = join(fakeRoot, "source.mp4");
const fakeAudio = join(fakeRoot, "audio.wav");
writeFileSync(fakeSource, Buffer.alloc(1000));
writeFileSync(fakeAudio, Buffer.alloc(64_000));
after(() => rmSync(fakeRoot, { recursive: true, force: true }));
const claimed: ClaimedMedia = {
  assetId,
  bucket: "test-bucket",
  key: "uploads/source.mp4",
  sizeBytes: 1000,
  attempt: 1,
  token: "b".repeat(32),
  outputId: "c".repeat(32),
  wasReady: false,
};

const inspected: ValidatedMedia = validateInspectedMedia({
  sizeBytes: 1000,
  container: "mp4",
  durationSeconds: 2,
  formatStartTimeSeconds: 0,
  videoStreams: [
    {
      index: 0,
      codec: "h264",
      width: 320,
      height: 240,
      frameRate: { num: 30, den: 1 },
      rotationDegrees: 0,
      attachedPicture: false,
      startTimeSeconds: 0,
    },
  ],
  audioStreams: [
    { index: 1, codec: "aac", isDefault: true, startTimeSeconds: 0 },
  ],
});

function audio(startMs = 0) {
  return {
    path: fakeAudio,
    directory: fakeRoot,
    sizeBytes: 64_000,
    durationMs: 2000,
    contentType: "audio/wav" as const,
    codec: "pcm_s16le" as const,
    sampleRate: 16_000 as const,
    channels: 1 as const,
    selectedStreamIndex: 1,
    audioStartMs: startMs,
    sourceDurationMs: 2000,
    cleanup: async () => {},
  };
}

function harness(
  options: {
    claim?: MediaClaimResult;
    probe?: () => Promise<ValidatedMedia>;
    extract?: () => Promise<ReturnType<typeof audio>>;
    download?: (signal: AbortSignal) => Promise<{
      path: string;
      directory: string;
      sizeBytes: number;
      cleanup(): Promise<void>;
    }>;
    upload?: () => Promise<{
      bucket: string;
      key: string;
      sha256: string;
      sizeBytes: number;
      contentType: "audio/wav";
    }>;
    finishError?: Error;
    taskTimeoutMs?: number;
  } = {},
) {
  const finishes: { claimed: ClaimedMedia; outcome: MediaFinishOutcome }[] = [];
  const calls: string[] = [];
  let cleaned = 0;
  const store = {
    async claim() {
      calls.push("claim");
      return options.claim ?? { kind: "claimed" as const, media: claimed };
    },
    async finish(_claimed: ClaimedMedia, outcome: MediaFinishOutcome) {
      finishes.push({ claimed: _claimed, outcome });
      if (options.finishError) throw options.finishError;
    },
  };
  const processor = new MediaProcessor(
    {
      store,
      downloader: {
        async download(input, signal) {
          calls.push("download");
          if (options.download) return options.download(signal!);
          return {
            path: fakeSource,
            directory: fakeRoot,
            sizeBytes: 1000,
            async cleanup() {
              cleaned += 1;
            },
          };
        },
      },
      probe:
        options.probe ??
        (async () => {
          calls.push("probe");
          return inspected;
        }),
      extract:
        options.extract ??
        (async () => {
          calls.push("extract");
          return audio();
        }),
      uploader: {
        async upload(path, input) {
          calls.push("upload");
          if (options.upload) return options.upload();
          return {
            bucket: "test-bucket",
            key: input.key,
            sha256: input.sha256,
            sizeBytes: input.sizeBytes,
            contentType: "audio/wav",
          };
        },
      },
    },
    {
      taskTimeoutMs: options.taskTimeoutMs ?? 1_000,
      probeTimeoutMs: 1_000,
      extractionTimeoutMs: 1_000,
    },
  );
  return { processor, finishes, calls, cleaned: () => cleaned };
}

test("one claim validates, extracts, uploads and records separate ready outcomes", async () => {
  const h = harness();
  assert.equal(await h.processor.process({ assetId }), "processed");
  assert.deepEqual(h.calls, [
    "claim",
    "download",
    "probe",
    "extract",
    "upload",
  ]);
  assert.equal(h.finishes.length, 1);
  const outcome = h.finishes[0]!.outcome;
  assert.equal(outcome.kind, "ready");
  if (outcome.kind !== "ready") throw new Error("unreachable");
  assert.equal(outcome.metadata.durationMs, 2000);
  assert.equal(outcome.artifact.audioStartMs, 0);
  assert.equal(
    outcome.artifact.key,
    `uploads/${assetId}/derived/v1/${"c".repeat(32)}/audio.wav`,
  );
  assert.equal(h.cleaned(), 1);
});

test("only the validated assets reach extraction; policy rejection stays terminal", async () => {
  const h = harness({
    probe: async () => {
      throw new MediaPolicyRejection("AUDIO_REQUIRED");
    },
  });
  assert.equal(await h.processor.process({ assetId }), "processed");
  assert.deepEqual(h.calls, ["claim", "download"]);
  assert.deepEqual(h.finishes[0]!.outcome, {
    kind: "rejected",
    code: "AUDIO_REQUIRED",
  });
});

test("probe infrastructure failures retry without claiming a validation result", async () => {
  const h = harness({
    probe: async () => {
      throw new ProbeFailure("PROBE_TIMEOUT");
    },
  });
  await h.processor.process({ assetId });
  assert.deepEqual(h.finishes[0]!.outcome, {
    kind: "retry",
    code: "PROBE_TIMEOUT",
    metadata: undefined,
  });
});

test("download and task deadline failures retry with safe codes", async () => {
  const download = harness({
    download: async () => {
      throw new DownloadFailure("DOWNLOAD_UNAVAILABLE");
    },
  });
  await download.processor.process({ assetId });
  assert.deepEqual(download.finishes[0]!.outcome, {
    kind: "retry",
    code: "DOWNLOAD_UNAVAILABLE",
    metadata: undefined,
  });

  const timeout = harness({
    taskTimeoutMs: 20,
    download: (signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener(
          "abort",
          () => reject(new DownloadFailure("DOWNLOAD_CANCELED")),
          { once: true },
        );
      }),
  });
  await timeout.processor.process({ assetId });
  assert.deepEqual(timeout.finishes[0]!.outcome, {
    kind: "retry",
    code: "TASK_TIMEOUT",
    metadata: undefined,
  });
});

test("extraction failures never become validation rejections", async () => {
  const permanent = harness({
    extract: async () => {
      throw new ExtractionFailure("EXTRACTION_INVALID_OUTPUT");
    },
  });
  await permanent.processor.process({ assetId });
  const outcome = permanent.finishes[0]!.outcome;
  assert.equal(outcome.kind, "prep_failed");
  assert.ok(outcome.kind === "prep_failed");
  assert.equal(outcome.metadata.audioStreams.length, 1);

  const retryable = harness({
    extract: async () => {
      throw new ExtractionFailure("EXTRACTION_FAILED");
    },
  });
  await retryable.processor.process({ assetId });
  assert.equal(retryable.finishes[0]!.outcome.kind, "retry");
  assert.ok(
    "metadata" in retryable.finishes[0]!.outcome &&
      retryable.finishes[0]!.outcome.metadata,
  );
});

test("artifact verification failures are terminal but upload outages retry", async () => {
  const verify = harness({
    upload: async () => {
      throw new AudioArtifactFailure("AUDIO_ARTIFACT_VERIFY");
    },
  });
  await verify.processor.process({ assetId });
  assert.equal(verify.finishes[0]!.outcome.kind, "prep_failed");

  const unavailable = harness({
    upload: async () => {
      throw new AudioArtifactFailure("AUDIO_ARTIFACT_UNAVAILABLE");
    },
  });
  await unavailable.processor.process({ assetId });
  assert.equal(unavailable.finishes[0]!.outcome.kind, "retry");
  const retry = unavailable.finishes[0]!.outcome;
  assert.ok(retry.kind === "retry");
  assert.equal(retry.metadata?.durationMs, 2000);
});

test("skips invalid payloads, busy claims and does not fabricate work", async () => {
  const invalid = harness();
  assert.equal(await invalid.processor.process({ assetId: "bad" }), "skipped");
  assert.deepEqual(invalid.calls, []);

  const busy = harness({ claim: { kind: "busy" } });
  assert.equal(await busy.processor.process({ assetId }), "skipped");
  assert.deepEqual(busy.calls, ["claim"]);

  const skip = harness({ claim: { kind: "skip" } });
  assert.equal(await skip.processor.process({ assetId }), "skipped");
  assert.deepEqual(skip.calls, ["claim"]);
});

test("a failed database finish propagates for retry and still cleans local files", async () => {
  const failure = new Error("database unavailable");
  const h = harness({ finishError: failure });
  await assert.rejects(h.processor.process({ assetId }), failure);
  assert.equal(h.finishes.length, 1);
  assert.equal(h.finishes[0]!.outcome.kind, "ready");
  assert.equal(h.cleaned(), 1);
});
