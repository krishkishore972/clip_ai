import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { loadRedisConfig } from "../src/config/redis.js";
import {
  closeMediaQueue,
  createMediaQueue,
  MEDIA_JOB_NAME,
  MEDIA_QUEUE_NAME,
  MEDIA_QUEUE_PREFIX,
  mediaJobSchema,
  mediaQueueOptions,
} from "../src/lib/bullmq.js";

test("Redis config defaults to local Docker and rejects invalid URLs safely", () => {
  assert.equal(loadRedisConfig({}).REDIS_URL, "redis://127.0.0.1:6379");
  assert.equal(
    loadRedisConfig({
      REDIS_URL: "rediss://user:password@example.invalid:6380/1",
    }).REDIS_URL,
    "rediss://user:password@example.invalid:6380/1",
  );
  for (const value of [
    "",
    " ",
    "https://host",
    "redis://host/not-a-db",
    "redis://host/0?secret=private",
    "redis://host/#private",
  ]) {
    assert.throws(() => loadRedisConfig({ REDIS_URL: value }), {
      message: "Invalid Redis configuration: REDIS_URL",
    });
  }
});

test("producer options use a dedicated namespace and bounded failure behavior", () => {
  const options = mediaQueueOptions(loadRedisConfig({}));
  assert.equal(options.prefix, MEDIA_QUEUE_PREFIX);
  assert.equal(MEDIA_QUEUE_NAME, "media-processing");
  const { retryStrategy, ...connection } = options.connection;
  assert.deepEqual(connection, {
    url: "redis://127.0.0.1:6379",
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    connectTimeout: 5000,
    commandTimeout: 5000,
  });
  assert.equal(retryStrategy(), null);
  assert.throws(() => mediaQueueOptions(loadRedisConfig({}), "invalid:prefix"));
});

test("media job data contains an asset ID, not credentials or media bytes", async () => {
  assert.deepEqual(mediaJobSchema.parse({ assetId: "a".repeat(32) }), {
    assetId: "a".repeat(32),
  });
  for (const value of [
    { assetId: "" },
    { assetId: "a".repeat(32), url: "private" },
  ]) {
    assert.equal(mediaJobSchema.safeParse(value).success, false);
  }
  // Closing without constructing a client must not contact Redis.
  await closeMediaQueue();
});

const integrationUrl = process.env.TS_API_REDIS_TEST_URL;
test(
  "BullMQ can enqueue/read/deduplicate a synthetic job on isolated local keys",
  {
    skip: !integrationUrl,
    timeout: 20_000,
  },
  async () => {
    const url = new URL(integrationUrl!);
    assert.ok(["redis:"].includes(url.protocol));
    assert.ok(["127.0.0.1", "localhost"].includes(url.hostname));
    assert.equal(url.username, "");
    assert.equal(url.password, "");
    const prefix = `video-ai-ts-test-${randomUUID()}`;
    const queue = createMediaQueue(
      loadRedisConfig({ REDIS_URL: integrationUrl }),
      prefix,
    );
    try {
      await queue.waitUntilReady();
      const jobId = randomUUID();
      const data = mediaJobSchema.parse({ assetId: "a".repeat(32) });
      await queue.add(MEDIA_JOB_NAME, data, { jobId });
      await queue.add(MEDIA_JOB_NAME, data, { jobId });
      const stored = await queue.getJob(jobId);
      assert.ok(stored);
      assert.deepEqual(stored.data, data);
      assert.equal(await stored.getState(), "waiting");
      assert.equal(await queue.getWaitingCount(), 1);
    } finally {
      // Only our random test namespace, never FLUSHDB or a real media queue.
      assert.ok(prefix.startsWith("video-ai-ts-test-"));
      try {
        await queue.obliterate();
      } finally {
        await queue.close();
      }
    }
  },
);
