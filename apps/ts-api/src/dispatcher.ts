import "dotenv/config";
import { loadRedisConfig } from "./config/redis.js";
import { createMediaQueue } from "./lib/bullmq.js";
import { getPrismaClient } from "./lib/prisma.js";
import { OutboxDispatcher } from "./job/dispatcher.js";
import { runDispatcherLoop } from "./job/dispatcher-loop.js";
import { BullMediaPublisher } from "./job/media-publisher.js";

async function main() {
  const config = loadRedisConfig(process.env);
  const database = getPrismaClient();
  const publisher = new BullMediaPublisher(() => createMediaQueue(config));
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  console.info(
    "Outbox dispatcher started; media worker is a separate process.",
  );
  try {
    await runDispatcherLoop(
      new OutboxDispatcher(database, publisher),
      controller.signal,
      (code) =>
        console.info(JSON.stringify({ component: "outbox-dispatcher", code })),
    );
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
    await publisher.close();
    await database.$disconnect();
  }
}

main().catch(() => {
  console.error("Outbox dispatcher stopped with an error.");
  process.exitCode = 1;
});
