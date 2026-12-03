import { createHash } from "node:crypto";
import {
  createMediaQueue,
  MEDIA_JOB_NAME,
  mediaJobSchema,
  type MediaJobData,
  type MediaQueue,
} from "../lib/bullmq.js";

export interface MediaPublisher {
  publish(eventId: string, data: MediaJobData): Promise<void>;
}

export function outboxJobId(eventId: string): string {
  // BullMQ custom IDs cannot contain ":" or be purely numeric.
  return `outbox-${createHash("sha256").update(eventId).digest("hex")}`;
}

export class MediaPublishUnavailable extends Error {
  constructor() {
    super("Media queue publish could not be confirmed.");
  }
}

export class BullMediaPublisher implements MediaPublisher {
  private queue: MediaQueue | undefined;

  constructor(
    private readonly factory: () => MediaQueue = () => createMediaQueue(),
    private readonly jobName: string = MEDIA_JOB_NAME,
  ) {}

  async publish(eventId: string, data: MediaJobData): Promise<void> {
    const parsed = mediaJobSchema.safeParse(data);
    if (!eventId.trim() || !parsed.success) throw new MediaPublishUnavailable();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const queue = (this.queue ??= this.factory());
      const publish = async () => {
        await queue.waitUntilReady();
        const jobId = outboxJobId(eventId);
        await queue.add(this.jobName, parsed.data, {
          jobId,
          removeOnComplete: false,
          removeOnFail: false,
          // Infrastructure errors before/around the database claim are retried.
          // Asset-specific failures are finished in PostgreSQL and do not throw.
          attempts: 3,
          backoff: { type: "exponential", delay: 30_000 },
        });
        // add() ignores existing IDs. Verify persisted identity rather than
        // accepting a colliding job with different data as successful delivery.
        const stored = await queue.getJob(jobId);
        const payload = mediaJobSchema.safeParse(stored?.data);
        if (
          stored?.name !== this.jobName ||
          !payload.success ||
          payload.data.assetId !== parsed.data.assetId
        )
          throw new MediaPublishUnavailable();
      };
      await Promise.race([
        publish(),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new MediaPublishUnavailable()),
            15_000,
          );
        }),
      ]);
    } catch {
      // Producer reconnects are disabled. Recreate it on the next durable retry.
      await this.close();
      throw new MediaPublishUnavailable();
    } finally {
      clearTimeout(timer);
    }
  }

  async close(): Promise<void> {
    const queue = this.queue;
    this.queue = undefined;
    if (!queue) return;
    try {
      await queue.close();
    } catch {
      await queue.disconnect().catch(() => {});
    }
  }
}
