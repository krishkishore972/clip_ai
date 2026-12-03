import type { PrismaClient } from "../generated/prisma/client.js";
import { mediaJobSchema } from "../lib/bullmq.js";
import type { MediaPublisher } from "./media-publisher.js";

export type DispatchResult = "idle" | "dispatched" | "retry";
interface PendingEvent {
  id: string;
  asset_id: string;
  payload: unknown;
  dispatch_attempts: number;
}

export class DispatcherUnavailable extends Error {
  constructor() {
    super("Outbox dispatch could not be confirmed.");
  }
}

export class OutboxDispatcher {
  constructor(
    private readonly database: Pick<PrismaClient, "$transaction">,
    private readonly publisher: MediaPublisher,
    private readonly route = {
      taskType: "media:validate",
      queueName: "validation",
    },
  ) {}

  async dispatchOne(): Promise<DispatchResult> {
    try {
      return await this.database.$transaction(
        async (tx) => {
          await tx.$executeRaw`SET LOCAL statement_timeout = '5s'`;
          await tx.$executeRaw`SET LOCAL lock_timeout = '5s'`;
          const rows = await tx.$queryRaw<PendingEvent[]>`
            SELECT
              id,
              asset_id,
              payload,
              dispatch_attempts
            FROM outbox_events
            WHERE dispatched_at IS NULL
              AND next_attempt_at <= clock_timestamp()
              AND task_type = ${this.route.taskType}
              AND queue_name = ${this.route.queueName}
            ORDER BY next_attempt_at, created_at, id
            LIMIT 1
            FOR UPDATE SKIP LOCKED
          `;
          const event = rows[0];
          if (!event) return "idle";
          const parsed = mediaJobSchema.safeParse(event.payload);
          let errorCode: "INVALID_EVENT" | "QUEUE_UNAVAILABLE" | undefined;
          if (!parsed.success || parsed.data.assetId !== event.asset_id) {
            errorCode = "INVALID_EVENT";
          } else {
            try {
              await this.publisher.publish(event.id, parsed.data);
            } catch {
              errorCode = "QUEUE_UNAVAILABLE";
            }
          }
          if (errorCode) {
            // Keep poison/failed events visible and pending, but delayed so they
            // cannot monopolize the head of the queue. Never persist raw errors.
            const delaySeconds = Math.min(
              300,
              5 * 2 ** Math.min(event.dispatch_attempts, 6),
            );
            await tx.$executeRaw`
              UPDATE outbox_events
              SET dispatch_attempts = LEAST(dispatch_attempts::bigint + 1, 2147483647)::integer,
                  last_error_code = ${errorCode},
                  next_attempt_at = clock_timestamp() + ${delaySeconds} * INTERVAL '1 second'
              WHERE id = ${event.id}
            `;
            return "retry";
          }
          await tx.$executeRaw`
            UPDATE outbox_events
            SET dispatched_at = clock_timestamp(),
                dispatch_attempts = LEAST(dispatch_attempts::bigint + 1, 2147483647)::integer,
                last_error_code = NULL
            WHERE id = ${event.id}
          `;
          return "dispatched";
        },
        { maxWait: 5000, timeout: 20_000 },
      );
    } catch {
      // A Redis job may exist even if this database commit failed. Re-publish
      // with the same ID on retry; do not claim exactly-once execution.
      throw new DispatcherUnavailable();
    }
  }
}
