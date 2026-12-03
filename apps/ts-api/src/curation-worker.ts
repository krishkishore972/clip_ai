import "dotenv/config";
import { Worker } from "bullmq";
import { loadRedisConfig } from "./config/redis.js";
import { loadUploadConfig } from "./config/upload.js";
import { loadWorkerConfig } from "./config/worker.js";
import { mediaWorkerOptions, type MediaJobData } from "./lib/bullmq.js";
import { getPrismaClient } from "./lib/prisma.js";
import { createS3Client } from "./lib/s3.js";
import { S3SourceDownloader } from "./media/download.js";
import {
  createCurationClient,
  createRankingClient,
  loadCurationConfig,
} from "./curation/client.js";
import { CurationProcessor } from "./curation/processor.js";
import { CURATION_JOB, CURATION_QUEUE } from "./curation/queue.js";
import { CurationStore } from "./curation/store.js";

function report(event: string, assetId?: string, code?: string) {
  console.info(
    JSON.stringify({ component: "curation-worker", event, assetId, code }),
  );
}

async function main() {
  const config = loadWorkerConfig(process.env);
  const upload = loadUploadConfig(process.env);
  const redis = loadRedisConfig(process.env);
  const serviceConfig = loadCurationConfig(process.env);
  const curate = createCurationClient(serviceConfig);
  const database = getPrismaClient();
  const shutdown = new AbortController();
  const s3 = createS3Client(upload);
  const processor = new CurationProcessor({
    store: new CurationStore(database),
    downloader: new S3SourceDownloader(s3, {
      bucket: upload.S3_BUCKET,
      tempRoot: config.MEDIA_TEMP_DIR,
      timeoutMs: 60_000,
    }),
    curate,
    rank: createRankingClient(serviceConfig),
    report,
  });
  const worker = new Worker<MediaJobData>(
    CURATION_QUEUE,
    async (job) => {
      if (job.name !== CURATION_JOB) throw new Error("Invalid curation job");
      await processor.process(job.data, shutdown.signal);
    },
    mediaWorkerOptions(redis),
  );
  worker.on("error", () => report("CURATION_CONNECTION_ERROR"));
  worker.on("failed", () => report("CURATION_JOB_FAILED"));
  report("CURATION_WORKER_STARTED");
  await new Promise<void>((resolve) => {
    let stopping = false;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      shutdown.abort();
      void worker
        .close()
        .catch(() => report("CURATION_SHUTDOWN_FAILED"))
        .finally(async () => {
          await database.$disconnect().catch(() => {});
          s3.destroy();
          process.removeListener("SIGINT", stop);
          process.removeListener("SIGTERM", stop);
          resolve();
        });
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
  report("CURATION_WORKER_STOPPED");
}

main().catch(() => {
  console.error("Curation worker stopped with an error.");
  process.exitCode = 1;
});
