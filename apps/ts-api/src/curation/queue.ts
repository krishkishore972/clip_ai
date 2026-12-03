import { Queue } from "bullmq";
import { loadRedisConfig, type RedisConfig } from "../config/redis.js";
import {
  mediaQueueOptions,
  type MediaJobData,
  type MediaQueue,
} from "../lib/bullmq.js";

export const CURATION_QUEUE = "media-curation";
export const CURATION_JOB = "media-curate";

export function createCurationQueue(
  config: RedisConfig = loadRedisConfig(process.env),
): MediaQueue {
  const queue = new Queue<MediaJobData, void, string>(
    CURATION_QUEUE,
    mediaQueueOptions(config),
  );
  queue.on("error", () => console.error("Curation queue connection error."));
  return queue;
}
