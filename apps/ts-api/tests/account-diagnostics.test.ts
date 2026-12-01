import assert from "node:assert/strict";
import { test } from "node:test";
import { accountReason } from "../src/middleware/account-diagnostics.js";

test("account diagnostics map SDK reasons to closed safe categories", () => {
  assert.equal(
    accountReason(401, "token-invalid-authorized-parties"),
    "CLERK_AUTHORIZED_PARTY_REJECTED",
  );
  assert.equal(
    accountReason(401, "token-invalid-signature"),
    "CLERK_SIGNATURE_REJECTED",
  );
  assert.equal(accountReason(401, "token-expired"), "CLERK_TOKEN_EXPIRED");
  assert.equal(
    accountReason(401, "jwk-remote-failed-to-load"),
    "CLERK_SIGNING_KEY_UNAVAILABLE",
  );
  assert.equal(accountReason(200, undefined), "ACCOUNT_READY");
  assert.equal(accountReason(503, undefined), "IDENTITY_UNAVAILABLE");
  assert.equal(accountReason(500, undefined), "SERVER_ERROR");
  assert.equal(accountReason(307, undefined), "UNEXPECTED_REDIRECT");
});

test("unknown SDK values are not retained in diagnostic categories", () => {
  for (const privateValue of [
    "private token and secret",
    ["private token"],
    { token: "private token" },
    undefined,
    null,
  ]) {
    assert.equal(accountReason(401, privateValue), "SESSION_REJECTED");
  }
});
