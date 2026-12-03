import assert from "node:assert/strict";
import { test } from "node:test";
import { loadWorkerConfig } from "../src/config/worker.js";

test("worker configuration requires an absolute temp directory", () => {
  assert.throws(
    () => loadWorkerConfig({ MEDIA_TEMP_DIR: "relative/path" }),
    /MEDIA_TEMP_DIR/,
  );
  assert.throws(() => loadWorkerConfig({}), /MEDIA_TEMP_DIR/);
});

test("worker budgets default to the approved bounds", () => {
  const config = loadWorkerConfig({ MEDIA_TEMP_DIR: "/var/tmp/media" });
  assert.equal(config.MEDIA_TASK_TIMEOUT_MS, 20 * 60_000);
  assert.equal(config.MEDIA_DOWNLOAD_TIMEOUT_MS, 15 * 60_000);
  assert.equal(config.MEDIA_PROBE_TIMEOUT_MS, 60_000);
  assert.equal(config.MEDIA_EXTRACTION_TIMEOUT_MS, 15 * 60_000);
  assert.equal(config.MEDIA_UPLOAD_TIMEOUT_MS, 10 * 60_000);
});

test("worker budgets cannot exceed the operation ceilings", () => {
  assert.throws(
    () =>
      loadWorkerConfig({
        MEDIA_TEMP_DIR: "/var/tmp/media",
        MEDIA_TASK_TIMEOUT_MS: "1200001",
      }),
    /MEDIA_TASK_TIMEOUT_MS/,
  );
  assert.throws(
    () =>
      loadWorkerConfig({
        MEDIA_TEMP_DIR: "/var/tmp/media",
        MEDIA_PROBE_TIMEOUT_MS: "60001",
      }),
    /MEDIA_PROBE_TIMEOUT_MS/,
  );
  assert.throws(
    () =>
      loadWorkerConfig({
        MEDIA_TEMP_DIR: "/var/tmp/media",
        MEDIA_EXTRACTION_TIMEOUT_MS: "900001",
      }),
    /MEDIA_EXTRACTION_TIMEOUT_MS/,
  );
  assert.throws(
    () =>
      loadWorkerConfig({
        MEDIA_TEMP_DIR: "/var/tmp/media",
        MEDIA_UPLOAD_TIMEOUT_MS: "0",
      }),
    /MEDIA_UPLOAD_TIMEOUT_MS/,
  );
});

test("configuration errors report field names, not values", () => {
  const secret = "not-a-number-and-private";
  assert.throws(
    () =>
      loadWorkerConfig({
        MEDIA_TEMP_DIR: "/var/tmp/media",
        MEDIA_TASK_TIMEOUT_MS: secret,
      }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.ok(error.message.includes("MEDIA_TASK_TIMEOUT_MS"));
      assert.ok(!error.message.includes(secret));
      return true;
    },
  );
});
