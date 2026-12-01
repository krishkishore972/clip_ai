import assert from "node:assert/strict";
import { test } from "node:test";
import {
  IdentityResolutionError,
  resolveUser,
  type IdentityDatabase,
} from "../src/auth/resolve-user.js";
import type { Prisma } from "../src/generated/prisma/client.js";

const identity = {
  issuer: "https://offline.clerk.accounts.dev",
  subject: "user_offline",
};

function scriptedDatabase(results: unknown[]) {
  const queries: Prisma.Sql[] = [];
  let transactionOptions: { maxWait: number; timeout: number } | undefined;

  const database: IdentityDatabase = {
    async $transaction(operation, options) {
      transactionOptions = options;
      return operation({
        async $queryRaw<T>(query: Prisma.Sql): Promise<T> {
          queries.push(query);

          if (results.length === 0) {
            throw new Error("Unexpected query");
          }

          const result = results.shift();

          if (result instanceof Error) {
            throw result;
          }

          return result as T;
        },
      });
    },
  };

  return { database, queries, options: () => transactionOptions };
}

test("returns an existing internal ID without issuing an insert", async () => {
  const fixture = scriptedDatabase([[], [{ id: "existing_internal_id" }]]);

  assert.deepEqual(await resolveUser(identity, fixture.database), {
    userId: "existing_internal_id",
  });
  assert.equal(fixture.queries.length, 2);
  assert.match(fixture.queries[0].sql, /statement_timeout/);
  assert.deepEqual(fixture.queries[1].values, [
    identity.issuer,
    identity.subject,
  ]);
  assert.deepEqual(fixture.options(), { maxWait: 5_000, timeout: 5_000 });
});

test("provisions through parameterized conflict-safe SQL", async () => {
  const fixture = scriptedDatabase([[], [], [{ id: "winning_internal_id" }]]);
  const untrustedText = {
    issuer: "https://offline.example/' OR 1=1 --",
    subject: "user'); DELETE FROM users; --",
  };

  assert.deepEqual(await resolveUser(untrustedText, fixture.database), {
    userId: "winning_internal_id",
  });

  const insert = fixture.queries[2];

  assert.match(insert.sql, /ON CONFLICT \(clerk_issuer, clerk_subject\)/);
  assert.match(insert.sql, /SET updated_at = users\.updated_at/);
  assert.match(insert.sql, /RETURNING id/);
  assert.match(String(insert.values[0]), /^[0-9a-f]{32}$/);
  assert.deepEqual(insert.values.slice(1), [
    untrustedText.issuer,
    untrustedText.subject,
  ]);

  for (const query of fixture.queries) {
    assert.ok(!query.sql.includes(untrustedText.issuer));
    assert.ok(!query.sql.includes(untrustedText.subject));
  }
});

test("rejects empty identity keys before accessing the database", async () => {
  for (const input of [
    { issuer: "", subject: identity.subject },
    { issuer: identity.issuer, subject: "   " },
  ]) {
    const fixture = scriptedDatabase([]);

    await assert.rejects(
      resolveUser(input, fixture.database),
      IdentityResolutionError,
    );
    assert.equal(fixture.queries.length, 0);
    assert.equal(fixture.options(), undefined);
  }
});

test("does not trim or rewrite valid identity keys", async () => {
  const fixture = scriptedDatabase([[], [{ id: "existing" }]]);
  const exact = {
    issuer: `${identity.issuer}/`,
    subject: " case-sensitive-subject ",
  };

  await resolveUser(exact, fixture.database);
  assert.deepEqual(fixture.queries[1].values, [exact.issuer, exact.subject]);
});

test("sanitizes database failures without retaining private causes", async () => {
  for (const results of [
    [new Error("private database password")],
    [[], new Error("private SELECT error")],
    [[], [], new Error("private INSERT error")],
  ]) {
    const fixture = scriptedDatabase(results);

    await assert.rejects(resolveUser(identity, fixture.database), (error) => {
      assert.ok(error instanceof IdentityResolutionError);
      assert.equal(error.message, "User account is temporarily unavailable.");
      assert.equal(error.cause, undefined);
      assert.ok(!String(error.stack).includes("private"));
      return true;
    });
  }
});

test("sanitizes acquisition, transaction and commit failures", async () => {
  const database: IdentityDatabase = {
    async $transaction() {
      throw new Error("private connection or transaction error");
    },
  };

  await assert.rejects(resolveUser(identity, database), {
    name: "IdentityResolutionError",
    message: "User account is temporarily unavailable.",
  });
});

test("rejects malformed lookup results and missing insert results", async () => {
  for (const results of [
    [[], undefined],
    [[], [{ id: "" }]],
    [[], [{ id: 123 }]],
    [[], [{ id: "a" }, { id: "b" }]],
    [[], [], []],
  ]) {
    const fixture = scriptedDatabase(results);

    await assert.rejects(
      resolveUser(identity, fixture.database),
      IdentityResolutionError,
    );
  }
});
