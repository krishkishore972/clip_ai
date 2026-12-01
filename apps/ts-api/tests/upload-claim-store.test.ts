import assert from "node:assert/strict";
import { test } from "node:test";
import { UploadSessionClaimStore } from "../src/upload/claim-store.js";
import {
  InvalidUploadSession,
  UploadSessionStoreUnavailable,
} from "../src/upload/session-store.js";

const id = "a".repeat(32);
const principal = { userId: "owner" };

test("invalid claim identities and tokens never query", async () => {
  const store = new UploadSessionClaimStore({
    async $queryRaw() {
      assert.fail("Invalid input must not query");
    },
  });
  await assert.rejects(
    store.claimCompletion({ userId: "" }, id),
    InvalidUploadSession,
  );
  await assert.rejects(
    store.claimAbort(principal, "invalid"),
    InvalidUploadSession,
  );
  await assert.rejects(
    store.finishCompletion(principal, id, ""),
    InvalidUploadSession,
  );
  await assert.rejects(
    store.finishAbort(principal, id, {}),
    InvalidUploadSession,
  );
});

test("conditional misses return null without an existence lookup", async () => {
  let queries = 0;
  const store = new UploadSessionClaimStore({
    async $queryRaw(query) {
      queries++;
      assert.ok(query.values.includes(id));
      assert.ok(query.values.includes(principal.userId));
      assert.match(query.sql, /UPDATE upload_sessions/);
      assert.match(query.sql, /clock_timestamp\(\)/);
      return [];
    },
  });
  assert.equal(await store.claimCompletion(principal, id), null);
  assert.equal(await store.claimAbort(principal, id), null);
  assert.equal(queries, 2);
});

test("claim and finalization failures never leak adapter errors", async () => {
  const store = new UploadSessionClaimStore({
    async $queryRaw() {
      throw new Error("private SQL and credentials");
    },
  });
  for (const action of [
    () => store.claimCompletion(principal, id),
    () => store.claimAbort(principal, id),
    () =>
      store.finishCompletion(
        principal,
        id,
        "11111111-1111-4111-8111-111111111111",
      ),
    () =>
      store.finishAbort(principal, id, "11111111-1111-4111-8111-111111111111"),
  ]) {
    await assert.rejects(action(), (error: unknown) => {
      assert.ok(error instanceof UploadSessionStoreUnavailable);
      assert.equal(error.message, "Upload session storage is unavailable.");
      assert.equal(error.cause, undefined);
      return true;
    });
  }
});
