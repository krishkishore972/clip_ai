import assert from "node:assert/strict";
import { test } from "node:test";
import { principalSchema } from "../src/auth/schemas.js";

test("principal requires a nonblank user ID and rejects extra fields", () => {
  assert.deepEqual(principalSchema.parse({ userId: " existing_id " }), {
    userId: " existing_id ",
  });
  assert.equal(principalSchema.safeParse({ userId: "   " }).success, false);
  assert.equal(principalSchema.safeParse({ userId: undefined }).success, false);
  assert.equal(principalSchema.safeParse({ userId: 42 }).success, false);
  assert.equal(
    principalSchema.safeParse({ userId: "user", issuer: "private" }).success,
    false,
  );
});
