import "dotenv/config";
import { Worker } from "bullmq";
import { loadRedisConfig } from "./config/redis.js";
import { loadUploadConfig } from "./config/upload.js";
import { loadWorkerConfig } from "./config/worker.js";
import {
  MEDIA_JOB_NAME,
  MEDIA_QUEUE_NAME,
  MEDIA_QUEUE_PREFIX,
  mediaWorkerOptions,
  type MediaJobData,
} from "./lib/bullmq.js";
import { getPrismaClient } from "./lib/prisma.js";
import { createS3Client } from "./lib/s3.js";
import { MediaClaimStore } from "./job/media-claims.js";
import { MediaProcessor } from "./job/media-processor.js";
import { S3AudioUploader } from "./media/audio-upload.js";
import { S3SourceDownloader } from "./media/download.js";
import { extractLocalAudio } from "./media/extract-audio.js";
import { probeLocalMedia } from "./media/probe.js";

function log(
  event: string,
  fields: { assetId?: string; attempt?: number; code?: string } = {},
) {
  // Never include paths, storage keys, media content or raw dependency errors.
  console.info(JSON.stringify({ component: "media-worker", event, ...fields }));
}

async function main() {
  const workerConfig = loadWorkerConfig(process.env);
  const uploadConfig = loadUploadConfig(process.env);
  const redisConfig = loadRedisConfig(process.env);
  const database = getPrismaClient();
  const s3 = createS3Client(uploadConfig);
  const downloader = new S3SourceDownloader(s3, {
    bucket: uploadConfig.S3_BUCKET,
    tempRoot: workerConfig.MEDIA_TEMP_DIR,
    timeoutMs: workerConfig.MEDIA_DOWNLOAD_TIMEOUT_MS,
  });
  const uploader = new S3AudioUploader(s3, {
    bucket: uploadConfig.S3_BUCKET,
    timeoutMs: workerConfig.MEDIA_UPLOAD_TIMEOUT_MS,
  });
  const processor = new MediaProcessor(
    {
      store: new MediaClaimStore(database),
      downloader,
      uploader,
      probe: probeLocalMedia,
      extract: extractLocalAudio,
      report: (event, fields) => log(event, fields),
    },
    {
      taskTimeoutMs: workerConfig.MEDIA_TASK_TIMEOUT_MS,
      probeTimeoutMs: workerConfig.MEDIA_PROBE_TIMEOUT_MS,
      extractionTimeoutMs: workerConfig.MEDIA_EXTRACTION_TIMEOUT_MS,
    },
  );

  const worker = new Worker<MediaJobData, void, typeof MEDIA_JOB_NAME>(
    MEDIA_QUEUE_NAME,
    async (job) => {
      if (job.name !== MEDIA_JOB_NAME) return;
      await processor.process(job.data);
    },
    mediaWorkerOptions(redisConfig, MEDIA_QUEUE_PREFIX),
  );
  worker.on("completed", (job) => {
    log("MEDIA_JOB_COMPLETED", {
      assetId:
        typeof job?.data?.assetId === "string" ? job.data.assetId : undefined,
    });
  });
  worker.on("failed", (job) => {
    // Do not log error messages or causes; they may contain dependency details.
    log("MEDIA_JOB_FAILED", {
      assetId:
        typeof job?.data?.assetId === "string" ? job.data.assetId : undefined,
    });
  });
  worker.on("error", () => log("MEDIA_WORKER_CONNECTION_ERROR"));

  log("MEDIA_WORKER_STARTED");
  await new Promise<void>((resolve) => {
    let stopping = false;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      log("MEDIA_WORKER_STOPPING");
      void worker
        .close()
        .catch(() => log("MEDIA_WORKER_SHUTDOWN_FAILED"))
        .finally(async () => {
          try {
            await database.$disconnect();
          } catch {
            // Shutdown is best effort; no query details are logged.
          }
          try {
            s3.destroy();
          } catch {
            // Ignore transport teardown failures.
          }
          process.removeListener("SIGINT", stop);
          process.removeListener("SIGTERM", stop);
          resolve();
        });
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
  log("MEDIA_WORKER_STOPPED");
}

main().catch(() => {
  console.error("Media worker stopped with an error.");
  process.exitCode = 1;
});
