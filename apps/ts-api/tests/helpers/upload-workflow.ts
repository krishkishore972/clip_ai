import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { loadUploadConfig } from "../../src/config/upload.js";
import type { PrismaClient } from "../../src/generated/prisma/client.js";
import { UploadCompletionStore } from "../../src/upload/completion-store.js";
import { UploadSessionClaimStore } from "../../src/upload/claim-store.js";
import { UploadSessionStore } from "../../src/upload/session-store.js";
import { UploadService } from "../../src/upload/service.js";
import { MediaStatusReader } from "../../src/upload/media-status.js";
import { uploadSessionResponseSchema } from "../../src/upload/contracts.js";
import { UploadError } from "../../src/upload/errors.js";
import { FakeUploadStorage } from "./upload-storage.js";
import { withHttpApp } from "./http.js";

const request = {
  filename: "source.mp4",
  contentType: "video/mp4",
  sizeBytes: 100,
  clipPreferences: {
    candidateCount: 2,
    minDurationMs: 5000,
    maxDurationMs: 20000,
  },
};
const complete = { parts: [{ partNumber: 1, eTag: '"part"' }] };
const principal = { userId: "owner" };

export async function testUploadWorkflow(t: TestContext, prisma: PrismaClient) {
  // Import the Better Auth composition with a deliberately unreachable DB;
  // every HTTP session read below is injected and never queries that instance.
  const old = process.env.DATABASE_URL;
  process.env.DATABASE_URL = "postgresql://offline:offline@127.0.0.1:1/offline";
  const { createApp } = await (async () => {
    try {
      return await import("../../src/app.js");
    } finally {
      if (old === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = old;
    }
  })();
  const storage = new FakeUploadStorage();
  const sessions = new UploadSessionStore(prisma);
  const claims = new UploadSessionClaimStore(prisma);
  const recorder = new UploadCompletionStore(prisma);
  const config = loadUploadConfig({
    S3_BUCKET: "workflow-test",
    AWS_REGION: "us-east-1",
  });
  const service = new UploadService(
    sessions,
    claims,
    storage,
    recorder,
    config,
  );
  const ids: string[] = [];
  const app = createApp({
    uploads: service,
    mediaStatus: new MediaStatusReader(prisma),
    apiBaseUrl: "https://api.example.test",
    readSession: async (headers) => {
      const cookie = headers.get("cookie");
      return cookie === "session=owner"
        ? { user: { id: "owner" } }
        : cookie === "session=other"
          ? { user: { id: "other-owner" } }
          : null;
    },
  });
  const headers = {
    Cookie: "session=owner",
    "Content-Type": "application/json",
  };
  async function create() {
    const response = await service.create(
      principal,
      request,
      new AbortController().signal,
    );
    ids.push(response.uploadId);
    const row = await sessions.findOwned(principal, response.uploadId);
    assert.ok(row);
    storage.uploads.get(row.storage_key)!.parts = [
      { partNumber: 1, eTag: '"part"', sizeBytes: 100 },
    ];
    return row;
  }
  try {
    await t.test(
      "real HTTP and Prisma complete token-free upload atomically and idempotently",
      async () => {
        await withHttpApp(app, async (url) => {
          const created = await fetch(`${url}/uploads`, {
            method: "POST",
            headers,
            body: JSON.stringify(request),
          });
          assert.equal(created.status, 201);
          assert.equal(created.headers.get("cache-control"), "no-store");
          const session = uploadSessionResponseSchema.parse(
            await created.json(),
          );
          ids.push(session.uploadId);
          assert.equal("uploadToken" in session, false);
          const row = await sessions.findOwned(principal, session.uploadId);
          assert.ok(row);
          storage.uploads.get(row.storage_key)!.parts = [
            { partNumber: 1, eTag: '"part"', sizeBytes: 100 },
          ];
          const signed = await fetch(`${url}/uploads/${row.id}/parts/sign`, {
            method: "POST",
            headers,
            body: JSON.stringify({ partNumbers: [1] }),
          });
          assert.equal(signed.status, 200);
          assert.equal(
            (await fetch(`${url}/uploads/${row.id}`, { headers })).status,
            200,
          );
          storage.completeThenThrow = true;
          for (let i = 0; i < 2; i++) {
            const response: Response = await fetch(
              `${url}/uploads/${row.id}/complete`,
              {
                method: "POST",
                headers,
                body: JSON.stringify(complete),
              },
            );
            assert.equal(response.status, 200);
            assert.equal(
              uploadSessionResponseSchema.parse(await response.json()).status,
              "uploaded_unvalidated",
            );
          }
          storage.completeThenThrow = false;
          const asset = await prisma.media_assets.findUniqueOrThrow({
            where: { id: row.id },
          });
          assert.equal(asset.user_id, "owner");
          assert.equal(asset.status, "uploaded_unvalidated");
          assert.equal(asset.size_bytes, 100n);
          assert.equal(
            await prisma.outbox_events.count({ where: { asset_id: row.id } }),
            1,
          );
          const event = await prisma.outbox_events.findFirstOrThrow({
            where: { asset_id: row.id },
          });
          assert.equal(event.task_type, "media:validate");
          assert.equal(event.queue_name, "validation");
          assert.deepEqual(event.payload, { assetId: row.id });
          const preferences =
            await prisma.media_curation_jobs.findUniqueOrThrow({
              where: { asset_id: row.id },
            });
          assert.equal(preferences.candidate_count, 2);
          assert.equal(preferences.prompt_version, "v2");
          assert.equal(
            (await sessions.findOwned(principal, row.id))?.status,
            "completed",
          );
          const status = await fetch(`${url}/media/${row.id}/status`, {
            headers,
          });
          assert.equal(status.status, 200);
          assert.deepEqual(await status.json(), {
            assetId: row.id,
            status: "uploaded_unvalidated",
            attempts: 0,
            maxAttempts: 4,
            failureCode: null,
            updatedAt: asset.updated_at.toISOString(),
            validatedAt: null,
          });
          for (const path of [
            `/uploads/${row.id}`,
            `/media/${row.id}/status`,
          ]) {
            const denied = await fetch(`${url}${path}`, {
              headers: { Cookie: "session=other" },
            });
            assert.equal(denied.status, 404);
          }
          for (const action of ["parts/sign", "complete"]) {
            assert.equal(
              (
                await fetch(`${url}/uploads/${row.id}/${action}`, {
                  method: "POST",
                  headers: { ...headers, Cookie: "session=other" },
                  body: JSON.stringify(
                    action === "complete" ? complete : { partNumbers: [1] },
                  ),
                })
              ).status,
              404,
            );
          }
          assert.equal(
            (
              await fetch(`${url}/uploads/${row.id}`, {
                method: "DELETE",
                headers: { Cookie: "session=other" },
              })
            ).status,
            404,
          );
        });
      },
    );

    await t.test(
      "stale fence rolls back asset, preferences and outbox writes",
      async () => {
        const row = await create();
        const claim = await claims.claimCompletion(principal, row.id);
        assert.ok(claim);
        await prisma.upload_sessions.update({
          where: { id: row.id },
          data: { claim_token: "11111111-1111-4111-8111-111111111111" },
        });
        await assert.rejects(
          recorder.finish(principal, claim),
          (error: unknown) =>
            error instanceof UploadError && error.code === "upload_conflict",
        );
        assert.equal(
          await prisma.media_assets.count({ where: { id: row.id } }),
          0,
        );
        assert.equal(
          await prisma.media_curation_jobs.count({
            where: { asset_id: row.id },
          }),
          0,
        );
        assert.equal(
          await prisma.outbox_events.count({ where: { asset_id: row.id } }),
          0,
        );
        assert.equal(
          (await sessions.findOwned(principal, row.id))?.status,
          "completing",
        );
      },
    );

    await t.test(
      "completed object recovers after lost DB finalization and expired lease",
      async () => {
        const row = await create();
        const claim = await claims.claimCompletion(principal, row.id);
        assert.ok(claim);
        await storage.complete(
          { key: row.storage_key, s3UploadId: row.s3_upload_id },
          complete.parts,
          new AbortController().signal,
        );
        await prisma.upload_sessions.update({
          where: { id: row.id },
          data: {
            created_at: new Date("2020-01-01"),
            expires_at: new Date("2020-01-02"),
            lease_until: new Date("2020-01-03"),
          },
        });
        const completed = await service.complete(
          principal,
          row.id,
          complete,
          new AbortController().signal,
        );
        assert.equal(completed.status, "uploaded_unvalidated");
        assert.equal(
          await prisma.outbox_events.count({ where: { asset_id: row.id } }),
          1,
        );
      },
    );

    await t.test(
      "HTTP abort persists a terminal state without creating an asset",
      async () => {
        const row = await create();
        await withHttpApp(app, async (url) => {
          for (let i = 0; i < 2; i++) {
            assert.equal(
              (
                await fetch(`${url}/uploads/${row.id}`, {
                  method: "DELETE",
                  headers,
                })
              ).status,
              204,
            );
          }
          const conflict = await fetch(`${url}/uploads/${row.id}/complete`, {
            method: "POST",
            headers,
            body: JSON.stringify(complete),
          });
          assert.equal(conflict.status, 409);
        });
        assert.equal(
          (await sessions.findOwned(principal, row.id))?.status,
          "aborted",
        );
        assert.equal(
          await prisma.media_assets.count({ where: { id: row.id } }),
          0,
        );
      },
    );
    await t.test(
      "concurrent service completions publish only one initial event",
      async () => {
        const row = await create();
        const results = await Promise.allSettled([
          service.complete(
            principal,
            row.id,
            complete,
            new AbortController().signal,
          ),
          service.complete(
            principal,
            row.id,
            complete,
            new AbortController().signal,
          ),
        ]);
        assert.ok(results.some((result) => result.status === "fulfilled"));
        for (const result of results) {
          if (result.status === "rejected") {
            assert.ok(result.reason instanceof UploadError);
            assert.equal(result.reason.code, "upload_conflict");
          }
        }
        assert.equal(
          await prisma.media_assets.count({ where: { id: row.id } }),
          1,
        );
        assert.equal(
          await prisma.outbox_events.count({ where: { asset_id: row.id } }),
          1,
        );
      },
    );

    for (const conflict of ["owner", "preferences", "event"] as const) {
      await t.test(
        `completion preserves conflicting existing ${conflict} data`,
        async () => {
          const row = await create();
          const claim = await claims.claimCompletion(principal, row.id);
          assert.ok(claim);
          const asset = await prisma.media_assets.create({
            data: {
              id: row.id,
              user_id: conflict === "owner" ? "other-owner" : principal.userId,
              storage_bucket: row.storage_bucket,
              storage_key: row.storage_key,
              original_filename: row.original_filename,
              declared_content_type: row.declared_content_type,
              size_bytes: row.size_bytes,
            },
          });
          if (conflict === "preferences") {
            await prisma.media_curation_jobs.create({
              data: {
                asset_id: row.id,
                candidate_count: 3,
                min_duration_ms: 5000n,
                max_duration_ms: 20000n,
                prompt_version: "v2",
              },
            });
          }
          if (conflict === "event") {
            await prisma.outbox_events.create({
              data: {
                id: `conflict-${row.id}`,
                asset_id: row.id,
                task_type: "media:prepare",
                queue_name: "preparation",
                payload: {},
                dedupe_key: `validate:${row.id}:initial`,
              },
            });
          }
          await assert.rejects(
            recorder.finish(principal, claim),
            (error: unknown) =>
              error instanceof UploadError && error.code === "upload_conflict",
          );
          assert.deepEqual(
            await prisma.media_assets.findUnique({ where: { id: row.id } }),
            asset,
          );
          assert.equal(
            (await sessions.findOwned(principal, row.id))?.status,
            "completing",
          );
          assert.equal(
            await prisma.outbox_events.count({ where: { asset_id: row.id } }),
            conflict === "event" ? 1 : 0,
          );
          assert.equal(
            await prisma.media_curation_jobs.count({
              where: { asset_id: row.id },
            }),
            conflict === "preferences" ? 1 : 0,
          );
        },
      );
    }
  } finally {
    // Only fixtures created here, on the already-guarded disposable database.
    await prisma.outbox_events.deleteMany({ where: { asset_id: { in: ids } } });
    await prisma.media_curation_jobs.deleteMany({
      where: { asset_id: { in: ids } },
    });
    await prisma.media_assets.deleteMany({ where: { id: { in: ids } } });
    await prisma.upload_sessions.deleteMany({ where: { id: { in: ids } } });
  }
}
