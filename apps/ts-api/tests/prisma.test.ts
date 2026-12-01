import assert from "node:assert/strict";
import { test } from "node:test";
import { getPrismaClient } from "../src/lib/prisma.js";

test("database configuration and lazy shared-client lifecycle", async (t) => {
  const originalUrl = process.env.DATABASE_URL;

  try {
    await t.test("requires a nonempty database URL", () => {
      for (const value of [undefined, "", "   "]) {
        if (value === undefined) {
          delete process.env.DATABASE_URL;
        } else {
          process.env.DATABASE_URL = value;
        }

        assert.throws(getPrismaClient, {
          message: "DATABASE_URL is required",
        });
      }
    });

    await t.test("rejects invalid URLs without exposing their contents", () => {
      for (const value of [
        "private-password-not-a-url",
        "https://user:private-password@example.invalid/database",
        "postgresql:///database",
      ]) {
        process.env.DATABASE_URL = value;

        assert.throws(getPrismaClient, {
          message: "DATABASE_URL must be a PostgreSQL connection URL",
        });
      }
    });

    await t.test(
      "shares one client and disconnects without opening a socket",
      async () => {
        // No queries or $connect: construction must work without PostgreSQL.
        process.env.DATABASE_URL =
          "postgresql://offline:offline@127.0.0.1:1/offline";

        const client = getPrismaClient();

        try {
          assert.strictEqual(getPrismaClient(), client);
          assert.equal(typeof client.user.findUnique, "function");
          assert.equal("users" in client, false);
          assert.equal(typeof client.media_assets.findUnique, "function");
        } finally {
          await client.$disconnect();
        }
      },
    );
  } finally {
    if (originalUrl === undefined) {
      delete process.env.DATABASE_URL;
    } else {
      process.env.DATABASE_URL = originalUrl;
    }
  }
});
