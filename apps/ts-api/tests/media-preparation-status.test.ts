import assert from "node:assert/strict";
import { test } from "node:test";
import { withHttpApp } from "./helpers/http.js";
import { UploadError } from "../src/upload/errors.js";
import { MediaPreparationReader } from "../src/upload/media-preparation.js";
import type { MediaPreparationStatusResponse } from "../src/upload/contracts.js";
import type { Principal } from "../src/auth/schemas.js";

process.env.DATABASE_URL ??= "postgresql://offline:offline@127.0.0.1:1/offline";
const { createApp } = await import("../src/app.js");

const assetId = "a".repeat(32);
const owner: Principal = { userId: "owner" };
const updatedAt = new Date("2026-12-03T10:00:00.000Z");
const preparedAt = new Date("2026-12-03T09:59:58.000Z");

type Row = {
  id: string;
  updated_at: Date;
  media_preparations: {
    status: string;
    attempts: number;
    failure_code: string | null;
    updated_at: Date;
    prepared_at: Date | null;
  } | null;
};

function readerFor(row: Row | null) {
  const calls: unknown[] = [];
  const database = {
    media_assets: {
      async findFirst(args: unknown) {
        calls.push(args);
        return row;
      },
    },
  };
  return {
    reader: new MediaPreparationReader(database as never),
    calls,
  };
}

function preparationRow(patch: Partial<Row["media_preparations"]> = {}) {
  return {
    status: "ready",
    attempts: 1,
    failure_code: null,
    updated_at: updatedAt,
    prepared_at: preparedAt,
    ...patch,
  };
}

test("reads the owner's preparation fields without storage identity", async () => {
  const { reader, calls } = readerFor({
    id: assetId,
    updated_at: updatedAt,
    media_preparations: preparationRow(),
  });

  assert.deepEqual(await reader.read(owner, assetId), {
    assetId,
    status: "ready",
    attempts: 1,
    failureCode: null,
    updatedAt: updatedAt.toISOString(),
    preparedAt: preparedAt.toISOString(),
  });

  const args = calls[0] as {
    where: Record<string, unknown>;
    select: Record<string, unknown>;
  };
  assert.deepEqual(args.where, { id: assetId, user_id: "owner" });
  const selected = JSON.stringify(args.select);
  for (const secret of [
    "storage_bucket",
    "audio_key",
    "audio_sha256",
    "source_sha256",
    "claim_token",
    "audio_size_bytes",
  ])
    assert.equal(selected.includes(secret), false);
});

test("a missing preparation row is reported as not_prepared, not an error", async () => {
  const { reader } = readerFor({
    id: assetId,
    updated_at: updatedAt,
    media_preparations: null,
  });

  assert.deepEqual(await reader.read(owner, assetId), {
    assetId,
    status: "not_prepared",
    attempts: 0,
    failureCode: null,
    updatedAt: updatedAt.toISOString(),
    preparedAt: null,
  });
});

test("pending, preparing and failed states pass through their own codes", async () => {
  for (const [status, code, expected] of [
    ["pending", null, null],
    ["pending", "EXTRACTION_TIMEOUT", "EXTRACTION_TIMEOUT"],
    ["preparing", null, null],
    [
      "failed",
      "PREPARATION_ATTEMPTS_EXHAUSTED",
      "PREPARATION_ATTEMPTS_EXHAUSTED",
    ],
    ["failed", null, "PREPARATION_FAILED"],
    ["failed", "not-a-safe-code", "PREPARATION_FAILED"],
  ] as const) {
    const { reader } = readerFor({
      id: assetId,
      updated_at: updatedAt,
      media_preparations: preparationRow({
        status,
        failure_code: code,
        prepared_at: null,
      }),
    });
    const result = await reader.read(owner, assetId);
    assert.equal(result.status, status);
    assert.equal(result.failureCode, expected);
    assert.equal(result.preparedAt, null);
  }
});

test("a ready row never exposes a failure code", async () => {
  const { reader } = readerFor({
    id: assetId,
    updated_at: updatedAt,
    media_preparations: preparationRow({ failure_code: "STALE_CODE" }),
  });
  assert.equal((await reader.read(owner, assetId)).failureCode, null);
});

test("missing or foreign assets return the same not-found error", async () => {
  const { reader } = readerFor(null);
  await assert.rejects(reader.read(owner, assetId), (error) => {
    assert.ok(error instanceof UploadError);
    assert.equal(error.code, "upload_not_found");
    return true;
  });
});

test("invalid identity and malformed input are rejected before querying", async () => {
  for (const [principal, id, code] of [
    [{ userId: "owner" }, "not-an-id", "invalid_upload"],
    [{ userId: "owner" }, `${assetId}0`, "invalid_upload"],
    [{ userId: "" }, assetId, "invalid_upload"],
    [{ userId: "owner", admin: true }, assetId, "invalid_upload"],
  ] as const) {
    const { reader, calls } = readerFor(null);
    await assert.rejects(reader.read(principal as never, id), (error) => {
      assert.ok(error instanceof UploadError);
      assert.equal(error.code, code);
      return true;
    });
    assert.equal(calls.length, 0);
  }
});

test("database failures and inconsistent rows become a safe unavailable error", async () => {
  const failing = new MediaPreparationReader({
    media_assets: {
      async findFirst() {
        throw new Error("private SQL detail");
      },
    },
  } as never);
  await assert.rejects(failing.read(owner, assetId), (error) => {
    assert.ok(error instanceof UploadError);
    assert.equal(error.code, "upload_unavailable");
    assert.doesNotMatch(error.message, /private SQL/);
    return true;
  });

  for (const patch of [{ status: "unknown" }, { attempts: 3 }]) {
    const { reader } = readerFor({
      id: assetId,
      updated_at: updatedAt,
      media_preparations: preparationRow(patch),
    });
    await assert.rejects(reader.read(owner, assetId), (error) => {
      assert.ok(error instanceof UploadError);
      assert.equal(error.code, "upload_unavailable");
      return true;
    });
  }
});

test("the preparation route requires a session and never caches a response", async () => {
  const response: MediaPreparationStatusResponse = {
    assetId,
    status: "ready",
    attempts: 1,
    failureCode: null,
    updatedAt: updatedAt.toISOString(),
    preparedAt: preparedAt.toISOString(),
  };
  const app = createApp({
    mediaPreparation: {
      async read(principal, id) {
        assert.deepEqual(principal, owner);
        assert.equal(id, assetId);
        return response;
      },
    },
    readSession: async (headers) =>
      headers.get("cookie") ? { user: { id: "owner" } } : null,
  });

  await withHttpApp(app, async (url) => {
    assert.equal(
      (await fetch(`${url}/media/${assetId}/preparation`)).status,
      401,
    );
    const owned = await fetch(`${url}/media/${assetId}/preparation`, {
      headers: { Cookie: "session=fake" },
    });
    assert.equal(owned.status, 200);
    assert.equal(owned.headers.get("cache-control"), "no-store");
    assert.deepEqual(await owned.json(), response);
  });
});
