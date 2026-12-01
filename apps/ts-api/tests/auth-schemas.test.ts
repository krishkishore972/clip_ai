import assert from "node:assert/strict";
import { test } from "node:test";
import {
  principalSchema,
  userRowsSchema,
  verifiedIdentitySchema,
} from "../src/auth/schemas.js";
import "./helpers/clerk-fixture.js";

const { parseAuthConfig } = await import("../src/config/auth.js");

test("Zod validates identity without rewriting issuer, subject or IDs", () => {
  const identity = {
    issuer: "https://issuer.example/",
    subject: " subject-with-spaces ",
  };
  assert.deepEqual(verifiedIdentitySchema.parse(identity), identity);
  assert.deepEqual(principalSchema.parse({ userId: " existing_id " }), {
    userId: " existing_id ",
  });
  assert.equal(principalSchema.safeParse({ userId: "   " }).success, false);
  assert.equal(
    principalSchema.safeParse({ userId: "internal_id", secret: "private" })
      .success,
    false,
  );
  assert.equal(
    verifiedIdentitySchema.safeParse({ issuer: "", subject: "user" }).success,
    false,
  );
});

test("Zod accepts zero or one valid database user row", () => {
  assert.deepEqual(userRowsSchema.parse([]), []);
  assert.deepEqual(userRowsSchema.parse([{ id: "existing" }]), [
    { id: "existing" },
  ]);

  for (const rows of [
    null,
    {},
    [{ id: 123 }],
    [{ id: "" }],
    [{ id: "a" }, { id: "b" }],
  ]) {
    assert.equal(userRowsSchema.safeParse(rows).success, false);
  }
});

test("Zod parses auth environment and requires a nonempty SDK allowlist", () => {
  const environment = {
    CLERK_PUBLISHABLE_KEY: " pk_test_offline ",
    CLERK_SECRET_KEY: " sk_test_offline ",
    CLERK_ISSUER: " https://issuer.example ",
    CLERK_AUTHORIZED_PARTIES: " http://localhost:3000, https://app.example, ",
    CLERK_AUDIENCE: " offline-api ",
  };

  assert.deepEqual(parseAuthConfig(environment), {
    issuer: "https://issuer.example",
    authorizedParties: ["http://localhost:3000", "https://app.example"],
    audience: "offline-api",
  });
  assert.equal(
    parseAuthConfig({ ...environment, CLERK_AUDIENCE: " " }).audience,
    undefined,
  );

  for (const invalid of [
    { ...environment, CLERK_SECRET_KEY: undefined },
    { ...environment, CLERK_AUTHORIZED_PARTIES: ", , " },
  ]) {
    assert.throws(
      () => parseAuthConfig(invalid),
      (error) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /^Invalid auth configuration:/);
        assert.ok(!error.message.includes("sk_test_offline"));
        assert.ok(!error.message.includes("pk_test_offline"));
        return true;
      },
    );
  }
});
