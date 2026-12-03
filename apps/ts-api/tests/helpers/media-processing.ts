import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { TestContext } from "node:test";
import { promisify } from "node:util";
import {
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  type S3Client,
} from "@aws-sdk/client-s3";
import type { PrismaClient } from "../../src/generated/prisma/client.js";
import { MediaClaimStore } from "../../src/job/media-claims.js";
import { MediaProcessor } from "../../src/job/media-processor.js";
import { S3AudioUploader } from "../../src/media/audio-upload.js";
import { S3SourceDownloader } from "../../src/media/download.js";
import { extractLocalAudio } from "../../src/media/extract-audio.js";
import { probeLocalMedia } from "../../src/media/probe.js";

const run = promisify(execFile);
const bucket = "processing-bucket";

type Stored = {
  bytes: Buffer;
  contentType: string | undefined;
  metadata: Record<string, string> | undefined;
};

function fakeS3(source: Buffer, objects: Map<string, Stored>) {
  return {
    async send(command: unknown) {
      if (command instanceof GetObjectCommand) {
        return {
          Body: Readable.from([source]),
          ContentLength: source.length,
          ContentRange: undefined,
          $metadata: { httpStatusCode: 200 },
        };
      }
      if (command instanceof PutObjectCommand) {
        const input = command.input;
        if (!(input.Body instanceof Readable)) {
          throw new Error("Expected a stream body");
        }
        const chunks: Buffer[] = [];
        for await (const chunk of input.Body) chunks.push(Buffer.from(chunk));
        objects.set(input.Key!, {
          bytes: Buffer.concat(chunks),
          contentType: input.ContentType,
          metadata: input.Metadata,
        });
        return {};
      }
      if (command instanceof HeadObjectCommand) {
        const stored = objects.get(command.input.Key!);
        return {
          ContentLength: stored?.bytes.length,
          ContentType: stored?.contentType,
          Metadata: stored?.metadata,
        };
      }
      throw new Error("Unexpected S3 command");
    },
  } as unknown as S3Client;
}

export async function testMediaProcessing(t: TestContext, db: PrismaClient) {
  await t.test(
    "one worker attempt downloads, validates, extracts and records a ready derivative",
    { timeout: 60_000 },
    async () => {
      const root = await mkdtemp("/tmp/opencode/ts-media-processing-");
      const tempRoot = await mkdtemp(join(root, "temp-"));
      const sourcePath = join(root, "source.mov");
      const assetId = randomBytes(16).toString("hex");
      try {
        await run(
          "ffmpeg",
          [
            "-v",
            "error",
            "-nostdin",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "color=s=320x240:r=30:d=0.5",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:sample_rate=48000:duration=0.5",
            "-c:v",
            "libx264",
            "-threads",
            "1",
            "-c:a",
            "aac",
            "-shortest",
            sourcePath,
          ],
          { timeout: 20_000, maxBuffer: 1024 * 1024 },
        );
        const sourceBytes = await readFile(sourcePath);
        const sourceInfo = await stat(sourcePath);

        await db.media_assets.create({
          data: {
            id: assetId,
            user_id: "owner",
            storage_bucket: bucket,
            storage_key: `processing/${assetId}.mov`,
            declared_content_type: "video/quicktime",
            size_bytes: BigInt(sourceInfo.size),
          },
        });

        const objects = new Map<string, Stored>();
        const client = fakeS3(sourceBytes, objects);
        const processor = new MediaProcessor(
          {
            store: new MediaClaimStore(db),
            downloader: new S3SourceDownloader(client, {
              bucket,
              tempRoot,
              timeoutMs: 10_000,
            }),
            uploader: new S3AudioUploader(client, { bucket }),
            probe: probeLocalMedia,
            extract: extractLocalAudio,
          },
          {
            taskTimeoutMs: 30_000,
            probeTimeoutMs: 10_000,
            extractionTimeoutMs: 20_000,
          },
        );

        assert.equal(await processor.process({ assetId }), "processed");

        const asset = await db.media_assets.findUniqueOrThrow({
          where: { id: assetId },
        });
        assert.equal(asset.status, "ready");
        assert.equal(asset.failure_code, null);
        assert.equal(asset.video_codec, "h264");
        assert.equal(asset.audio_codec, "aac");
        assert.equal(asset.width, 320);
        assert.equal(asset.height, 240);
        assert.equal(asset.fps_num, 30);
        assert.equal(asset.fps_den, 1);
        assert.equal(asset.validation_claim_token, null);
        assert.equal(asset.validation_lease_until, null);
        assert.ok(asset.validated_at);
        assert.ok(asset.duration_ms && asset.duration_ms > 0n);

        const preparation = await db.media_preparations.findUniqueOrThrow({
          where: { asset_id: assetId },
        });
        assert.equal(preparation.status, "ready");
        assert.equal(preparation.attempts, 1);
        assert.equal(preparation.storage_bucket, bucket);
        assert.match(
          preparation.audio_key ?? "",
          new RegExp(
            `^uploads/${assetId}/derived/v1/[0-9a-f]{32}/audio\\.wav$`,
          ),
        );
        assert.match(preparation.audio_sha256 ?? "", /^[0-9a-f]{64}$/);
        assert.match(preparation.source_sha256 ?? "", /^[0-9a-f]{64}$/);
        assert.notEqual(preparation.source_sha256, preparation.audio_sha256);
        assert.equal(preparation.audio_start_ms, 0n);
        assert.ok(preparation.audio_size_bytes);
        assert.ok(preparation.prepared_at);
        assert.equal(preparation.claim_token, null);
        assert.equal(preparation.output_id, null);

        const stored = objects.get(preparation.audio_key!);
        assert.ok(stored);
        assert.equal(stored.bytes.length, Number(preparation.audio_size_bytes));
        assert.equal(stored.bytes.subarray(0, 4).toString("ascii"), "RIFF");
        assert.equal(stored.bytes.subarray(8, 12).toString("ascii"), "WAVE");
        assert.equal(stored.contentType, "audio/wav");
        assert.equal(stored.metadata?.sha256, preparation.audio_sha256);

        assert.deepEqual(await readFile(sourcePath), sourceBytes);
        assert.deepEqual(await readdir(tempRoot), []);
      } finally {
        await db.outbox_events.deleteMany({ where: { asset_id: assetId } });
        await db.media_preparations.deleteMany({
          where: { asset_id: assetId },
        });
        await db.media_assets.deleteMany({ where: { id: assetId } });
        await rm(root, { recursive: true, force: true });
      }
    },
  );
}
