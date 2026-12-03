import "dotenv/config";
import { Worker } from "bullmq";
import { loadRedisConfig } from "./config/redis.js";
import { loadUploadConfig } from "./config/upload.js";
import { loadWorkerConfig } from "./config/worker.js";
import { mediaWorkerOptions, type MediaJobData } from "./lib/bullmq.js";
import { getPrismaClient } from "./lib/prisma.js";
import { createS3Client } from "./lib/s3.js";
import { S3SourceDownloader } from "./media/download.js";
import { createTranscriptUploader } from "./transcription/artifact.js";
import { createDeepgramTranscriber } from "./transcription/deepgram.js";
import { TranscriptProcessor } from "./transcription/processor.js";
import { TRANSCRIPT_JOB, TRANSCRIPT_QUEUE } from "./transcription/queue.js";
import { TranscriptStore } from "./transcription/store.js";
import {
  timingDiagnosticSchema,
  type TimingDiagnostic,
} from "./transcription/contracts.js";

function report(event: string, assetId?: string, timing?: TimingDiagnostic) {
  const parsed = timingDiagnosticSchema.safeParse(timing);
  console.info(
    JSON.stringify({
      component: "transcription-worker",
      event,
      assetId,
      ...(parsed.success ? { timing: parsed.data } : {}),
    }),
  );
}

async function main() {
  if (!process.env.DEEPGRAM_API_KEY?.trim())
    throw new Error("Transcription provider configuration is required");
  const config = loadWorkerConfig(process.env);
  const upload = loadUploadConfig(process.env);
  const redis = loadRedisConfig(process.env);
  const transcribe = createDeepgramTranscriber();
  const database = getPrismaClient();
  const s3 = createS3Client(upload);
  const processor = new TranscriptProcessor({
    store: new TranscriptStore(database),
    downloader: new S3SourceDownloader(s3, {
      bucket: upload.S3_BUCKET,
      tempRoot: config.MEDIA_TEMP_DIR,
      timeoutMs: 5 * 60_000,
    }),
    transcribe,
    upload: createTranscriptUploader(s3, upload.S3_BUCKET),
    report,
  });
  const worker = new Worker<MediaJobData>(
    TRANSCRIPT_QUEUE,
    async (job) => {
      if (job.name !== TRANSCRIPT_JOB)
        throw new Error("Invalid transcription job");
      await processor.process(job.data);
    },
    mediaWorkerOptions(redis),
  );
  worker.on("error", () => report("TRANSCRIPT_CONNECTION_ERROR"));
  worker.on("failed", () => report("TRANSCRIPT_JOB_FAILED"));
  report("TRANSCRIPT_WORKER_STARTED");
  await new Promise<void>((resolve) => {
    let stopping = false;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      void worker
        .close()
        .catch(() => report("TRANSCRIPT_SHUTDOWN_FAILED"))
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
  report("TRANSCRIPT_WORKER_STOPPED");
}

main().catch(() => {
  console.error("Transcription worker stopped with an error.");
  process.exitCode = 1;
});
