import assert from "node:assert/strict";
import { test } from "node:test";
import { loadUploadConfig } from "../src/config/upload.js";
import type { upload_sessions } from "../src/generated/prisma/client.js";
import { UploadService } from "../src/upload/service.js";
import { UploadError } from "../src/upload/errors.js";
import { FakeUploadStorage } from "./helpers/upload-storage.js";
import { uploadSessionResponseSchema } from "../src/upload/contracts.js";
import { createUploadSessionSchema } from "../src/upload/schemas.js";

const config = loadUploadConfig({
  S3_BUCKET: "test-bucket",
  AWS_REGION: "us-east-1",
});
const principal = { userId: "owner" };
export const uploadRequest = {
  filename: "source.mp4",
  contentType: "video/mp4",
  sizeBytes: 20_000_000,
  clipPreferences: {
    candidateCount: 2,
    minDurationMs: 5000,
    maxDurationMs: 20000,
  },
};
function fixture() {
  const rows = new Map<string, upload_sessions>();
  const storage = new FakeUploadStorage();
  let failInsert = false;
  let failRecording = false;
  let records = 0;
  const service = new UploadService(
    {
      async create(owner, input) {
        if (failInsert) throw new Error("database failed");
        const value = createUploadSessionSchema.parse(input);
        const row: upload_sessions = {
          id: value.id,
          user_id: owner.userId,
          storage_bucket: value.storageBucket,
          storage_key: value.storageKey,
          s3_upload_id: value.s3UploadId,
          original_filename: value.filename,
          declared_content_type: value.contentType,
          size_bytes: BigInt(value.sizeBytes),
          part_size_bytes: value.partSizeBytes,
          candidate_count: value.clipPreferences.candidateCount,
          min_duration_ms: BigInt(value.clipPreferences.minDurationMs),
          max_duration_ms: BigInt(value.clipPreferences.maxDurationMs),
          status: "uploading",
          claim_token: null,
          lease_until: null,
          completed_at: null,
          created_at: new Date(),
          updated_at: new Date(),
          expires_at: value.expiresAt,
        };
        rows.set(row.id, row);
        return structuredClone(row);
      },
      async findOwned(owner, id) {
        const row = rows.get(String(id));
        return row?.user_id === owner.userId ? structuredClone(row) : null;
      },
    },
    {
      async claimCompletion(owner, id) {
        return claim(owner.userId, String(id), "completing");
      },
      async claimAbort(owner, id) {
        return claim(owner.userId, String(id), "aborting");
      },
      async finishAbort(owner, id, token) {
        const row = rows.get(String(id));
        if (!row || row.user_id !== owner.userId || row.claim_token !== token)
          return null;
        row.status = "aborted";
        row.claim_token = null;
        row.lease_until = null;
        return structuredClone(row);
      },
    },
    storage,
    {
      async finish(_owner, claimed) {
        if (failRecording) throw new Error("recording failed");
        const row = rows.get(claimed.id)!;
        row.status = "completed";
        row.claim_token = null;
        row.lease_until = null;
        row.completed_at = new Date();
        records++;
        return structuredClone(row);
      },
    },
    config,
  );
  function claim(userId: string, id: string, status: string) {
    const row = rows.get(id);
    if (
      !row ||
      row.user_id !== userId ||
      (row.status !== "uploading" &&
        !(
          row.status === status &&
          row.lease_until &&
          row.lease_until < new Date()
        ))
    )
      return null;
    row.status = status;
    row.claim_token = crypto.randomUUID();
    row.lease_until = new Date(Date.now() + 300_000);
    return structuredClone(row);
  }
  async function create() {
    const response = await service.create(
      principal,
      uploadRequest,
      new AbortController().signal,
    );
    const row = rows.get(response.uploadId)!;
    const upload = storage.uploads.get(row.storage_key)!;
    upload.parts = [
      { partNumber: 1, eTag: '"one"', sizeBytes: 16_777_216 },
      { partNumber: 2, eTag: '"two"', sizeBytes: 3_222_784 },
    ];
    return row;
  }
  return {
    service,
    storage,
    rows,
    create,
    failInsert: () => {
      failInsert = true;
    },
    failRecording: (value: boolean) => {
      failRecording = value;
    },
    records: () => records,
  };
}
const signal = () => new AbortController().signal;
const completion = {
  parts: [
    { partNumber: 1, eTag: '"one"' },
    { partNumber: 2, eTag: '"two"' },
  ],
};
function failure(code: UploadError["code"]) {
  return (error: unknown) =>
    error instanceof UploadError && error.code === code;
}

test("upload workflow creates, signs, verifies, completes and replays without duplicate recording", async () => {
  const f = fixture();
  const row = await f.create();
  const signed = await f.service.signParts(
    principal,
    row.id,
    { partNumbers: [1] },
    signal(),
  );
  assert.equal(signed.parts.length, 1);
  assert.ok(new Date(signed.parts[0].expiresAt) <= row.expires_at);
  const result = await f.service.complete(
    principal,
    row.id,
    completion,
    signal(),
  );
  uploadSessionResponseSchema.parse(result);
  assert.equal(result.status, "uploaded_unvalidated");
  assert.equal("storage_key" in result, false);
  assert.equal("uploadToken" in result, false);
  assert.equal(
    (await f.service.complete(principal, row.id, completion, signal())).status,
    "uploaded_unvalidated",
  );
  assert.equal(f.records(), 1);
  assert.equal(f.storage.calls.filter((call) => call === "complete").length, 1);
  await assert.rejects(
    f.service.abort(principal, row.id, signal()),
    failure("upload_conflict"),
  );
});

test("unowned and missing sessions are denied before S3 work", async () => {
  const f = fixture();
  const row = await f.create();
  const before = f.storage.calls.length;
  for (const id of [row.id, "f".repeat(32)]) {
    const other = { userId: "other" };
    await assert.rejects(
      f.service.get(other, id, signal()),
      failure("upload_not_found"),
    );
    await assert.rejects(
      f.service.signParts(other, id, { partNumbers: [1] }, signal()),
      failure("upload_not_found"),
    );
    await assert.rejects(
      f.service.complete(other, id, completion, signal()),
      failure("upload_not_found"),
    );
    await assert.rejects(
      f.service.abort(other, id, signal()),
      failure("upload_not_found"),
    );
  }
  assert.equal(f.storage.calls.length, before);
});

test("invalid creates are rejected before storage mutations", async () => {
  const f = fixture();
  for (const input of [
    { ...uploadRequest, userId: "attacker" },
    { ...uploadRequest, filename: "source.webm" },
    { ...uploadRequest, filename: "../source.mp4" },
    { ...uploadRequest, sizeBytes: 0 },
  ])
    await assert.rejects(
      f.service.create(principal, input, signal()),
      failure("invalid_upload"),
    );
  await assert.rejects(
    f.service.create(
      principal,
      { ...uploadRequest, sizeBytes: 2_000_000_001 },
      signal(),
    ),
    failure("file_too_large"),
  );
  assert.equal(f.storage.calls.length, 0);
});

test("definite insert failure aborts the newly created multipart", async () => {
  const f = fixture();
  f.failInsert();
  await assert.rejects(f.service.create(principal, uploadRequest, signal()));
  assert.equal(f.storage.uploads.size, 0);
  assert.deepEqual(f.storage.calls, ["begin", "abort"]);
});

test("wrong S3 part size or ETag prevents complete and database recording", async () => {
  for (const invalid of ["size", "etag"]) {
    const f = fixture();
    const row = await f.create();
    const part = f.storage.uploads.get(row.storage_key)!.parts[0];
    if (invalid === "size") part.sizeBytes--;
    else part.eTag = '"wrong"';
    await assert.rejects(
      f.service.complete(principal, row.id, completion, signal()),
      failure("upload_conflict"),
    );
    assert.equal(f.records(), 0);
    assert.equal(f.storage.calls.includes("complete"), false);
  }
});

test("ambiguous S3 completion reconciles through HEAD without blind replay", async () => {
  const f = fixture();
  const row = await f.create();
  f.storage.completeThenThrow = true;
  assert.equal(
    (await f.service.complete(principal, row.id, completion, signal())).status,
    "uploaded_unvalidated",
  );
  assert.equal(f.storage.calls.filter((call) => call === "complete").length, 1);
});

test("S3 success plus DB failure can recover the missing multipart after the lease", async () => {
  const f = fixture();
  const row = await f.create();
  f.failRecording(true);
  await assert.rejects(
    f.service.complete(principal, row.id, completion, signal()),
  );
  row.lease_until = new Date(Date.now() - 1);
  f.failRecording(false);
  assert.equal(
    (await f.service.complete(principal, row.id, completion, signal())).status,
    "uploaded_unvalidated",
  );
  assert.equal(f.storage.calls.filter((call) => call === "complete").length, 1);
});

test("wrong final metadata never records an asset", async () => {
  const f = fixture();
  const row = await f.create();
  f.storage.wrongHead = true;
  await assert.rejects(
    f.service.complete(principal, row.id, completion, signal()),
    failure("upload_conflict"),
  );
  assert.equal(f.records(), 0);
});

test("abort confirms multipart absence, never deletes a source object and is repeatable", async () => {
  const f = fixture();
  const row = await f.create();
  await f.service.abort(principal, row.id, signal());
  assert.equal(row.status, "aborted");
  assert.equal(f.storage.uploads.size, 0);
  await f.service.abort(principal, row.id, signal());
  assert.equal(f.records(), 0);
});

test("signing refuses expired sessions, duplicates and out-of-range parts", async () => {
  const f = fixture();
  const row = await f.create();
  for (const partNumbers of [[1, 1], [3], []]) {
    await assert.rejects(
      f.service.signParts(principal, row.id, { partNumbers }, signal()),
      failure("invalid_upload"),
    );
  }
  row.expires_at = new Date(Date.now() - 1);
  await assert.rejects(
    f.service.signParts(principal, row.id, { partNumbers: [1] }, signal()),
    failure("upload_conflict"),
  );
});

test("failed abort leaves a recoverable claim, never a false terminal success", async () => {
  const f = fixture();
  const row = await f.create();
  f.storage.failAbort = true;
  await assert.rejects(f.service.abort(principal, row.id, signal()));
  assert.equal(row.status, "aborting");
  assert.ok(row.claim_token);
  assert.equal(f.storage.uploads.size, 1);
  f.storage.failAbort = false;
  row.lease_until = new Date(Date.now() - 1);
  await f.service.abort(principal, row.id, signal());
  assert.equal(row.status, "aborted");
});

test("cancelled create does not start a multipart upload", async () => {
  const f = fixture();
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    f.service.create(principal, uploadRequest, controller.signal),
  );
  assert.equal(f.storage.calls.length, 0);
});

test("bucket configuration changes cannot redirect an existing upload", async () => {
  const f = fixture();
  const row = await f.create();
  row.storage_bucket = "other-bucket";
  const before = f.storage.calls.length;
  await assert.rejects(
    f.service.complete(principal, row.id, completion, signal()),
    failure("upload_conflict"),
  );
  assert.equal(f.storage.calls.length, before);
});
