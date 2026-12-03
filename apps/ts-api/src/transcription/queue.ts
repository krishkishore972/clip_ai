import { Queue } from "bullmq";
import { loadRedisConfig } from "../config/redis.js";
import {
  mediaQueueOptions,
  type MediaJobData,
  type MediaQueue,
} from "../lib/bullmq.js";

export const TRANSCRIPT_QUEUE = "media-transcription";
export const TRANSCRIPT_JOB = "media-transcribe";

export function createTranscriptQueue(): MediaQueue {
  const queue = new Queue<MediaJobData, void, string>(
    TRANSCRIPT_QUEUE,
    mediaQueueOptions(loadRedisConfig(process.env)),
  );
  queue.on("error", () =>
    console.error("Transcription queue connection error."),
  );
  return queue;
}
