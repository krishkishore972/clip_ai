import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  Prisma,
  upload_sessions,
} from "../src/generated/prisma/client.js";
import {
  InvalidUploadSession,
  UploadSessionStore,
  UploadSessionStoreUnavailable,
  type UploadSessionDatabase,
} from "../src/upload/session-store.js";
import type { CreateUploadSession } from "../src/upload/schemas.js";

const now = new Date("2026-12-01T12:00:00Z");
const input: CreateUploadSession = {
  id: "a".repeat(32),
  storageBucket: "test-bucket",
  storageKey: "uploads/source.mp4",
  s3UploadId: "s3-upload",
  filename: "source.mp4",
  contentType: "video/mp4",
  sizeBytes: 20_000_000,
  partSizeBytes: 16_777_216,
  clipPreferences: {
    candidateCount: 2,
    minDurationMs: 5000,
    maxDurationMs: 20000,
  },
  expiresAt: new Date("2026-12-02T12:00:00Z"),
};

const row: upload_sessions = {
  id: input.id,
  user_id: "verified-user",
  storage_bucket: input.storageBucket,
  storage_key: input.storageKey,
  s3_upload_id: input.s3UploadId,
  original_filename: input.filename,
  declared_content_type: input.contentType,
  size_bytes: 20_000_000n,
  part_size_bytes: input.partSizeBytes,
  candidate_count: 2,
  min_duration_ms: 5000n,
  max_duration_ms: 20000n,
  status: "uploading",
  claim_token: null,
  lease_until: null,
  expires_at: input.expiresAt,
  completed_at: null,
  created_at: now,
  updated_at: now,
};

test("session creation explicitly binds the verified owner and upload plan", async () => {
  let received: Prisma.upload_sessionsUncheckedCreateInput | undefined;
  const database: UploadSessionDatabase = {
    upload_sessions: {
      async create({ data }) {
        received = data;
        return row;
      },
      async findFirst() {
        assert.fail("Creation must not read sessions");
      },
    },
  };
  const store = new UploadSessionStore(database, () => now);
  assert.strictEqual(
    await store.create({ userId: "verified-user" }, input),
    row,
  );
  assert.deepEqual(received, row);
});

test("invalid creation inputs never reach the database", async (t) => {
  const store = new UploadSessionStore(
    {
      upload_sessions: {
        async create() {
          assert.fail("Invalid input must not write to the database");
        },
        async findFirst() {
          assert.fail("Creation must not read sessions");
        },
      },
    },
    () => now,
  );
  const invalid: Record<string, unknown> = {
    "spoofed userId": { ...input, userId: "attacker" },
    "spoofed user_id": { ...input, user_id: "attacker" },
    "caller-controlled status": { ...input, status: "completed" },
    "caller-controlled claim": { ...input, claim_token: "claim" },
    "empty file": { ...input, sizeBytes: 0 },
    "oversized file": { ...input, sizeBytes: 2_000_000_001 },
    "fractional size": { ...input, sizeBytes: 1.5 },
    "oversized part": { ...input, partSizeBytes: 16_777_217 },
    "unsafe name": { ...input, filename: "../source.mp4" },
    "oversized UTF-8 name": { ...input, filename: `${"é".repeat(126)}.mp4` },
    "mismatched type": { ...input, contentType: "video/webm" },
    "expired session": { ...input, expiresAt: now },
    "invalid expiry": { ...input, expiresAt: new Date(NaN) },
    "blank S3 identity": { ...input, s3UploadId: " " },
    "reversed durations": {
      ...input,
      clipPreferences: {
        candidateCount: 2,
        minDurationMs: 20001,
        maxDurationMs: 20000,
      },
    },
    "invalid count": {
      ...input,
      clipPreferences: { ...input.clipPreferences, candidateCount: 6 },
    },
  };
  for (const [name, value] of Object.entries(invalid)) {
    await t.test(name, async () => {
      await assert.rejects(
        store.create({ userId: "owner" }, value),
        InvalidUploadSession,
      );
    });
  }
  await assert.rejects(
    store.create({ userId: " " }, input),
    InvalidUploadSession,
  );
});

test("session creation does not expose database error details", async () => {
  const store = new UploadSessionStore(
    {
      upload_sessions: {
        async create() {
          throw new Error("private connection string and SQL");
        },
        async findFirst() {
          assert.fail("Creation must not read sessions");
        },
      },
    },
    () => now,
  );
  await assert.rejects(
    store.create({ userId: "owner" }, input),
    (error: unknown) => {
      assert.ok(error instanceof UploadSessionStoreUnavailable);
      assert.equal(error.message, "Upload session storage is unavailable.");
      assert.equal(error.cause, undefined);
      return true;
    },
  );
});

test("owned lookup queries both identity fields and returns the internal row", async () => {
  const store = new UploadSessionStore({
    upload_sessions: {
      async create() {
        assert.fail("Lookup must not write");
      },
      async findFirst(args) {
        assert.deepEqual(args, {
          where: { id: input.id, user_id: "verified-user" },
        });
        return row;
      },
    },
  });
  assert.strictEqual(
    await store.findOwned({ userId: "verified-user" }, input.id),
    row,
  );
});

test("missing and cross-owner sessions are indistinguishable", async () => {
  const store = new UploadSessionStore({
    upload_sessions: {
      async create() {
        assert.fail("Lookup must not write");
      },
      async findFirst({ where }) {
        return where.id === row.id && where.user_id === row.user_id
          ? row
          : null;
      },
    },
  });
  assert.equal(await store.findOwned({ userId: "other" }, row.id), null);
  assert.equal(
    await store.findOwned({ userId: row.user_id }, "f".repeat(32)),
    null,
  );
});

test("invalid lookup identity is rejected before querying", async () => {
  const store = new UploadSessionStore({
    upload_sessions: {
      async create() {
        assert.fail("Lookup must not write");
      },
      async findFirst() {
        assert.fail("Invalid lookup must not query");
      },
    },
  });
  for (const id of [
    undefined,
    null,
    "",
    "a".repeat(31),
    "A".repeat(32),
    {},
    ["a".repeat(32)],
  ]) {
    await assert.rejects(
      store.findOwned({ userId: "owner" }, id),
      InvalidUploadSession,
    );
  }
  await assert.rejects(
    store.findOwned({ userId: " " }, row.id),
    InvalidUploadSession,
  );
});

test("owned lookup preserves expiry and terminal state for reconciliation", async () => {
  for (const status of ["uploading", "completed", "aborted"]) {
    const expired: upload_sessions = {
      ...row,
      status,
      expires_at: new Date("2020-01-01"),
      completed_at: status === "completed" ? now : null,
    };
    const store = new UploadSessionStore({
      upload_sessions: {
        async create() {
          assert.fail("Lookup must not write");
        },
        async findFirst(args) {
          assert.deepEqual(args, {
            where: { id: row.id, user_id: row.user_id },
          });
          return expired;
        },
      },
    });
    assert.strictEqual(
      await store.findOwned({ userId: row.user_id }, row.id),
      expired,
    );
  }
});

test("lookup failures are sanitized, not mistaken for missing sessions", async () => {
  const store = new UploadSessionStore({
    upload_sessions: {
      async create() {
        assert.fail("Lookup must not write");
      },
      async findFirst() {
        throw new Error("private SQL and credentials");
      },
    },
  });
  await assert.rejects(
    store.findOwned({ userId: row.user_id }, row.id),
    (error: unknown) => {
      assert.ok(error instanceof UploadSessionStoreUnavailable);
      assert.equal(error.message, "Upload session storage is unavailable.");
      assert.equal(error.cause, undefined);
      return true;
    },
  );
});
