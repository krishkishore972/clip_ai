import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { test } from "node:test";
import { Pool, type PoolClient } from "pg";
import { z } from "zod";
import { testUploadClaims } from "./helpers/upload-claims.js";
import { testUploadWorkflow } from "./helpers/upload-workflow.js";
import { testDispatcher } from "./helpers/dispatcher.js";
import { testMediaClaims } from "./helpers/media-claims.js";
import { testMediaProcessing } from "./helpers/media-processing.js";
import { testTranscription } from "./helpers/transcription.js";
import { testCuration } from "./helpers/curation.js";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../src/generated/prisma/client.js";
import {
  UploadSessionStore,
  UploadSessionStoreUnavailable,
} from "../src/upload/session-store.js";

const run = promisify(execFile);
const connectionString = process.env.TS_API_MIGRATION_TEST_DATABASE_URL;
const packageDirectory = fileURLToPath(new URL("../", import.meta.url));
const databaseError = z.object({
  code: z.string(),
  constraint: z.string().optional(),
});

interface Rejection {
  name: string;
  sql: string;
  values?: unknown[];
  code?: string;
}

test(
  "fresh Prisma migration enforces ownership and media CHECK constraints",
  { skip: !connectionString, timeout: 60_000 },
  async (t) => {
    const url = new URL(connectionString!);
    if (
      !["postgres:", "postgresql:"].includes(url.protocol) ||
      !["127.0.0.1", "localhost"].includes(url.hostname) ||
      !/^\/ts_api_migration_test_[a-z0-9]+$/.test(url.pathname) ||
      !url.port ||
      url.port === "5432" ||
      url.search ||
      url.hash
    ) {
      throw new Error(
        "Use an explicit disposable local migration-test database",
      );
    }

    const pool = new Pool({
      connectionString,
      connectionTimeoutMillis: 5_000,
      statement_timeout: 5_000,
    });

    async function prisma(...args: string[]) {
      return run("pnpm", ["exec", "prisma", ...args], {
        cwd: packageDirectory,
        env: { ...process.env, DATABASE_URL: connectionString },
        timeout: 20_000,
      });
    }

    async function rollback(
      operation: (client: PoolClient) => Promise<void>,
    ): Promise<void> {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await operation(client);
      } finally {
        try {
          await client.query("ROLLBACK");
        } finally {
          client.release();
        }
      }
    }

    try {
      const target = await pool.query<{ database: string; tables: number }>(`
        SELECT
          current_database() AS database,
          (
            SELECT count(*)::integer
            FROM information_schema.tables
            WHERE table_schema = 'public'
          ) AS tables
      `);
      assert.equal(target.rows[0].database, url.pathname.slice(1));
      assert.equal(target.rows[0].tables, 0, "Test database must be empty");

      await t.test(
        "deploys once and records only Prisma migration history",
        async () => {
          await prisma("migrate", "deploy");
          await prisma("migrate", "deploy");

          const history = await pool.query<{ migration_name: string }>(`
            SELECT migration_name
            FROM "_prisma_migrations"
            WHERE finished_at IS NOT NULL
              AND rolled_back_at IS NULL
            ORDER BY migration_name
          `);
          assert.deepEqual(history.rows, [
            { migration_name: "20261201000000_init" },
            { migration_name: "20261201010000_upload_sessions" },
            { migration_name: "20261203000000_expand_curation_word_bounds" },
          ]);

          const legacy = await pool.query<{ name: string }>(`
            SELECT table_name AS name
            FROM information_schema.tables
            WHERE table_schema = 'public'
              AND table_name IN ('users', 'goose_db_version')
          `);
          assert.equal(legacy.rowCount, 0);

          const checks = await pool.query<{ count: number }>(`
            SELECT count(*)::integer AS count
            FROM pg_constraint AS constraint_record
            JOIN pg_namespace AS namespace
              ON namespace.oid = constraint_record.connamespace
            WHERE namespace.nspname = 'public'
              AND constraint_record.contype = 'c'
          `);
          assert.equal(checks.rows[0].count, 50);
        },
      );

      await t.test("deployed structural schema matches Prisma", async () => {
        // Prisma ignores unsupported CHECKs in diff; the separate count and
        // rejection tests below verify that they really exist and execute.
        await prisma(
          "migrate",
          "diff",
          "--from-config-datasource",
          "--to-schema",
          "prisma/schema.prisma",
          "--exit-code",
        );
      });

      await pool.query(`
        INSERT INTO "user" (id, name, email, "updatedAt")
        VALUES ('owner', 'Test owner', 'owner@example.test', CURRENT_TIMESTAMP)
      `);
      await t.test(
        "session store persists the authenticated owner without overwriting",
        async (storeTest) => {
          const prismaClient = new PrismaClient({
            adapter: new PrismaPg({
              connectionString,
              connectionTimeoutMillis: 5000,
            }),
            log: [],
          });
          try {
            await testDispatcher(storeTest, prismaClient);
            const store = new UploadSessionStore(prismaClient);
            const plan = {
              id: "b".repeat(32),
              storageBucket: "store-test-bucket",
              storageKey: "uploads/source.mp4",
              s3UploadId: "store-s3-upload",
              filename: "source.mp4",
              contentType: "video/mp4",
              sizeBytes: 20_000_000,
              partSizeBytes: 16_777_216,
              clipPreferences: {
                candidateCount: 2,
                minDurationMs: 5000,
                maxDurationMs: 20000,
              },
              expiresAt: new Date(Date.now() + 86_400_000),
            };
            const created = await store.create({ userId: "owner" }, plan);
            assert.equal(created.user_id, "owner");
            assert.equal(created.status, "uploading");
            assert.equal(created.size_bytes, 20_000_000n);
            assert.equal(created.claim_token, null);
            assert.equal(created.lease_until, null);
            assert.equal(created.completed_at, null);
            assert.deepEqual(
              await prismaClient.upload_sessions.findUnique({
                where: { id: plan.id },
              }),
              created,
            );

            assert.deepEqual(
              await store.findOwned({ userId: "owner" }, plan.id),
              created,
            );
            assert.equal(
              await store.findOwned({ userId: "owner" }, "e".repeat(32)),
              null,
            );

            // A different existing user cannot take over the same ID or object.
            await prismaClient.user.create({
              data: {
                id: "other-owner",
                name: "Other",
                email: "other@example.test",
              },
            });
            assert.equal(
              await store.findOwned({ userId: "other-owner" }, plan.id),
              null,
            );
            await assert.rejects(
              store.create({ userId: "other-owner" }, plan),
              UploadSessionStoreUnavailable,
            );
            await assert.rejects(
              store.create(
                { userId: "other-owner" },
                { ...plan, id: "c".repeat(32) },
              ),
              UploadSessionStoreUnavailable,
            );
            await assert.rejects(
              store.create(
                { userId: "missing-owner" },
                {
                  ...plan,
                  id: "d".repeat(32),
                  storageKey: "missing/source.mp4",
                },
              ),
              UploadSessionStoreUnavailable,
            );
            assert.deepEqual(
              await prismaClient.upload_sessions.findUnique({
                where: { id: plan.id },
              }),
              created,
            );
            const expired = await prismaClient.upload_sessions.update({
              where: { id: plan.id },
              data: {
                created_at: new Date("2020-01-01T00:00:00Z"),
                expires_at: new Date("2020-01-02T00:00:00Z"),
              },
            });
            assert.deepEqual(
              await store.findOwned({ userId: "owner" }, plan.id),
              expired,
            );
            const completed = await prismaClient.upload_sessions.update({
              where: { id: plan.id },
              data: { status: "completed", completed_at: new Date() },
            });
            assert.deepEqual(
              await store.findOwned({ userId: "owner" }, plan.id),
              completed,
            );
            // Keep the shared CHECK-constraint fixture in its original state.
            await prismaClient.upload_sessions.update({
              where: { id: plan.id },
              data: {
                status: "uploading",
                completed_at: null,
                created_at: created.created_at,
                expires_at: created.expires_at,
              },
            });
            await testUploadClaims(storeTest, prismaClient);
            await testUploadWorkflow(storeTest, prismaClient);
            await testMediaClaims(storeTest, prismaClient);
            await testMediaProcessing(storeTest, prismaClient);
            await testTranscription(storeTest, prismaClient);
            await testCuration(storeTest, prismaClient);
          } finally {
            await prismaClient.$disconnect();
          }
        },
      );
      await pool.query(`
        INSERT INTO upload_sessions (
          id,
          user_id,
          storage_bucket,
          storage_key,
          s3_upload_id,
          original_filename,
          declared_content_type,
          size_bytes,
          part_size_bytes,
          candidate_count,
          min_duration_ms,
          max_duration_ms,
          expires_at
        )
        VALUES (
          'upload', 'owner', 'test-bucket', 'upload/source.mp4', 's3-upload',
          'source.mp4', 'video/mp4', 100, 16777216, 2, 5000, 20000,
          now() + interval '1 day'
        )
      `);

      const invalidUploads: Rejection[] = [
        {
          name: "missing upload owner",
          sql: "UPDATE upload_sessions SET user_id = NULL",
          code: "23502",
        },
        {
          name: "unknown upload owner",
          sql: "UPDATE upload_sessions SET user_id = 'missing'",
          code: "23503",
        },
        {
          name: "blank storage key",
          sql: "UPDATE upload_sessions SET storage_key = ' '",
        },
        {
          name: "blank S3 upload id",
          sql: "UPDATE upload_sessions SET s3_upload_id = ''",
        },
        {
          name: "unsafe filename",
          sql: "UPDATE upload_sessions SET original_filename = '../source.mp4'",
        },
        {
          name: "mismatched content type",
          sql: "UPDATE upload_sessions SET declared_content_type = 'video/webm'",
        },
        {
          name: "empty file",
          sql: "UPDATE upload_sessions SET size_bytes = 0",
        },
        {
          name: "oversized file",
          sql: "UPDATE upload_sessions SET size_bytes = 2000000001",
        },
        {
          name: "small part size",
          sql: "UPDATE upload_sessions SET part_size_bytes = 5242879",
        },
        {
          name: "client-incompatible part size",
          sql: "UPDATE upload_sessions SET part_size_bytes = 16777217",
        },
        {
          name: "zero candidates",
          sql: "UPDATE upload_sessions SET candidate_count = 0",
        },
        {
          name: "too many candidates",
          sql: "UPDATE upload_sessions SET candidate_count = 6",
        },
        {
          name: "zero minimum duration",
          sql: "UPDATE upload_sessions SET min_duration_ms = 0",
        },
        {
          name: "reversed duration range",
          sql: "UPDATE upload_sessions SET min_duration_ms = 20001",
        },
        {
          name: "excessive duration",
          sql: "UPDATE upload_sessions SET max_duration_ms = 60001",
        },
        {
          name: "unknown state",
          sql: "UPDATE upload_sessions SET status = 'ready'",
        },
        {
          name: "expiry before creation",
          sql: "UPDATE upload_sessions SET expires_at = created_at",
        },
        {
          name: "completion without claim",
          sql: "UPDATE upload_sessions SET status = 'completing'",
        },
        {
          name: "abort without claim",
          sql: "UPDATE upload_sessions SET status = 'aborting'",
        },
        {
          name: "partial claim",
          sql: "UPDATE upload_sessions SET status = 'completing', claim_token = 'claim'",
        },
        {
          name: "blank claim",
          sql: "UPDATE upload_sessions SET status = 'completing', claim_token = '', lease_until = now() + interval '1 minute'",
        },
        {
          name: "claim on idle session",
          sql: "UPDATE upload_sessions SET claim_token = 'claim', lease_until = now() + interval '1 minute'",
        },
        {
          name: "completion without timestamp",
          sql: "UPDATE upload_sessions SET status = 'completed'",
        },
        {
          name: "timestamp on unfinished session",
          sql: "UPDATE upload_sessions SET completed_at = now()",
        },
        {
          name: "deleting upload owner",
          sql: "DELETE FROM \"user\" WHERE id = 'owner'",
          code: "23503",
        },
      ];
      for (const rejection of invalidUploads) {
        await t.test(`upload rejects ${rejection.name}`, async () => {
          await rollback(async (client) => {
            await assert.rejects(
              client.query(rejection.sql),
              (error: unknown) =>
                databaseError.parse(error).code === (rejection.code ?? "23514"),
            );
          });
        });
      }

      await t.test(
        "upload claim replacement fences stale database writes",
        async () => {
          await rollback(async (client) => {
            await client.query(`
            UPDATE upload_sessions
            SET status = 'completing',
                claim_token = 'old-claim',
                lease_until = now() + interval '1 minute'
            WHERE id = 'upload'
          `);
            // Simulate the post-expiry replacement performed by the future service.
            await client.query(`
            UPDATE upload_sessions
            SET claim_token = 'new-claim',
                lease_until = now() + interval '2 minutes'
            WHERE id = 'upload'
              AND claim_token = 'old-claim'
          `);
            const stale = await client.query(`
            UPDATE upload_sessions
            SET status = 'completed',
                claim_token = NULL,
                lease_until = NULL,
                completed_at = now()
            WHERE id = 'upload'
              AND claim_token = 'old-claim'
          `);
            assert.equal(stale.rowCount, 0);
            const current = await client.query(`
            UPDATE upload_sessions
            SET status = 'completed',
                claim_token = NULL,
                lease_until = NULL,
                completed_at = now()
            WHERE id = 'upload'
              AND claim_token = 'new-claim'
          `);
            assert.equal(current.rowCount, 1);
          });
        },
      );

      await t.test(
        "upload abort claim and terminal state are valid",
        async () => {
          await rollback(async (client) => {
            await client.query(`
            UPDATE upload_sessions
            SET status = 'aborting',
                claim_token = 'abort-claim',
                lease_until = now() + interval '1 minute'
            WHERE id = 'upload'
          `);
            await client.query(`
            UPDATE upload_sessions
            SET status = 'aborted',
                claim_token = NULL,
                lease_until = NULL
            WHERE id = 'upload'
              AND claim_token = 'abort-claim'
          `);
          });
        },
      );
      await pool.query(`
        INSERT INTO media_assets (
          id,
          storage_bucket,
          storage_key,
          declared_content_type,
          size_bytes,
          user_id
        )
        SELECT
          id,
          'test-bucket',
          id || '.mp4',
          'video/mp4',
          100,
          'owner'
        FROM unnest(
          ARRAY['asset', 'prepared', 'transcribed', 'curated']
        ) AS assets(id)
      `);
      await pool.query(`
        INSERT INTO outbox_events (
          id,
          asset_id,
          task_type,
          queue_name,
          payload,
          dedupe_key
        )
        VALUES ('event', 'asset', 'media:validate', 'validation', '{}', 'event')
      `);
      await pool.query(`
        INSERT INTO media_preparations (asset_id)
        VALUES ('prepared')
      `);
      await pool.query(`
        INSERT INTO media_transcript_files (
          asset_id,
          requested_language,
          storage_bucket,
          audio_key,
          audio_sha256,
          audio_size_bytes,
          audio_start_ms,
          source_duration_ms
        )
        VALUES (
          'transcribed', 'multi', 'test-bucket', 'audio.wav', repeat('a', 64),
          100, 0, 100000
        )
      `);
      await pool.query(`
        INSERT INTO media_curation_jobs (
          asset_id, candidate_count, min_duration_ms, max_duration_ms
        )
        VALUES ('curated', 5, 1000, 60000)
      `);
      await pool.query(`
        INSERT INTO media_curation_candidates (
          id,
          asset_id,
          candidate_index,
          start_word_index,
          end_word_index_exclusive,
          start_ms,
          end_ms,
          title,
          hook,
          reason
        )
        VALUES ('candidate', 'curated', 0, 0, 10, 0, 10000, 'Title', 'Hook', 'Reason')
      `);

      const bindCurationSnapshot = `
        UPDATE media_curation_jobs
        SET transcript_bucket = 'test-bucket',
            transcript_key = 'transcript.json',
            transcript_sha256 = repeat('a', 64),
            transcript_size_bytes = 100,
            transcript_word_count = $1,
            source_duration_ms = 100000
        WHERE asset_id = 'curated'
      `;
      for (const wordCount of [0, 12001, 200000]) {
        await t.test(
          `curation snapshot accepts ${wordCount} full-transcript words`,
          async () => {
            await rollback(async (client) => {
              const result = await client.query(bindCurationSnapshot, [
                wordCount,
              ]);
              assert.equal(result.rowCount, 1);
            });
          },
        );
      }
      for (const wordCount of [-1, 200001]) {
        await t.test(
          `curation snapshot rejects ${wordCount} words`,
          async () => {
            await rollback(async (client) => {
              await assert.rejects(
                client.query(bindCurationSnapshot, [wordCount]),
                (error: unknown) => {
                  const parsed = databaseError.parse(error);
                  assert.equal(parsed.code, "23514");
                  assert.equal(
                    parsed.constraint,
                    "media_curation_jobs_snapshot",
                  );
                  return true;
                },
              );
            });
          },
        );
      }
      for (const [start, end] of [
        [12000, 12001],
        [199999, 200000],
      ]) {
        await t.test(
          `candidate accepts global word range [${start}, ${end})`,
          async () => {
            await rollback(async (client) => {
              const result = await client.query(
                `
              UPDATE media_curation_candidates
              SET start_word_index = $1,
                  end_word_index_exclusive = $2
              WHERE id = 'candidate'
            `,
                [start, end],
              );
              assert.equal(result.rowCount, 1);
            });
          },
        );
      }

      const invalid: Rejection[] = [
        {
          name: "asset requires owner",
          sql: "UPDATE media_assets SET user_id = NULL",
          code: "23502",
        },
        {
          name: "owner must exist",
          sql: "UPDATE media_assets SET user_id = 'unknown'",
          code: "23503",
        },
        {
          name: "owned user cannot be deleted",
          sql: "DELETE FROM \"user\" WHERE id = 'owner'",
          code: "23503",
        },
        {
          name: "owner cannot be blank",
          sql: "UPDATE media_assets SET user_id = ''",
        },
        {
          name: "asset ID cannot be blank",
          sql: "UPDATE media_assets SET id = '' WHERE id = 'asset'",
        },
        {
          name: "bucket cannot be blank",
          sql: "UPDATE media_assets SET storage_bucket = ''",
        },
        {
          name: "object key cannot be blank",
          sql: "UPDATE media_assets SET storage_key = '' WHERE id = 'asset'",
        },
        {
          name: "size must be positive",
          sql: "UPDATE media_assets SET size_bytes = 0",
        },
        {
          name: "duration must be positive",
          sql: "UPDATE media_assets SET duration_ms = -1",
        },
        {
          name: "dimensions must be positive",
          sql: "UPDATE media_assets SET width = 0, height = -1",
        },
        {
          name: "asset status is closed",
          sql: "UPDATE media_assets SET status = 'unknown'",
        },
        {
          name: "FPS fields must be paired",
          sql: "UPDATE media_assets SET fps_num = 30",
        },
        {
          name: "FPS must be positive",
          sql: "UPDATE media_assets SET fps_num = 30, fps_den = 0",
        },
        {
          name: "ready requires metadata",
          sql: "UPDATE media_assets SET status = 'ready'",
        },
        {
          name: "validation attempts bounded",
          sql: "UPDATE media_assets SET validation_attempts = 5",
        },
        {
          name: "validation claim requires lease",
          sql: "UPDATE media_assets SET status = 'validating', validation_claim_token = 'claim'",
        },
        {
          name: "validation claim requires validating state",
          sql: "UPDATE media_assets SET validation_claim_token = 'claim', validation_lease_until = now()",
        },
        {
          name: "probe JSON must be object",
          sql: "UPDATE media_assets SET probed_metadata = '[]'",
        },
        {
          name: "outbox payload must be object",
          sql: "UPDATE outbox_events SET payload = '[]'",
        },
        {
          name: "dispatch attempts nonnegative",
          sql: "UPDATE outbox_events SET dispatch_attempts = -1",
        },
        {
          name: "task type cannot be blank",
          sql: "UPDATE outbox_events SET task_type = ''",
        },
        {
          name: "queue cannot be blank",
          sql: "UPDATE outbox_events SET queue_name = ''",
        },
        {
          name: "dedupe key cannot be blank",
          sql: "UPDATE outbox_events SET dedupe_key = ''",
        },
        {
          name: "preparation version supported",
          sql: "UPDATE media_preparations SET pipeline_version = 2",
        },
        {
          name: "preparation status closed",
          sql: "UPDATE media_preparations SET status = 'unknown'",
        },
        {
          name: "preparation attempts bounded",
          sql: "UPDATE media_preparations SET attempts = 3",
        },
        {
          name: "preparation error code sanitized",
          sql: "UPDATE media_preparations SET failure_code = 'private raw error'",
        },
        {
          name: "preparing requires claim",
          sql: "UPDATE media_preparations SET status = 'preparing'",
        },
        {
          name: "preparation claim cannot appear in pending",
          sql: `
            UPDATE media_preparations
            SET claim_token = 'claim',
                lease_until = now(),
                output_id = repeat('b', 32),
                attempts = 1
          `,
        },
        {
          name: "preparation ready requires artifacts",
          sql: "UPDATE media_preparations SET status = 'ready', attempts = 1",
        },
        {
          name: "preparation failure requires code",
          sql: "UPDATE media_preparations SET status = 'failed'",
        },
        {
          name: "transcription status closed",
          sql: "UPDATE media_transcript_files SET status = 'unknown'",
        },
        {
          name: "transcription attempts bounded",
          sql: "UPDATE media_transcript_files SET attempts = -1",
        },
        {
          name: "transcription language supported",
          sql: "UPDATE media_transcript_files SET requested_language = 'unknown'",
        },
        {
          name: "audio digest is SHA-256",
          sql: "UPDATE media_transcript_files SET audio_sha256 = 'bad'",
        },
        {
          name: "audio size positive",
          sql: "UPDATE media_transcript_files SET audio_size_bytes = 0",
        },
        {
          name: "audio offset bounded",
          sql: "UPDATE media_transcript_files SET audio_start_ms = 86400001",
        },
        {
          name: "source duration bounded",
          sql: "UPDATE media_transcript_files SET source_duration_ms = 7200001",
        },
        {
          name: "transcript recovery nonnegative",
          sql: "UPDATE media_transcript_files SET recovery_generation = -1",
        },
        {
          name: "transcribing requires claim",
          sql: "UPDATE media_transcript_files SET status = 'transcribing'",
        },
        {
          name: "transcript ready requires result",
          sql: "UPDATE media_transcript_files SET status = 'ready', attempts = 1",
        },
        {
          name: "unpublished result forbidden",
          sql: "UPDATE media_transcript_files SET transcript_key = 'premature.json'",
        },
        {
          name: "transcript failure requires code",
          sql: "UPDATE media_transcript_files SET status = 'failed'",
        },
        {
          name: "candidate count lower bound",
          sql: "UPDATE media_curation_jobs SET candidate_count = 0",
        },
        {
          name: "candidate count upper bound",
          sql: "UPDATE media_curation_jobs SET candidate_count = 6",
        },
        {
          name: "minimum clip duration positive",
          sql: "UPDATE media_curation_jobs SET min_duration_ms = 0",
        },
        {
          name: "maximum clip duration ordered",
          sql: "UPDATE media_curation_jobs SET max_duration_ms = 999",
        },
        {
          name: "maximum clip duration bounded",
          sql: "UPDATE media_curation_jobs SET max_duration_ms = 60001",
        },
        {
          name: "curation status closed",
          sql: "UPDATE media_curation_jobs SET status = 'unknown'",
        },
        {
          name: "curation attempts nonnegative",
          sql: "UPDATE media_curation_jobs SET attempts = -1",
        },
        {
          name: "curation recovery nonnegative",
          sql: "UPDATE media_curation_jobs SET recovery_generation = -1",
        },
        {
          name: "curation model required",
          sql: "UPDATE media_curation_jobs SET model = ''",
        },
        {
          name: "prompt version format",
          sql: "UPDATE media_curation_jobs SET prompt_version = 'unknown'",
        },
        {
          name: "snapshot cannot be partial",
          sql: "UPDATE media_curation_jobs SET transcript_bucket = 'test-bucket'",
        },
        {
          name: "running curation requires claim",
          sql: "UPDATE media_curation_jobs SET status = 'running'",
        },
        {
          name: "terminal curation requires completion",
          sql: "UPDATE media_curation_jobs SET status = 'failed', failure_code = 'FAILED'",
        },
        {
          name: "pending curation has no completion",
          sql: "UPDATE media_curation_jobs SET completed_at = now()",
        },
        {
          name: "curation failure requires code",
          sql: "UPDATE media_curation_jobs SET status = 'failed', completed_at = now()",
        },
        {
          name: "candidate ID format",
          sql: "UPDATE media_curation_candidates SET id = 'bad id'",
        },
        {
          name: "candidate order bound",
          sql: "UPDATE media_curation_candidates SET candidate_index = 5",
        },
        {
          name: "word start nonnegative",
          sql: "UPDATE media_curation_candidates SET start_word_index = -1",
        },
        {
          name: "word range half-open",
          sql: "UPDATE media_curation_candidates SET end_word_index_exclusive = 0",
        },
        {
          name: "word range bounded",
          sql: "UPDATE media_curation_candidates SET end_word_index_exclusive = 200001",
        },
        {
          name: "candidate start nonnegative",
          sql: "UPDATE media_curation_candidates SET start_ms = -1",
        },
        {
          name: "candidate time range positive",
          sql: "UPDATE media_curation_candidates SET end_ms = 0",
        },
        {
          name: "candidate duration bounded",
          sql: "UPDATE media_curation_candidates SET end_ms = 60001",
        },
        {
          name: "candidate title required",
          sql: "UPDATE media_curation_candidates SET title = ' '",
        },
        {
          name: "candidate metadata bounded",
          sql: "UPDATE media_curation_candidates SET reason = repeat('a', 1001)",
        },
      ];

      for (const entry of invalid) {
        await t.test(entry.name, async () => {
          await rollback(async (client) => {
            await assert.rejects(
              client.query(entry.sql, entry.values),
              (error: unknown) => {
                const parsed = databaseError.safeParse(error);
                assert.ok(
                  parsed.success,
                  "Expected a PostgreSQL constraint error",
                );
                assert.equal(parsed.data.code, entry.code ?? "23514");
                return true;
              },
            );
          });
        });
      }

      await t.test(
        "valid validation and preparation lifecycles succeed",
        async () => {
          await rollback(async (client) => {
            await client.query(`
              UPDATE media_assets
              SET status = 'validating',
                  validation_attempts = 1,
                  validation_claim_token = 'validation-claim',
                  validation_lease_until = now() + interval '1 minute'
              WHERE id = 'prepared'
            `);
            await client.query(`
              UPDATE media_assets
              SET status = 'ready',
                  validation_claim_token = NULL,
                  validation_lease_until = NULL,
                  duration_ms = 100000,
                  width = 1920,
                  height = 1080,
                  fps_num = 30000,
                  fps_den = 1001,
                  video_codec = 'h264',
                  validated_at = now()
              WHERE id = 'prepared'
            `);
            await client.query(`
              UPDATE media_preparations
              SET status = 'preparing',
                  attempts = 1,
                  claim_token = 'preparation-claim',
                  output_id = repeat('b', 32),
                  lease_until = now() + interval '1 minute'
            `);
            await client.query(`
              UPDATE media_preparations
              SET status = 'ready',
                  claim_token = NULL,
                  output_id = NULL,
                  lease_until = NULL,
                  prepared_at = now(),
                  storage_bucket = 'test-bucket',
                  audio_key = 'audio.wav',
                  audio_sha256 = repeat('a', 64),
                  source_sha256 = repeat('b', 64),
                  audio_size_bytes = 100,
                  audio_start_ms = -200
            `);
          });
        },
      );

      await t.test(
        "valid transcription and curation publication succeed",
        async () => {
          await rollback(async (client) => {
            await client.query(`
              UPDATE media_transcript_files
              SET status = 'transcribing',
                  attempts = 1,
                  claim_token = 'transcript-claim',
                  output_id = 'transcript-output',
                  lease_until = now() + interval '1 minute'
            `);
            await client.query(`
              UPDATE media_transcript_files
              SET status = 'ready',
                  claim_token = NULL,
                  output_id = NULL,
                  lease_until = NULL,
                  completed_at = now(),
                  transcript_key = 'transcript.json',
                  transcript_sha256 = repeat('c', 64),
                  transcript_size_bytes = 100,
                  word_count = 100,
                  duration_ms = 100000,
                  model = 'nova-3'
            `);
            await client.query(`
              UPDATE media_curation_jobs
              SET transcript_bucket = 'test-bucket',
                  transcript_key = 'transcript.json',
                  transcript_sha256 = repeat('c', 64),
                  transcript_size_bytes = 100,
                  transcript_word_count = 100,
                  source_duration_ms = 100000
            `);
            await client.query(`
              UPDATE media_curation_jobs
              SET status = 'running',
                  attempts = 1,
                  claim_token = 'curation-claim',
                  lease_until = now() + interval '1 minute',
                  started_at = now()
            `);
            await client.query(`
              UPDATE media_curation_jobs
              SET status = 'ready',
                  claim_token = NULL,
                  lease_until = NULL,
                  completed_at = now()
            `);
          });
        },
      );

      await t.test(
        "overlapping candidates are allowed but exact duplicates are not",
        async () => {
          await rollback(async (client) => {
            await client.query(`
              INSERT INTO media_curation_candidates (
                id,
                asset_id,
                candidate_index,
                start_word_index,
                end_word_index_exclusive,
                start_ms,
                end_ms,
                title,
                hook,
                reason
              )
              VALUES (
                'overlap', 'curated', 1, 5, 15, 5000, 15000, 'Title', 'Hook', 'Reason'
              )
            `);
          });
          await rollback(async (client) => {
            await assert.rejects(
              client.query(`
                INSERT INTO media_curation_candidates (
                  id,
                  asset_id,
                  candidate_index,
                  start_word_index,
                  end_word_index_exclusive,
                  start_ms,
                  end_ms,
                  title,
                  hook,
                  reason
                )
                VALUES (
                  'duplicate', 'curated', 1, 0, 10, 0, 10000, 'Title', 'Hook', 'Reason'
                )
              `),
              (error: unknown) => databaseError.parse(error).code === "23505",
            );
          });
        },
      );
    } finally {
      await pool.end();
    }
  },
);
