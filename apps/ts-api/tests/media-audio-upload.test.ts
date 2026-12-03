import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import {
  HeadObjectCommand,
  PutObjectCommand,
  type S3Client,
} from "@aws-sdk/client-s3";
import {
  AudioArtifactFailure,
  createAudioDerivativeKey,
  hashLocalFile,
  S3AudioUploader,
  type AudioArtifactFailureCode,
} from "../src/media/audio-upload.js";

const assetId = "a".repeat(32);
const outputId = "b".repeat(32);
const key = `uploads/${assetId}/derived/v1/${outputId}/audio.wav`;
const bytes = Buffer.from("RIFF-test-audio-derivative");
const sha256 = createHash("sha256").update(bytes).digest("hex");

async function source(t: { after(fn: () => Promise<void>): void }) {
  const root = await mkdtemp("/tmp/opencode/ts-audio-upload-");
  const path = join(root, "audio.wav");
  await writeFile(path, bytes, { mode: 0o400 });
  t.after(async () => rm(root, { recursive: true, force: true }));
  return { root, path };
}

type Stored = {
  bytes: Buffer;
  contentType: string | undefined;
  metadata: Record<string, string> | undefined;
};

function fakeClient(options: {
  failPut?: Error;
  head?: Partial<{
    ContentLength: number;
    ContentType: string;
    Metadata: Record<string, string>;
    ChecksumSHA256: string;
  }>;
  hang?: boolean;
}) {
  const calls: string[] = [];
  const objects = new Map<string, Stored>();
  const client = {
    async send(command: unknown) {
      if (options.hang) return new Promise<never>(() => {});
      if (command instanceof PutObjectCommand) {
        calls.push("PUT");
        if (options.failPut) throw options.failPut;
        const input = command.input;
        const chunks: Buffer[] = [];
        if (!(input.Body instanceof Readable)) {
          throw new Error("Expected a stream body");
        }
        for await (const chunk of input.Body) chunks.push(Buffer.from(chunk));
        objects.set(input.Key!, {
          bytes: Buffer.concat(chunks),
          contentType: input.ContentType,
          metadata: input.Metadata,
        });
        return {};
      }
      if (command instanceof HeadObjectCommand) {
        calls.push("HEAD");
        const stored = objects.get(command.input.Key!);
        return {
          ContentLength: stored?.bytes.length,
          ContentType: stored?.contentType,
          Metadata: stored?.metadata,
          ...options.head,
        };
      }
      throw new Error("Unexpected S3 command");
    },
  } as unknown as S3Client;
  return { client, calls, objects };
}

function fails(code: AudioArtifactFailureCode) {
  return (error: unknown) => {
    assert.ok(error instanceof AudioArtifactFailure);
    assert.equal(error.code, code);
    assert.equal(error.message, code);
    assert.equal(error.cause, undefined);
    return true;
  };
}

test("hashes an immutable local file without loading it into memory", async (t) => {
  const { path } = await source(t);
  assert.equal(await hashLocalFile(path, bytes.length), sha256);
  await assert.rejects(
    hashLocalFile(path, bytes.length + 1),
    fails("AUDIO_ARTIFACT_INVALID"),
  );
  await assert.rejects(hashLocalFile(path, 0), fails("AUDIO_ARTIFACT_INVALID"));
  await assert.rejects(
    hashLocalFile(join("/tmp/opencode", "missing-audio"), bytes.length),
    fails("AUDIO_ARTIFACT_LOCAL"),
  );
  await assert.rejects(
    hashLocalFile(path, bytes.length, AbortSignal.abort()),
    fails("AUDIO_ARTIFACT_CANCELED"),
  );
});

test("uploads one verified private WAV object with checksum and metadata", async (t) => {
  const { path } = await source(t);
  const f = fakeClient({});
  const uploader = new S3AudioUploader(f.client, { bucket: "audio-bucket" });
  const artifact = await uploader.upload(path, {
    sizeBytes: bytes.length,
    sha256,
    key,
  });
  assert.deepEqual(artifact, {
    bucket: "audio-bucket",
    key,
    sha256,
    sizeBytes: bytes.length,
    contentType: "audio/wav",
  });
  assert.deepEqual(f.calls, ["PUT", "HEAD"]);
  const stored = f.objects.get(key);
  assert.ok(stored);
  assert.deepEqual(stored.bytes, bytes);
  assert.equal(stored.contentType, "audio/wav");
  assert.equal(stored.metadata?.sha256, sha256);
});

test("rejects invalid keys, stale files and mismatched upload verification", async (t) => {
  const { path } = await source(t);
  const f = fakeClient({});
  const uploader = new S3AudioUploader(f.client, { bucket: "audio-bucket" });
  await assert.rejects(
    uploader.upload(path, {
      sizeBytes: bytes.length,
      sha256,
      key: `uploads/${assetId}/derived/v1/${outputId}/other.wav`,
    }),
    fails("AUDIO_ARTIFACT_INVALID"),
  );
  await assert.rejects(
    uploader.upload(path, {
      sizeBytes: bytes.length + 1,
      sha256,
      key,
    }),
    fails("AUDIO_ARTIFACT_INVALID"),
  );
  const verify = fakeClient({
    head: { Metadata: { sha256: "c".repeat(64) } },
  });
  await assert.rejects(
    new S3AudioUploader(verify.client, { bucket: "audio-bucket" }).upload(
      path,
      {
        sizeBytes: bytes.length,
        sha256,
        key,
      },
    ),
    fails("AUDIO_ARTIFACT_VERIFY"),
  );
  assert.deepEqual(verify.calls, ["PUT", "HEAD"]);
  const link = join(await mkdtemp("/tmp/opencode/ts-audio-link-"), "link");
  await symlink(path, link);
  await assert.rejects(
    uploader.upload(link, { sizeBytes: bytes.length, sha256, key }),
    fails("AUDIO_ARTIFACT_INVALID"),
  );
  assert.deepEqual(f.calls, []);
});

test("upload failures stay sanitized and bounded", async (t) => {
  const { path } = await source(t);
  const denied = fakeClient({ failPut: new Error("secret access details") });
  await assert.rejects(
    new S3AudioUploader(denied.client, { bucket: "b" }).upload(path, {
      sizeBytes: bytes.length,
      sha256,
      key,
    }),
    (error: unknown) => {
      assert.ok(error instanceof AudioArtifactFailure);
      assert.equal(error.code, "AUDIO_ARTIFACT_UNAVAILABLE");
      assert.ok(!JSON.stringify(error).includes("secret access details"));
      return true;
    },
  );

  const hanging = fakeClient({ hang: true });
  await assert.rejects(
    new S3AudioUploader(hanging.client, {
      bucket: "b",
      timeoutMs: 100,
    }).upload(path, { sizeBytes: bytes.length, sha256, key }),
    fails("AUDIO_ARTIFACT_TIMEOUT"),
  );
  await assert.rejects(
    new S3AudioUploader(hanging.client, { bucket: "b" }).upload(
      path,
      { sizeBytes: bytes.length, sha256, key },
      AbortSignal.abort(),
    ),
    fails("AUDIO_ARTIFACT_CANCELED"),
  );
});

test("derived keys are constructed only from validated internal IDs", () => {
  assert.equal(createAudioDerivativeKey(assetId, outputId), key);
  assert.throws(
    () => createAudioDerivativeKey("../asset", outputId),
    fails("AUDIO_ARTIFACT_INVALID"),
  );
  assert.throws(
    () => createAudioDerivativeKey(assetId, "B".repeat(32)),
    fails("AUDIO_ARTIFACT_INVALID"),
  );
});

test("reads only the file bytes after the exact private path", async (t) => {
  const { path } = await source(t);
  assert.deepEqual(await readFile(path), bytes);
  assert.equal(await hashLocalFile(path, bytes.length), sha256);
});
