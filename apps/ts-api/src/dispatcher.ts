import "dotenv/config";
import { loadRedisConfig } from "./config/redis.js";
import { createMediaQueue } from "./lib/bullmq.js";
import { getPrismaClient } from "./lib/prisma.js";
import { OutboxDispatcher } from "./job/dispatcher.js";
import { runDispatcherLoop } from "./job/dispatcher-loop.js";
import { BullMediaPublisher } from "./job/media-publisher.js";
import {
  createTranscriptQueue,
  TRANSCRIPT_JOB,
} from "./transcription/queue.js";
import { createCurationQueue, CURATION_JOB } from "./curation/queue.js";

async function main() {
  const config = loadRedisConfig(process.env);
  const database = getPrismaClient();
  const publisher = new BullMediaPublisher(() => createMediaQueue(config));
  const transcripts = new BullMediaPublisher(
    createTranscriptQueue,
    TRANSCRIPT_JOB,
  );
  const curation = new BullMediaPublisher(
    () => createCurationQueue(config),
    CURATION_JOB,
  );
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  console.info("Outbox dispatcher started; workers run as separate processes.");
  try {
    await Promise.all([
      runDispatcherLoop(
        new OutboxDispatcher(database, publisher),
        controller.signal,
        (code) =>
          console.info(
            JSON.stringify({ component: "outbox-dispatcher", code }),
          ),
      ),
      runDispatcherLoop(
        new OutboxDispatcher(database, transcripts, {
          taskType: "media:transcribe-file",
          queueName: "transcription",
        }),
        controller.signal,
        (code) =>
          console.info(
            JSON.stringify({ component: "transcript-dispatcher", code }),
          ),
      ),
      runDispatcherLoop(
        new OutboxDispatcher(database, curation, {
          taskType: "media:curate",
          queueName: "curation",
        }),
        controller.signal,
        (code) =>
          console.info(
            JSON.stringify({ component: "curation-dispatcher", code }),
          ),
      ),
    ]);
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
    await publisher.close();
    await transcripts.close();
    await curation.close();
    await database.$disconnect();
  }
}

main().catch(() => {
  console.error("Outbox dispatcher stopped with an error.");
  process.exitCode = 1;
});
