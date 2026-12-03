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
import { TranscriptStore } from "../../src/transcription/store.js";
import { TranscriptProcessor } from "../../src/transcription/processor.js";
import { createTranscriptUploader } from "../../src/transcription/artifact.js";
import { CurationStore } from "../../src/curation/store.js";
import { CurationProcessor } from "../../src/curation/processor.js";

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
        const bytes = objects.get(command.input.Key!)?.bytes ?? source;
        return {
          Body: Readable.from([bytes]),
          ContentLength: bytes.length,
          ContentRange: undefined,
          $metadata: { httpStatusCode: 200 },
        };
      }
      if (command instanceof PutObjectCommand) {
        const input = command.input;
        const chunks: Buffer[] = [];
        if (Buffer.isBuffer(input.Body)) {
          chunks.push(input.Body);
        } else if (input.Body instanceof Readable) {
          for await (const chunk of input.Body) chunks.push(Buffer.from(chunk));
        } else {
          throw new Error("Expected a stream or bounded buffer body");
        }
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
        await db.media_curation_jobs.create({
          data: {
            asset_id: assetId,
            candidate_count: 1,
            min_duration_ms: 100n,
            max_duration_ms: 500n,
            prompt_version: "v2",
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
        const transcript = await db.media_transcript_files.findUniqueOrThrow({
          where: { asset_id: assetId },
        });
        assert.equal(transcript.status, "pending");
        assert.equal(transcript.audio_sha256, preparation.audio_sha256);
        assert.equal(transcript.audio_key, preparation.audio_key);
        assert.equal(transcript.requested_language, "multi");
        assert.equal(
          await db.outbox_events.count({
            where: { asset_id: assetId, task_type: "media:transcribe-file" },
          }),
          1,
        );

        const stored = objects.get(preparation.audio_key!);
        assert.ok(stored);
        assert.equal(stored.bytes.length, Number(preparation.audio_size_bytes));
        assert.equal(stored.bytes.subarray(0, 4).toString("ascii"), "RIFF");
        assert.equal(stored.bytes.subarray(8, 12).toString("ascii"), "WAVE");
        assert.equal(stored.contentType, "audio/wav");
        assert.equal(stored.metadata?.sha256, preparation.audio_sha256);

        let providerCalls = 0;
        const transcription = new TranscriptProcessor({
          store: new TranscriptStore(db),
          downloader: new S3SourceDownloader(client, {
            bucket,
            tempRoot,
            timeoutMs: 10_000,
          }),
          transcribe: async () => {
            providerCalls++;
            return {
              metadata: { duration: 0.5, channels: 1 },
              results: {
                channels: [
                  {
                    alternatives: [
                      {
                        transcript: "Test.",
                        words: [
                          {
                            word: "test",
                            punctuated_word: "Test.",
                            start: 0,
                            end: 0.2,
                            confidence: 0.95,
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            };
          },
          upload: createTranscriptUploader(client, bucket),
          report: () => {},
        });
        await transcription.process({ assetId });
        await transcription.process({ assetId });
        assert.equal(providerCalls, 1);
        const finished = await db.media_transcript_files.findUniqueOrThrow({
          where: { asset_id: assetId },
        });
        assert.equal(finished.status, "ready");
        assert.equal(finished.word_count, 1);
        const json = objects.get(finished.transcript_key!)!;
        assert.equal(json.contentType, "application/json");
        assert.equal(json.metadata?.sha256, finished.transcript_sha256);
        assert.equal(json.bytes.length, Number(finished.transcript_size_bytes));

        let curationCalls = 0;
        const curation = new CurationProcessor({
          store: new CurationStore(db),
          downloader: new S3SourceDownloader(client, {
            bucket,
            tempRoot,
            timeoutMs: 10_000,
          }),
          curate: async (request) => {
            curationCalls++;
            assert.equal(request.words[0]?.startMs, 0);
            assert.equal(request.constraints.candidateCount, 1);
            return {
              candidates: [
                {
                  startWordIndex: 0,
                  endWordIndexExclusive: 1,
                  title: "Title",
                  hook: "Hook",
                  reason: "Reason",
                },
              ],
            };
          },
          report: () => {},
        });
        await curation.process({ assetId });
        await curation.process({ assetId });
        assert.equal(curationCalls, 1);
        const candidates = await db.media_curation_candidates.findMany({
          where: { asset_id: assetId },
        });
        assert.equal(candidates.length, 1);
        assert.equal(candidates[0]?.start_ms, 0n);
        assert.equal(candidates[0]?.end_ms, 200n);
        assert.equal(
          (
            await db.media_curation_jobs.findUniqueOrThrow({
              where: { asset_id: assetId },
            })
          ).status,
          "ready",
        );

        assert.deepEqual(await readFile(sourcePath), sourceBytes);
        assert.deepEqual(await readdir(tempRoot), []);
      } finally {
        await db.media_curation_candidates.deleteMany({
          where: { asset_id: assetId },
        });
        await db.media_curation_jobs.deleteMany({
          where: { asset_id: assetId },
        });
        await db.outbox_events.deleteMany({ where: { asset_id: assetId } });
        await db.media_transcript_files.deleteMany({
          where: { asset_id: assetId },
        });
        await db.media_preparations.deleteMany({
          where: { asset_id: assetId },
        });
        await db.media_assets.deleteMany({ where: { id: assetId } });
        await rm(root, { recursive: true, force: true });
      }
    },
  );
}
