import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";
import express from "express";
import type { VerifiedIdentity } from "../src/auth/resolve-user.js";
import type { UserResolver } from "../src/middleware/resolve-principal.js";
import { errorHandler } from "../src/middleware/error-handler.js";

// No dotenv import: use only fake Clerk configuration, never real keys.
process.env.CLERK_PUBLISHABLE_KEY = `pk_test_${Buffer.from("offline.clerk.accounts.dev$").toString("base64")}`;
process.env.CLERK_SECRET_KEY = "sk_test_offline";
process.env.CLERK_TELEMETRY_DISABLED = "1";
process.env.CLERK_ISSUER = "https://offline.clerk.accounts.dev";
process.env.CLERK_AUTHORIZED_PARTIES = "http://localhost:3000";
process.env.CLERK_AUDIENCE = "offline-api";

const { createResolvePrincipal } =
  await import("../src/middleware/resolve-principal.js");
const { requireSession } = await import("../src/middleware/require-session.js");
const { createClerkSessionMiddleware } =
  await import("../src/middleware/clerk-session.js");

const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
});

interface SessionFixture {
  isAuthenticated: boolean;
  userId: string | null;
  sessionId: string | null;
  sessionClaims: Record<string, unknown> | null;
}

const session = {
  isAuthenticated: true,
  userId: "clerk_subject",
  sessionId: "sess_offline",
  sessionClaims: {
    iss: process.env.CLERK_ISSUER,
    sts: "active",
  },
};

function sessionToken(auth: SessionFixture): string {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(
    JSON.stringify({
      alg: "RS256",
      typ: "JWT",
      kid: "offline-test-key",
      cat: "cl_B7d4PD111AAA",
    }),
  ).toString("base64url");
  const claims = Buffer.from(
    JSON.stringify({
      sub: auth.userId,
      sid: auth.sessionId,
      iat: now,
      nbf: now - 5,
      exp: now + 60,
      aud: "offline-api",
      azp: "http://localhost:3000",
      ...auth.sessionClaims,
    }),
  ).toString("base64url");
  const input = `${header}.${claims}`;
  const signature = sign("RSA-SHA256", Buffer.from(input), privateKey);

  return `${input}.${signature.toString("base64url")}`;
}

async function probe(
  auth: SessionFixture,
  resolver: UserResolver,
  options: {
    omitClerk?: boolean;
    omitSessionGuard?: boolean;
    token?: string;
  } = {},
) {
  const app = express();
  let downstreamCalls = 0;

  if (!options.omitClerk) {
    // Verify locally signed fixture JWTs through the real Clerk SDK. The
    // injected public key avoids Clerk/JWKS network calls and private brands.
    app.use(
      createClerkSessionMiddleware({
        jwtKey: publicKey.export({ type: "spki", format: "pem" }).toString(),
      }),
    );
  }

  app.use(express.json());
  app.use((_req, res, next) => {
    res.locals.principal = { userId: "stale_principal" };
    next();
  });
  app.post(
    "/probe",
    ...(options.omitSessionGuard ? [] : [requireSession]),
    createResolvePrincipal(resolver),
    (_req, res) => {
      downstreamCalls++;
      res.json({ principal: res.locals.principal });
    },
  );
  app.use(errorHandler);

  const server = app.listen(0, "127.0.0.1");

  try {
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");

    const response = await fetch(`http://127.0.0.1:${address.port}/probe`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-User-Id": "attacker_internal_id",
        ...(auth.isAuthenticated
          ? { Authorization: `Bearer ${options.token ?? sessionToken(auth)}` }
          : {}),
      },
      body: JSON.stringify({
        userId: "attacker_internal_id",
        issuer: "https://attacker.example",
        subject: "attacker_subject",
      }),
    });
    const body: unknown = await response.json();

    return {
      status: response.status,
      headers: response.headers,
      body,
      downstreamCalls,
    };
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
}

test("attaches only the resolved internal ID, ignoring caller identity", async () => {
  const identities: VerifiedIdentity[] = [];
  const response = await probe(session, async (identity) => {
    identities.push(identity);
    return { userId: "existing_internal_id" };
  });

  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.downstreamCalls, 1);
  assert.deepEqual(identities, [
    { issuer: session.sessionClaims.iss, subject: session.userId },
  ]);
  assert.deepEqual(response.body, {
    principal: { userId: "existing_internal_id" },
  });
});

test("rejects invalid session identity before calling the resolver", async () => {
  for (const auth of [
    { ...session, isAuthenticated: false },
    { ...session, userId: null },
    { ...session, userId: "   " },
    { ...session, sessionId: null },
    { ...session, sessionClaims: null },
    { ...session, sessionClaims: { iss: "https://wrong.example" } },
    {
      ...session,
      sessionClaims: { ...session.sessionClaims, aud: "wrong-audience" },
    },
    { ...session, sessionClaims: { ...session.sessionClaims, sts: "pending" } },
    {
      ...session,
      sessionClaims: {
        ...session.sessionClaims,
        exp: Math.floor(Date.now() / 1000) - 60,
      },
    },
  ]) {
    let resolutions = 0;
    const response = await probe(auth, async () => {
      resolutions++;
      return { userId: "must_not_be_used" };
    });

    assert.equal(response.status, 401);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("www-authenticate"), "Bearer");
    assert.equal(resolutions, 0);
    assert.equal(response.downstreamCalls, 0);
    assert.deepEqual(response.body, {
      code: "UNAUTHENTICATED",
      message: "Sign in to continue.",
    });
  }
});

test("accepts sessions without the optional sts claim", async () => {
  const response = await probe(
    { ...session, sessionClaims: { iss: session.sessionClaims.iss } },
    async () => ({ userId: "internal_id" }),
  );

  assert.equal(response.status, 200);
  assert.equal(response.downstreamCalls, 1);
});

test("Clerk rejects missing or empty azp before user resolution", async () => {
  for (const azp of [undefined, ""]) {
    let resolutions = 0;
    const response = await probe(
      {
        ...session,
        sessionClaims: { ...session.sessionClaims, azp },
      },
      async () => {
        resolutions++;
        return { userId: "must_not_be_used" };
      },
    );

    assert.equal(response.status, 401);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("www-authenticate"), "Bearer");
    assert.equal(resolutions, 0);
    assert.equal(response.downstreamCalls, 0);
    assert.deepEqual(response.body, {
      code: "UNAUTHENTICATED",
      message: "Sign in to continue.",
    });
  }
});

test("rejects disallowed or malformed azp before user resolution", async () => {
  for (const azp of [
    "https://attacker.example",
    "http://localhost:3000/",
    " http://localhost:3000",
    null,
    123,
    false,
    [],
    {},
    ["http://localhost:3000"],
  ]) {
    let resolutions = 0;
    const response = await probe(
      {
        ...session,
        sessionClaims: { ...session.sessionClaims, azp },
      },
      async () => {
        resolutions++;
        return { userId: "must_not_be_used" };
      },
    );

    assert.equal(response.status, 401);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("www-authenticate"), "Bearer");
    assert.equal(resolutions, 0);
    assert.equal(response.downstreamCalls, 0);
  }
});

test("Clerk rejects disallowed azp even if the session guard is omitted", async () => {
  let resolutions = 0;
  const response = await probe(
    {
      ...session,
      sessionClaims: {
        ...session.sessionClaims,
        azp: "https://attacker.example",
      },
    },
    async () => {
      resolutions++;
      return { userId: "must_not_be_used" };
    },
    { omitSessionGuard: true },
  );

  assert.equal(response.status, 401);
  assert.equal(resolutions, 0);
  assert.equal(response.downstreamCalls, 0);
});

test("tampering azp to an allowed value does not bypass signature verification", async () => {
  const original = sessionToken({
    ...session,
    sessionClaims: {
      ...session.sessionClaims,
      azp: "https://attacker.example",
    },
  });
  const parts = original.split(".");
  const forgedClaims = Buffer.from(
    JSON.stringify({
      sub: session.userId,
      sid: session.sessionId,
      iss: session.sessionClaims.iss,
      sts: "active",
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 60,
      aud: "offline-api",
      azp: "http://localhost:3000",
    }),
  ).toString("base64url");
  let resolutions = 0;
  const response = await probe(
    session,
    async () => {
      resolutions++;
      return { userId: "must_not_be_used" };
    },
    { token: `${parts[0]}.${forgedClaims}.${parts[2]}` },
  );

  assert.equal(response.status, 401);
  assert.equal(resolutions, 0);
  assert.equal(response.downstreamCalls, 0);
});

test("returns a safe 503 without continuing on resolver failure", async () => {
  const response = await probe(session, async () => {
    throw new Error("private password, SQL and provider token");
  });

  assert.equal(response.status, 503);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.downstreamCalls, 0);
  assert.deepEqual(response.body, {
    code: "identity_unavailable",
    message: "User account is temporarily unavailable.",
  });
});

test("rejects an empty resolved internal ID", async () => {
  const response = await probe(session, async () => ({ userId: "" }));

  assert.equal(response.status, 503);
  assert.equal(response.downstreamCalls, 0);
});

test("keeps concurrent request principals isolated", async () => {
  const [first, second] = await Promise.all(
    ["first", "second"].map((subject) =>
      probe({ ...session, userId: subject }, async (identity) => ({
        userId: `internal_${identity.subject}`,
      })),
    ),
  );

  assert.deepEqual(first.body, {
    principal: { userId: "internal_first" },
  });
  assert.deepEqual(second.body, {
    principal: { userId: "internal_second" },
  });
});

test("missing Clerk wiring fails closed without database resolution", async () => {
  let resolutions = 0;
  const response = await probe(
    session,
    async () => {
      resolutions++;
      return { userId: "must_not_be_used" };
    },
    { omitClerk: true },
  );

  assert.equal(response.status, 500);
  assert.equal(resolutions, 0);
  assert.equal(response.downstreamCalls, 0);
  assert.deepEqual(response.body, {
    code: "INTERNAL_ERROR",
    message: "Internal server error",
  });
});
