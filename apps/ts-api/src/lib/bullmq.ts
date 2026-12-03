import { Queue, type QueueOptions, type WorkerOptions } from "bullmq";
import { z } from "zod";
import { loadRedisConfig, type RedisConfig } from "../config/redis.js";

// This queue is for the combined download -> validate -> extract-audio job.
// It deliberately does not share the old Asynq namespace.
export const MEDIA_QUEUE_NAME = "media-processing";
export const MEDIA_QUEUE_PREFIX = "video-ai-ts";
export const MEDIA_JOB_NAME = "media-process";
export const mediaJobSchema = z.strictObject({
  assetId: z.string().regex(/^[a-f0-9]{32}$/),
});
export type MediaJobData = z.infer<typeof mediaJobSchema>;
export type MediaQueue = Queue<MediaJobData, void, typeof MEDIA_JOB_NAME>;

export function mediaQueueOptions(
  config: RedisConfig,
  prefix = MEDIA_QUEUE_PREFIX,
) {
  const validated = loadRedisConfig(config);
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(prefix)) {
    throw new Error("Invalid media queue prefix");
  }
  return {
    prefix,
    connection: {
      url: validated.REDIS_URL,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
      connectTimeout: 5000,
      commandTimeout: 5000,
      retryStrategy: () => null,
    },
  } satisfies QueueOptions;
}

// A worker connection must allow blocking commands and reconnect, unlike the
// fail-fast producer settings above. Never share a producer connection with a
// BullMQ worker.
export function mediaWorkerOptions(
  config: RedisConfig,
  prefix = MEDIA_QUEUE_PREFIX,
): WorkerOptions {
  const validated = loadRedisConfig(config);
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(prefix)) {
    throw new Error("Invalid media queue prefix");
  }
  return {
    prefix,
    concurrency: 1,
    connection: {
      url: validated.REDIS_URL,
      maxRetriesPerRequest: null,
      connectTimeout: 5000,
    },
  };
}

export function createMediaQueue(
  config: RedisConfig = loadRedisConfig(process.env),
  prefix = MEDIA_QUEUE_PREFIX,
): MediaQueue {
  const queue = new Queue<MediaJobData, void, typeof MEDIA_JOB_NAME>(
    MEDIA_QUEUE_NAME,
    mediaQueueOptions(config, prefix),
  );
  // EventEmitter needs a listener; never print Redis URLs or raw errors.
  queue.on("error", () => console.error("Media queue connection error."));
  return queue;
}

let mediaQueue: MediaQueue | undefined;

// Importing this module opens no connection. Create once in the producer
// process, then await queue.waitUntilReady() before first use.
export function getMediaQueue(): MediaQueue {
  mediaQueue ??= createMediaQueue();
  return mediaQueue;
}

export async function closeMediaQueue(): Promise<void> {
  const queue = mediaQueue;
  mediaQueue = undefined;
  await queue?.close();
}
