import assert from "node:assert/strict";
import { request } from "node:http";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { z } from "zod";
import type { VerifiedIdentity } from "../src/auth/resolve-user.js";
import {
  fixtureClerkOptions,
  fixtureIssuer,
  fixtureToken,
} from "./helpers/clerk-fixture.js";
import { withHttpApp } from "./helpers/http.js";
import type { AccountDiagnostic } from "../src/middleware/account-diagnostics.js";

const { createApp } = await import("../src/app.js");

test("account setup diagnostics report safe status and SDK category once", async () => {
  const diagnostics: AccountDiagnostic[] = [];
  let resolutions = 0;
  const app = createApp({
    clerk: fixtureClerkOptions,
    accountDiagnostics: (diagnostic) => diagnostics.push(diagnostic),
    resolveUser: async () => {
      resolutions++;
      return { userId: "must_not_be_logged" };
    },
  });

  await withHttpApp(app, async (baseUrl) => {
    const token = fixtureToken({ azp: undefined });
    const response = await fetch(`${baseUrl}/me?private=must_not_be_logged`, {
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${token}`,
        "X-Private": "must_not_be_logged",
      },
    });
    await response.arrayBuffer();

    assert.equal(response.status, 401);
    assert.equal(resolutions, 0);
    assert.deepEqual(diagnostics, [
      {
        event: "account_setup",
        method: "GET",
        path: "/me",
        status: 401,
        authorizationPresent: true,
        reason: "CLERK_AUTHORIZED_PARTY_REJECTED",
      },
    ]);
    assert.ok(!JSON.stringify(diagnostics).includes(token));
    assert.ok(!JSON.stringify(diagnostics).includes("must_not_be_logged"));

    await fetch(`${baseUrl}/healthz`);
    assert.equal(diagnostics.length, 1);
  });
});

test("GET /me returns only the resolved internal ID and matches the contract", async () => {
  const identities: VerifiedIdentity[] = [];
  const app = createApp({
    clerk: fixtureClerkOptions,
    resolveUser: async (identity) => {
      identities.push(identity);
      return { userId: "existing_internal_id" };
    },
  });

  await withHttpApp(app, async (baseUrl) => {
    const response = await fetch(
      `${baseUrl}/me?userId=attacker&subject=attacker`,
      {
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${fixtureToken()}`,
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
    assert.deepEqual(body, { userId: "existing_internal_id" });
    assert.deepEqual(identities, [
      { issuer: fixtureIssuer, subject: "fixture_subject" },
    ]);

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
});

test("GET /me rejects invalid authentication without resolving users or redirecting", async () => {
  let resolutions = 0;
  const app = createApp({
    clerk: fixtureClerkOptions,
    resolveUser: async () => {
      resolutions++;
      return { userId: "must_not_be_used" };
    },
  });

  await withHttpApp(app, async (baseUrl) => {
    for (const authorization of [
      undefined,
      "Basic invalid",
      "Bearer invalid",
      `Bearer ${fixtureToken({ azp: undefined })}`,
      `Bearer ${fixtureToken({ azp: "" })}`,
      `Bearer ${fixtureToken({ azp: "https://attacker.example" })}`,
      `Bearer ${fixtureToken({ iss: "https://wrong.example" })}`,
      `Bearer ${fixtureToken({ aud: "wrong-audience" })}`,
      `Bearer ${fixtureToken({ exp: Math.floor(Date.now() / 1000) - 60 })}`,
    ]) {
      const response = await fetch(`${baseUrl}/me`, {
        headers: {
          Accept: "application/json",
          ...(authorization ? { Authorization: authorization } : {}),
        },
        redirect: "manual",
      });

      assert.equal(response.status, 401);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(response.headers.get("www-authenticate"), "Bearer");
      assert.equal(response.headers.get("location"), null);
      assert.deepEqual(await response.json(), {
        code: "UNAUTHENTICATED",
        message: "Sign in to continue.",
      });
    }
  });

  assert.equal(resolutions, 0);
});

test("GET /me returns a safe 503 when internal-user resolution fails", async () => {
  const app = createApp({
    clerk: fixtureClerkOptions,
    resolveUser: async () => {
      throw new Error("private database credentials and SQL");
    },
  });

  await withHttpApp(app, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/me`, {
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${fixtureToken()}`,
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

test("health stays public and unknown routes do not resolve users", async () => {
  let resolutions = 0;
  const app = createApp({
    clerk: fixtureClerkOptions,
    resolveUser: async () => {
      resolutions++;
      return { userId: "must_not_be_used" };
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

  assert.equal(resolutions, 0);
});

test("GET /me rejects duplicate Authorization headers", async () => {
  let resolutions = 0;
  const app = createApp({
    clerk: fixtureClerkOptions,
    resolveUser: async () => {
      resolutions++;
      return { userId: "must_not_be_used" };
    },
  });

  await withHttpApp(app, async (baseUrl) => {
    const token = fixtureToken();
    const result = await new Promise<{ status: number; body: string }>(
      (resolve, reject) => {
        const outgoing = request(
          `${baseUrl}/me`,
          {
            headers: [
              "Host",
              new URL(baseUrl).host,
              "Accept",
              "application/json",
              "Authorization",
              `Bearer ${token}`,
              "authorization",
              `Bearer ${token}`,
            ],
          },
          (response) => {
            let body = "";
            response.setEncoding("utf8");
            response.on("data", (chunk: string) => {
              body += chunk;
            });
            response.on("end", () =>
              resolve({ status: response.statusCode ?? 0, body }),
            );
            response.on("error", reject);
          },
        );
        outgoing.on("error", reject);
        outgoing.end();
      },
    );

    assert.equal(result.status, 401);
    assert.deepEqual(JSON.parse(result.body), {
      code: "UNAUTHENTICATED",
      message: "Sign in to continue.",
    });
  });

  assert.equal(resolutions, 0);
});

test("GET /me is bearer-only and does not fall back to cookies", async () => {
  const identities: VerifiedIdentity[] = [];
  const app = createApp({
    clerk: fixtureClerkOptions,
    resolveUser: async (identity) => {
      identities.push(identity);
      return { userId: `internal_${identity.subject}` };
    },
  });

  await withHttpApp(app, async (baseUrl) => {
    const cookie = `__session=${fixtureToken({ sub: "cookie_subject" })}`;

    for (const authorization of [undefined, "Bearer invalid"]) {
      const response = await fetch(`${baseUrl}/me`, {
        headers: {
          Accept: "application/json",
          Cookie: cookie,
          ...(authorization ? { Authorization: authorization } : {}),
        },
        redirect: "manual",
      });

      assert.equal(response.status, 401);
      assert.equal(response.headers.get("location"), null);
      await response.arrayBuffer();
    }

    assert.equal(identities.length, 0);

    const response = await fetch(`${baseUrl}/me`, {
      headers: {
        Accept: "application/json",
        Cookie: cookie,
        Authorization: `Bearer ${fixtureToken({ sub: "bearer_subject" })}`,
      },
      redirect: "manual",
    });

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      userId: "internal_bearer_subject",
    });
    assert.deepEqual(identities, [
      { issuer: fixtureIssuer, subject: "bearer_subject" },
    ]);
  });
});
