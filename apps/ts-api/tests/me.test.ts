import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { z } from "zod";

// Importing the app constructs the Better Auth instance, which requires a
// database URL. An unreachable fake keeps this suite offline; injected session
// readers below never issue a query.
process.env.DATABASE_URL ??= "postgresql://offline:offline@127.0.0.1:1/offline";

const { createApp } = await import("../src/app.js");
const { withHttpApp } = await import("./helpers/http.js");

test("GET /me returns only the Better Auth user ID", async () => {
  const requests: Headers[] = [];
  const app = createApp({
    readSession: async (headers) => {
      requests.push(headers);
      return { user: { id: "better_auth_user" } };
    },
  });

  await withHttpApp(app, async (baseUrl) => {
    const response = await fetch(
      `${baseUrl}/me?userId=attacker&subject=attacker`,
      {
        headers: {
          Accept: "application/json",
          Cookie: "better-auth.session_token=fixture",
          "X-User-Id": "attacker",
        },
        redirect: "manual",
      },
    );
    const body: unknown = await response.json();

    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.match(
      response.headers.get("content-type") ?? "",
      /^application\/json/,
    );
    assert.equal(response.headers.get("x-powered-by"), null);
    assert.deepEqual(body, { userId: "better_auth_user" });
    assert.equal(requests.length, 1);
    assert.equal(
      requests[0].get("cookie"),
      "better-auth.session_token=fixture",
    );
    assert.equal(requests[0].get("x-user-id"), "attacker");
  });
});

test("GET /me rejects missing or blank sessions without leaking details", async () => {
  for (const session of [
    null,
    {},
    { user: {} },
    { user: { id: "" } },
    { user: { id: "   " } },
    { user: { id: 123 } },
  ]) {
    const app = createApp({ readSession: async () => session });

    await withHttpApp(app, async (baseUrl) => {
      const response = await fetch(`${baseUrl}/me`, {
        headers: { Accept: "application/json" },
        redirect: "manual",
      });

      assert.equal(response.status, 401);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(response.headers.get("www-authenticate"), null);
      assert.equal(response.headers.get("location"), null);
      assert.deepEqual(await response.json(), {
        code: "UNAUTHENTICATED",
        message: "Sign in to continue.",
      });
    });
  }
});

test("GET /me returns a safe 503 when the session store is unavailable", async () => {
  const app = createApp({
    readSession: async () => {
      throw new Error("private database credentials and SQL");
    },
  });

  await withHttpApp(app, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/me`, {
      headers: {
        Accept: "application/json",
        Cookie: "better-auth.session_token=fixture",
      },
    });

    assert.equal(response.status, 503);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), {
      code: "identity_unavailable",
      message: "User account is temporarily unavailable.",
    });
  });
});

test("health stays public and unknown routes do not read sessions", async () => {
  let reads = 0;
  const app = createApp({
    readSession: async () => {
      reads++;
      return { user: { id: "must_not_be_used" } };
    },
  });

  await withHttpApp(app, async (baseUrl) => {
    const health = await fetch(`${baseUrl}/healthz`);
    assert.equal(health.status, 204);
    assert.equal(await health.text(), "");

    const missing = await fetch(`${baseUrl}/not-a-route`);
    assert.equal(missing.status, 404);
    assert.deepEqual(await missing.json(), {
      code: "NOT_FOUND",
      message: "Route not found",
    });
  });

  assert.equal(reads, 0);
});

test("GET /me matches the OpenAPI contract", async () => {
  const contract: unknown = JSON.parse(
    await readFile(
      new URL("../../api/openapi/openapi.yaml", import.meta.url),
      "utf8",
    ),
  );

  z.object({
    paths: z.object({
      "/me": z.object({ get: z.object({}) }),
    }),
    components: z.object({
      schemas: z.object({
        Me: z.object({
          required: z.tuple([z.literal("userId")]),
          additionalProperties: z.literal(false),
          properties: z.strictObject({
            userId: z.object({
              type: z.literal("string"),
              minLength: z.literal(1),
            }),
          }),
        }),
      }),
    }),
  }).parse(contract);
});
