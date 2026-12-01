import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import {
  resolveUser,
  type IdentityDatabase,
} from "../src/auth/resolve-user.js";
import { PrismaClient, type Prisma } from "../src/generated/prisma/client.js";
import {
  fixtureClerkOptions,
  fixtureIssuer,
  fixtureToken,
} from "./helpers/clerk-fixture.js";
import { withHttpApp } from "./helpers/http.js";

function afterMissingLookup(
  client: PrismaClient,
  hook: () => Promise<void>,
): IdentityDatabase {
  return {
    $transaction(operation, options) {
      return client.$transaction(
        (transaction) =>
          operation({
            async $queryRaw<T>(query: Prisma.Sql): Promise<T> {
              const result = await transaction.$queryRaw<T>(query);

              if (
                /^\s*SELECT id\s+FROM users/.test(query.sql) &&
                Array.isArray(result) &&
                result.length === 0
              ) {
                await hook();
              }

              return result;
            },
          }),
        options,
      );
    },
  };
}

const connectionString = process.env.TS_API_AUTH_TEST_DATABASE_URL;

test(
  "identity resolution against isolated disposable PostgreSQL",
  {
    skip: !connectionString,
    timeout: 30_000,
  },
  async (t) => {
    const url = new URL(connectionString!);

    // Never fall back to DATABASE_URL or load application .env files.
    if (
      !["127.0.0.1", "localhost"].includes(url.hostname) ||
      !url.pathname.startsWith("/ts_api_auth_test_") ||
      !url.port ||
      url.port === "5432" ||
      url.search
    ) {
      throw new Error("Use an explicit disposable local test database URL");
    }

    const schema = `auth_test_${randomBytes(8).toString("hex")}`;
    const admin = new Pool({
      connectionString,
      connectionTimeoutMillis: 5_000,
    });
    const poolConfig = {
      connectionString,
      options: `-c search_path=${schema}`,
      connectionTimeoutMillis: 5_000,
    };
    const pool = new Pool(poolConfig);
    const client = new PrismaClient({
      adapter: new PrismaPg(poolConfig, { schema }),
      log: [],
    });
    let schemaCreated = false;

    try {
      // schema contains only a fixed prefix and random hexadecimal characters.
      await admin.query(`CREATE SCHEMA "${schema}"`);
      schemaCreated = true;

      const scope = await pool.query<{ schema: string }>(
        "SELECT current_schema() AS schema",
      );
      const prismaScope = await client.$queryRaw<{ schema: string }[]>`
        SELECT current_schema() AS schema
      `;

      assert.equal(scope.rows[0].schema, schema);
      assert.equal(prismaScope[0].schema, schema);

      // Use the actual users DDL rather than reimplement its constraints.
      const migration = await readFile(
        new URL(
          "../../api/migrations/00002_users_and_asset_ownership.sql",
          import.meta.url,
        ),
        "utf8",
      );
      const usersDdl = migration.match(/CREATE TABLE users \([\s\S]*?\n\);/);
      assert.ok(usersDdl);
      await pool.query(usersDdl[0]);

      const assetsMigration = await readFile(
        new URL(
          "../../api/migrations/00001_create_media_assets.sql",
          import.meta.url,
        ),
        "utf8",
      );
      const assetsDdl = assetsMigration.match(
        /CREATE TABLE media_assets \([\s\S]*?\n\);/,
      );
      assert.ok(assetsDdl);
      await pool.query(assetsDdl[0]);
      await pool.query(`
        ALTER TABLE media_assets
        ADD COLUMN user_id text REFERENCES users(id) ON DELETE RESTRICT
      `);

      await t.test(
        "preserves an existing user's ID, timestamps and owned asset",
        async () => {
          await pool.query(`
            INSERT INTO users (
              id,
              clerk_issuer,
              clerk_subject,
              created_at,
              updated_at
            )
            VALUES (
              'legacy_internal_id',
              'https://issuer.example',
              'existing_subject',
              '2020-01-01T00:00:00Z',
              '2021-01-01T00:00:00Z'
            )
          `);
          await pool.query(`
            INSERT INTO media_assets (
              id,
              storage_bucket,
              storage_key,
              declared_content_type,
              size_bytes,
              user_id
            )
            VALUES (
              'existing_asset',
              'offline-bucket',
              'original.mp4',
              'video/mp4',
              100,
              'legacy_internal_id'
            )
          `);

          const principal = await resolveUser(
            {
              issuer: "https://issuer.example",
              subject: "existing_subject",
            },
            client,
          );

          assert.deepEqual(principal, { userId: "legacy_internal_id" });

          const user = await pool.query<{
            created_at: Date;
            updated_at: Date;
          }>("SELECT created_at, updated_at FROM users WHERE id = $1", [
            principal.userId,
          ]);
          assert.equal(
            user.rows[0].created_at.toISOString(),
            "2020-01-01T00:00:00.000Z",
          );
          assert.equal(
            user.rows[0].updated_at.toISOString(),
            "2021-01-01T00:00:00.000Z",
          );

          const asset = await pool.query<{ user_id: string }>(
            "SELECT user_id FROM media_assets WHERE id = $1",
            ["existing_asset"],
          );
          assert.equal(asset.rows[0].user_id, principal.userId);
        },
      );

      await t.test(
        "six simultaneous misses create exactly one user",
        async () => {
          const concurrency = 6;
          const barrier = Promise.withResolvers<void>();
          let arrived = 0;
          const database = afterMissingLookup(client, async () => {
            arrived++;
            if (arrived === concurrency) {
              barrier.resolve();
            }
            await barrier.promise;
          });
          const identity = {
            issuer: "https://race.example",
            subject: "new_subject",
          };

          const results = await Promise.all(
            Array.from({ length: concurrency }, () =>
              resolveUser(identity, database),
            ),
          );

          assert.equal(arrived, concurrency);
          assert.equal(new Set(results.map((result) => result.userId)).size, 1);
          assert.match(results[0].userId, /^[0-9a-f]{32}$/);

          const rows = await pool.query<{ id: string }>(
            "SELECT id FROM users WHERE clerk_issuer = $1 AND clerk_subject = $2",
            [identity.issuer, identity.subject],
          );
          assert.equal(rows.rowCount, 1);
          assert.equal(rows.rows[0].id, results[0].userId);
        },
      );

      await t.test(
        "conflict path preserves a concurrently created ID and timestamps",
        async () => {
          const database = afterMissingLookup(client, async () => {
            await pool.query(`
              INSERT INTO users (
                id,
                clerk_issuer,
                clerk_subject,
                created_at,
                updated_at
              )
              VALUES (
                'concurrent_winner',
                'https://conflict.example',
                'subject',
                '2020-01-01T00:00:00Z',
                '2021-01-01T00:00:00Z'
              )
            `);
          });

          assert.deepEqual(
            await resolveUser(
              { issuer: "https://conflict.example", subject: "subject" },
              database,
            ),
            { userId: "concurrent_winner" },
          );

          const rows = await pool.query<{
            created_at: Date;
            updated_at: Date;
          }>("SELECT created_at, updated_at FROM users WHERE id = $1", [
            "concurrent_winner",
          ]);
          assert.equal(
            rows.rows[0].created_at.toISOString(),
            "2020-01-01T00:00:00.000Z",
          );
          assert.equal(
            rows.rows[0].updated_at.toISOString(),
            "2021-01-01T00:00:00.000Z",
          );
        },
      );

      await t.test(
        "issuer and subject each participate in identity",
        async () => {
          const principals = await Promise.all(
            [
              { issuer: "https://one.example", subject: "same_subject" },
              { issuer: "https://two.example", subject: "same_subject" },
              { issuer: "https://one.example", subject: "other_subject" },
            ].map((identity) => resolveUser(identity, client)),
          );

          assert.equal(
            new Set(principals.map((principal) => principal.userId)).size,
            3,
          );
        },
      );

      await t.test(
        "GET /me verifies fixture tokens and resolves persistent users",
        async () => {
          const { createApp } = await import("../src/app.js");
          await pool.query(
            `
              INSERT INTO users (
                id,
                clerk_issuer,
                clerk_subject
              )
              VALUES ($1, $2, $3)
            `,
            [
              "http_existing_internal_id",
              fixtureIssuer,
              "http_existing_subject",
            ],
          );
          const app = createApp({
            clerk: fixtureClerkOptions,
            resolveUser: (identity) => resolveUser(identity, client),
          });

          await withHttpApp(app, async (baseUrl) => {
            for (let attempt = 0; attempt < 2; attempt++) {
              const response = await fetch(`${baseUrl}/me`, {
                headers: {
                  Accept: "application/json",
                  Authorization: `Bearer ${fixtureToken({
                    sub: "http_existing_subject",
                  })}`,
                },
              });

              assert.equal(response.status, 200);
              assert.deepEqual(await response.json(), {
                userId: "http_existing_internal_id",
              });
            }

            const token = fixtureToken({ sub: "http_new_subject" });
            const results = await Promise.all(
              Array.from({ length: 6 }, async () => {
                const response = await fetch(`${baseUrl}/me`, {
                  headers: {
                    Accept: "application/json",
                    Authorization: `Bearer ${token}`,
                  },
                });
                assert.equal(response.status, 200);
                const body: unknown = await response.json();
                return body;
              }),
            );
            const rows = await pool.query<{ id: string }>(
              `
                SELECT id
                FROM users
                WHERE clerk_issuer = $1
                  AND clerk_subject = $2
              `,
              [fixtureIssuer, "http_new_subject"],
            );

            assert.equal(rows.rowCount, 1);
            assert.match(rows.rows[0].id, /^[0-9a-f]{32}$/);
            for (const result of results) {
              assert.deepEqual(result, { userId: rows.rows[0].id });
            }
          });
        },
      );
    } finally {
      await client.$disconnect();
      await pool.end();
      try {
        if (schemaCreated) {
          await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
        }
      } finally {
        await admin.end();
      }
    }
  },
);
