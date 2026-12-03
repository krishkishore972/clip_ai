import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { randomUUID } from "node:crypto";
import type { PrismaClient } from "../../src/generated/prisma/client.js";
import { OutboxDispatcher } from "../../src/job/dispatcher.js";
import {
  BullMediaPublisher,
  outboxJobId,
  type MediaPublisher,
} from "../../src/job/media-publisher.js";
import { createMediaQueue } from "../../src/lib/bullmq.js";
import { loadRedisConfig } from "../../src/config/redis.js";

export async function testDispatcher(t: TestContext, db: PrismaClient) {
  const assetId = "e".repeat(32);
  await db.media_assets.create({
    data: {
      id: assetId,
      user_id: "owner",
      storage_bucket: "test-bucket",
      storage_key: "dispatcher-fixture.mp4",
      declared_content_type: "video/mp4",
      size_bytes: 100,
    },
  });
  async function event(id: string, payload: object = { assetId }) {
    await db.outbox_events.create({
      data: {
        id,
        asset_id: assetId,
        task_type: "media:validate",
        queue_name: "validation",
        payload,
        dedupe_key: id,
      },
    });
  }
  async function reset() {
    await db.outbox_events.deleteMany({ where: { asset_id: assetId } });
  }
  try {
    await t.test(
      "real PostgreSQL event reaches isolated BullMQ and survives replay",
      {
        skip: !process.env.TS_API_REDIS_TEST_URL,
      },
      async () => {
        const url = new URL(process.env.TS_API_REDIS_TEST_URL!);
        assert.equal(url.protocol, "redis:");
        assert.ok(["localhost", "127.0.0.1"].includes(url.hostname));
        assert.equal(url.username, "");
        assert.equal(url.password, "");
        const queue = createMediaQueue(
          loadRedisConfig({
            REDIS_URL: url.toString(),
          }),
          `video-ai-ts-test-${randomUUID()}`,
        );
        const publisher = new BullMediaPublisher(() => queue);
        try {
          await event("dispatcher-real-redis");
          const dispatcher = new OutboxDispatcher(db, publisher);
          assert.equal(await dispatcher.dispatchOne(), "dispatched");
          const stored = await queue.getJob(
            outboxJobId("dispatcher-real-redis"),
          );
          assert.ok(stored);
          assert.deepEqual(stored.data, { assetId });
          assert.equal(await stored.getState(), "waiting");
          // Simulate lost dispatch acknowledgement with the Redis job retained.
          await db.outbox_events.update({
            where: { id: "dispatcher-real-redis" },
            data: { dispatched_at: null },
          });
          assert.equal(await dispatcher.dispatchOne(), "dispatched");
          assert.equal(await queue.getWaitingCount(), 1);
        } finally {
          try {
            await queue.obliterate();
          } finally {
            await publisher.close();
            await reset();
          }
        }
      },
    );
    await t.test("unrelated event types remain untouched", async () => {
      await event("dispatcher-unrelated");
      await db.outbox_events.update({
        where: { id: "dispatcher-unrelated" },
        data: { task_type: "media:prepare", queue_name: "preparation" },
      });
      assert.equal(
        await new OutboxDispatcher(db, {
          async publish() {
            assert.fail("Must not publish an unrelated event");
          },
        }).dispatchOne(),
        "idle",
      );
      const stored = await db.outbox_events.findUniqueOrThrow({
        where: { id: "dispatcher-unrelated" },
      });
      assert.equal(stored.dispatch_attempts, 0);
      assert.equal(stored.dispatched_at, null);
      await reset();
    });
    await t.test(
      "dispatches only due validation events and marks confirmed delivery",
      async () => {
        await event("dispatcher-success");
        await event("dispatcher-future");
        await db.outbox_events.update({
          where: { id: "dispatcher-future" },
          data: { next_attempt_at: new Date(Date.now() + 60_000) },
        });
        const delivered: string[] = [];
        const dispatcher = new OutboxDispatcher(db, {
          async publish(id, data) {
            delivered.push(id);
            assert.deepEqual(data, { assetId });
          },
        });
        assert.equal(await dispatcher.dispatchOne(), "dispatched");
        assert.equal(await dispatcher.dispatchOne(), "idle");
        assert.deepEqual(delivered, ["dispatcher-success"]);
        const stored = await db.outbox_events.findUniqueOrThrow({
          where: { id: "dispatcher-success" },
        });
        assert.ok(stored.dispatched_at);
        assert.equal(stored.dispatch_attempts, 1);
        assert.equal(stored.last_error_code, null);
        await reset();
      },
    );
    await t.test(
      "failed delivery is delayed with a safe error, then retries the same event",
      async () => {
        await event("dispatcher-retry");
        const dispatcher = new OutboxDispatcher(db, {
          async publish() {
            throw new Error("private Redis details");
          },
        });
        assert.equal(await dispatcher.dispatchOne(), "retry");
        const stored = await db.outbox_events.findUniqueOrThrow({
          where: { id: "dispatcher-retry" },
        });
        assert.equal(stored.dispatched_at, null);
        assert.equal(stored.dispatch_attempts, 1);
        assert.equal(stored.last_error_code, "QUEUE_UNAVAILABLE");
        assert.ok(stored.next_attempt_at.getTime() > Date.now());
        assert.equal(await dispatcher.dispatchOne(), "idle");
        await db.$executeRaw`UPDATE outbox_events SET next_attempt_at = clock_timestamp() WHERE id = 'dispatcher-retry'`;
        assert.equal(
          await new OutboxDispatcher(db, {
            async publish(id) {
              assert.equal(id, "dispatcher-retry");
            },
          }).dispatchOne(),
          "dispatched",
        );
        await reset();
      },
    );
    await t.test("invalid payload is delayed without publication", async () => {
      await event("dispatcher-invalid", { assetId: "f".repeat(32) });
      const dispatcher = new OutboxDispatcher(db, {
        async publish() {
          assert.fail("Invalid event must not be published");
        },
      });
      assert.equal(await dispatcher.dispatchOne(), "retry");
      const stored = await db.outbox_events.findUniqueOrThrow({
        where: { id: "dispatcher-invalid" },
      });
      assert.equal(stored.last_error_code, "INVALID_EVENT");
      assert.equal(stored.dispatched_at, null);
      await reset();
    });
    await t.test("concurrent dispatchers skip locked events", async () => {
      await event("dispatcher-locked");
      let started!: () => void;
      const ready = new Promise<void>((resolve) => {
        started = resolve;
      });
      let release!: () => void;
      const hold = new Promise<void>((resolve) => {
        release = resolve;
      });
      const publisher: MediaPublisher = {
        async publish() {
          started();
          await hold;
        },
      };
      const first = new OutboxDispatcher(db, publisher).dispatchOne();
      try {
        await ready;
        assert.equal(
          await new OutboxDispatcher(db, publisher).dispatchOne(),
          "idle",
        );
      } finally {
        release();
      }
      assert.equal(await first, "dispatched");
      await reset();
    });
    await t.test(
      "database rollback after publication leaves the event replayable",
      async () => {
        await event("dispatcher-rollback");
        const replayed: string[] = [];
        const failed = new OutboxDispatcher(db, {
          async publish(id) {
            replayed.push(id);
            // Force the database transaction to abort after the external side effect.
            await db.$executeRaw`SELECT pg_terminate_backend(pid)
          FROM pg_stat_activity
          WHERE datname = current_database()
            AND pid <> pg_backend_pid()
            AND state = 'idle in transaction'
            AND query LIKE '%FOR UPDATE SKIP LOCKED%'`;
          },
        });
        await assert.rejects(failed.dispatchOne(), {
          message: "Outbox dispatch could not be confirmed.",
        });
        assert.equal(
          (
            await db.outbox_events.findUniqueOrThrow({
              where: { id: "dispatcher-rollback" },
            })
          ).dispatched_at,
          null,
        );
        assert.equal(
          await new OutboxDispatcher(db, {
            async publish(id) {
              replayed.push(id);
            },
          }).dispatchOne(),
          "dispatched",
        );
        assert.deepEqual(replayed, [
          "dispatcher-rollback",
          "dispatcher-rollback",
        ]);
        await reset();
      },
    );
  } finally {
    await reset();
    await db.media_assets.delete({ where: { id: assetId } });
  }
}
