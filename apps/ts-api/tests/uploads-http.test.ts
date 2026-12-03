import assert from "node:assert/strict";
import { test } from "node:test";
import { withHttpApp } from "./helpers/http.js";
import type { UploadRoutesService } from "../src/handlers/uploads.js";
import { UploadError } from "../src/upload/errors.js";
import { UploadStorageError } from "../src/upload/s3-storage.js";

process.env.DATABASE_URL ??= "postgresql://offline:offline@127.0.0.1:1/offline";
const { createApp } = await import("../src/app.js");
const id = "a".repeat(32);
const session = {
  uploadId: id,
  status: "uploading" as const,
  partSizeBytes: 16_777_216,
  partCount: 1,
  expiresAt: "2026-12-02T00:00:00.000Z",
  uploadedParts: null,
};
function fixture() {
  const calls: unknown[][] = [];
  const service: UploadRoutesService = {
    async create(...args) {
      calls.push(args);
      return session;
    },
    async get(...args) {
      calls.push(args);
      return session;
    },
    async signParts(...args) {
      calls.push(args);
      return { parts: [] };
    },
    async complete(...args) {
      calls.push(args);
      return { ...session, status: "uploaded_unvalidated" };
    },
    async abort(...args) {
      calls.push(args);
    },
  };
  return { calls, service };
}

test("all upload routes require authentication before invoking a service", async () => {
  const f = fixture();
  const app = createApp({ uploads: f.service, readSession: async () => null });
  await withHttpApp(app, async (url) => {
    for (const [method, path] of [
      ["POST", "/uploads"],
      ["GET", `/uploads/${id}`],
      ["POST", `/uploads/${id}/parts/sign`],
      ["POST", `/uploads/${id}/complete`],
      ["DELETE", `/uploads/${id}`],
      ["GET", `/media/${id}/status`],
      ["GET", `/media/${id}/preparation`],
    ])
      assert.equal((await fetch(`${url}${path}`, { method })).status, 401);
  });
  assert.equal(f.calls.length, 0);
});

test("routes use only the verified principal and return token-free public responses", async () => {
  const f = fixture();
  const app = createApp({
    uploads: f.service,
    readSession: async (headers) =>
      headers.get("cookie") ? { user: { id: "verified" } } : null,
  });
  await withHttpApp(app, async (url) => {
    const response = await fetch(`${url}/uploads?userId=attacker`, {
      method: "POST",
      headers: {
        Cookie: "session=fake",
        "Content-Type": "application/json",
        "X-User-Id": "attacker",
      },
      body: JSON.stringify({ userId: "body-attacker" }),
    });
    assert.equal(response.status, 201);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(f.calls[0][0], { userId: "verified" });
    assert.deepEqual(await response.json(), session);
  });
});

test("cross-origin and non-JSON mutations are denied before service work", async () => {
  const f = fixture();
  const app = createApp({
    uploads: f.service,
    apiBaseUrl: "https://api.example.test",
    readSession: async () => ({ user: { id: "owner" } }),
  });
  await withHttpApp(app, async (url) => {
    const blockedHeaders: Record<string, string>[] = [
      {
        Origin: "https://attacker.example",
        "Content-Type": "application/json",
      },
      { Origin: "null", "Content-Type": "application/json" },
      { "Sec-Fetch-Site": "cross-site", "Content-Type": "application/json" },
    ];
    for (const headers of blockedHeaders)
      assert.equal(
        (await fetch(`${url}/uploads`, { method: "POST", headers, body: "{}" }))
          .status,
        403,
      );
    assert.equal(
      (
        await fetch(`${url}/uploads`, {
          method: "POST",
          headers: { "Content-Type": "text/plain" },
          body: "{}",
        })
      ).status,
      415,
    );
    assert.equal(f.calls.length, 0);
    assert.equal(
      (
        await fetch(`${url}/uploads`, {
          method: "POST",
          headers: {
            Origin: "https://api.example.test",
            "Content-Type": "application/json",
          },
          body: "{}",
        })
      ).status,
      201,
    );
  });
});

test("JSON failures are bounded and do not invoke the upload service", async () => {
  const f = fixture();
  const app = createApp({
    uploads: f.service,
    readSession: async () => ({ user: { id: "owner" } }),
  });
  await withHttpApp(app, async (url) => {
    const headers = { "Content-Type": "application/json" };
    assert.equal(
      (await fetch(`${url}/uploads`, { method: "POST", headers, body: "{" }))
        .status,
      400,
    );
    assert.equal(
      (
        await fetch(`${url}/uploads`, {
          method: "POST",
          headers,
          body: JSON.stringify({ large: "x".repeat(1024 * 1024) }),
        })
      ).status,
      413,
    );
  });
  assert.equal(f.calls.length, 0);
});

test("domain and storage errors map to safe HTTP responses", async () => {
  for (const [error, expected] of [
    [new UploadError("upload_not_found"), 404],
    [new UploadError("upload_conflict"), 409],
    [new UploadError("file_too_large"), 413],
    [new UploadStorageError("unavailable"), 503],
    [new Error("private SQL secret"), 500],
  ] as const) {
    const f = fixture();
    f.service.get = async () => {
      throw error;
    };
    const app = createApp({
      uploads: f.service,
      readSession: async () => ({ user: { id: "owner" } }),
    });
    await withHttpApp(app, async (url) => {
      const response = await fetch(`${url}/uploads/${id}`);
      assert.equal(response.status, expected);
      assert.equal(
        (await response.text()).includes("private SQL secret"),
        false,
      );
    });
  }
});
