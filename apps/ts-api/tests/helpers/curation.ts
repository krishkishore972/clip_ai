import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { TestContext } from "node:test";
import type { PrismaClient } from "../../src/generated/prisma/client.js";
import { TranscriptStore } from "../../src/transcription/store.js";
import { CurationStore } from "../../src/curation/store.js";
import { OutboxDispatcher } from "../../src/job/dispatcher.js";

export async function testCuration(t: TestContext, db: PrismaClient) {
  async function fixture(
    run: (id: string, store: CurationStore) => Promise<void>,
    wordCount = 3,
    conflict?: "hash" | "key",
  ) {
    const id = randomBytes(16).toString("hex");
    await db.media_assets.create({
      data: {
        id,
        user_id: "owner",
        status: "ready",
        storage_bucket: "curation-test",
        storage_key: `uploads/${id}/source.mp4`,
        declared_content_type: "video/mp4",
        size_bytes: 100n,
        duration_ms: 2000n,
        width: 320,
        height: 240,
        fps_num: 30,
        fps_den: 1,
        video_codec: "h264",
        audio_codec: "aac",
        validated_at: new Date(),
      },
    });
    await db.media_curation_jobs.create({
      data: {
        asset_id: id,
        candidate_count: 2,
        min_duration_ms: 100n,
        max_duration_ms: 1000n,
        prompt_version: "v2",
      },
    });
    await db.media_transcript_files.create({
      data: {
        asset_id: id,
        requested_language: "multi",
        storage_bucket: "curation-test",
        audio_key: `uploads/${id}/audio.wav`,
        audio_sha256: "a".repeat(64),
        audio_size_bytes: 64000n,
        audio_start_ms: 0n,
        source_duration_ms: 2000n,
      },
    });
    try {
      const transcripts = new TranscriptStore(db);
      const claim = (await transcripts.claim(id))!;
      const artifact = {
        key: `uploads/${id}/derived/v1/${claim.outputId}/transcript.json`,
        sha256: "b".repeat(64),
        sizeBytes: 200,
        wordCount,
        durationMs: 2000,
      };
      if (conflict) {
        await db.media_curation_jobs.update({
          where: { asset_id: id },
          data: {
            transcript_bucket: claim.bucket,
            transcript_key:
              conflict === "key" ? "different/transcript.json" : artifact.key,
            transcript_sha256:
              conflict === "hash" ? "c".repeat(64) : artifact.sha256,
            transcript_size_bytes: BigInt(artifact.sizeBytes),
            transcript_word_count: wordCount,
            source_duration_ms: BigInt(claim.sourceDurationMs),
          },
        });
        await assert.rejects(
          transcripts.finish(claim, { kind: "ready", artifact }),
        );
      } else {
        await transcripts.finish(claim, { kind: "ready", artifact });
      }
      await run(id, new CurationStore(db));
    } finally {
      await db.media_curation_candidates.deleteMany({
        where: { asset_id: id },
      });
      await db.outbox_events.deleteMany({ where: { asset_id: id } });
      await db.media_curation_jobs.deleteMany({ where: { asset_id: id } });
      await db.media_transcript_files.deleteMany({ where: { asset_id: id } });
      await db.media_assets.deleteMany({ where: { id } });
    }
  }
  const candidate = {
    startWordIndex: 0,
    endWordIndexExclusive: 2,
    startMs: 0,
    endMs: 500,
    title: "Title",
    hook: "Hook",
    reason: "Reason",
  };

  for (const conflict of ["hash", "key"] as const) {
    await t.test(
      `transcription-to-curation ${conflict} binding conflict rolls back transcript publication`,
      async () => {
        await fixture(
          async (id) => {
            const transcript =
              await db.media_transcript_files.findUniqueOrThrow({
                where: { asset_id: id },
              });
            assert.equal(transcript.status, "transcribing");
            assert.equal(transcript.transcript_key, null);
            assert.equal(transcript.completed_at, null);
            assert.equal(
              await db.outbox_events.count({
                where: { asset_id: id, task_type: "media:curate" },
              }),
              0,
            );
          },
          3,
          conflict,
        );
      },
    );
  }

  await t.test(
    "transcription publication atomically snapshots curation and emits its own outbox route",
    async () => {
      await fixture(async (id) => {
        const row = await db.media_curation_jobs.findUniqueOrThrow({
          where: { asset_id: id },
        });
        assert.equal(row.status, "pending");
        assert.equal(row.transcript_sha256, "b".repeat(64));
        assert.equal(row.transcript_word_count, 3);
        assert.equal(row.candidate_count, 2);
        const calls: unknown[] = [];
        const dispatcher = new OutboxDispatcher(
          db,
          {
            publish: async (_id, payload) => {
              calls.push(payload);
            },
          },
          { taskType: "media:curate", queueName: "curation" },
        );
        assert.equal(await dispatcher.dispatchOne(), "dispatched");
        assert.deepEqual(calls, [{ assetId: id }]);
        assert.equal(
          await db.outbox_events.count({
            where: { asset_id: id, task_type: "media:curate" },
          }),
          1,
        );
      });
    },
  );

  await t.test(
    "curation concurrent claims have one winner; fenced publication is stable on replay",
    async () => {
      await fixture(async (id, store) => {
        const claims = await Promise.all([store.claim(id), store.claim(id)]);
        assert.equal(claims.filter(Boolean).length, 1);
        const claim = claims.find(Boolean)!;
        assert.equal(claim.attempt, 1);
        await assert.rejects(
          store.finish(
            { ...claim, token: "f".repeat(32) },
            { kind: "ready", candidates: [candidate] },
          ),
        );
        await store.finish(claim, { kind: "ready", candidates: [candidate] });
        const rows = await db.media_curation_candidates.findMany({
          where: { asset_id: id },
        });
        assert.equal(rows.length, 1);
        assert.equal(rows[0]?.start_ms, 0n);
        assert.equal(rows[0]?.end_ms, 500n);
        assert.equal(await store.claim(id), null);
        await assert.rejects(
          store.finish(claim, { kind: "ready", candidates: [candidate] }),
        );
        assert.deepEqual(
          await db.media_curation_candidates.findMany({
            where: { asset_id: id },
          }),
          rows,
        );
      });
    },
  );

  await t.test(
    "candidate insert failure rolls back ready and every candidate",
    async () => {
      await fixture(async (id, store) => {
        const claim = (await store.claim(id))!;
        await assert.rejects(
          store.finish(claim, {
            kind: "ready",
            candidates: [
              candidate,
              {
                ...candidate,
                startWordIndex: 1,
                endWordIndexExclusive: 3,
                title: "",
              },
            ],
          }),
        );
        const row = await db.media_curation_jobs.findUniqueOrThrow({
          where: { asset_id: id },
        });
        assert.equal(row.status, "running");
        assert.equal(row.claim_token, claim.token);
        assert.equal(
          await db.media_curation_candidates.count({ where: { asset_id: id } }),
          0,
        );
      });
    },
  );

  await t.test(
    "curation retries are delayed, deduplicated and bounded to two",
    async () => {
      await fixture(async (id, store) => {
        const first = (await store.claim(id))!;
        await store.finish(first, {
          kind: "failed",
          code: "CURATION_SERVICE_UNAVAILABLE",
          retryable: true,
        });
        assert.equal(await store.claim(id), null);
        assert.equal(
          await db.outbox_events.count({
            where: {
              asset_id: id,
              task_type: "media:curate",
              dedupe_key: { contains: ":retry:" },
            },
          }),
          1,
        );
        await db.$executeRaw`
        UPDATE media_curation_jobs
        SET next_attempt_at = clock_timestamp() - INTERVAL '1 second'
        WHERE asset_id = ${id}
      `;
        const second = (await store.claim(id))!;
        assert.equal(second.attempt, 2);
        await assert.rejects(
          store.finish(first, { kind: "ready", candidates: [] }),
        );
        await store.finish(second, {
          kind: "failed",
          code: "CURATION_SERVICE_UNAVAILABLE",
          retryable: true,
        });
        const row = await db.media_curation_jobs.findUniqueOrThrow({
          where: { asset_id: id },
        });
        assert.equal(row.status, "failed");
        assert.ok(row.completed_at);
        assert.equal(await store.claim(id), null);
        assert.equal(
          (
            await db.media_transcript_files.findUniqueOrThrow({
              where: { asset_id: id },
            })
          ).status,
          "ready",
        );
      });
    },
  );

  await t.test(
    "curation lease recovery fences old workers and exhausts final crashes",
    async () => {
      await fixture(async (id, store) => {
        const first = (await store.claim(id))!;
        const expire = () => db.$executeRaw`
        UPDATE media_curation_jobs
        SET lease_until = clock_timestamp() - INTERVAL '1 second'
        WHERE asset_id = ${id}
      `;
        await expire();
        const second = (await store.claim(id))!;
        assert.notEqual(first.token, second.token);
        await assert.rejects(
          store.finish(first, { kind: "ready", candidates: [] }),
        );
        await expire();
        assert.equal(await store.claim(id), null);
        assert.equal(
          (
            await db.media_curation_jobs.findUniqueOrThrow({
              where: { asset_id: id },
            })
          ).failure_code,
          "CURATION_ATTEMPTS_EXHAUSTED",
        );
      });
    },
  );

  await t.test(
    "long transcripts snapshot and claim global word counts beyond the old limit",
    async () => {
      await fixture(async (id, store) => {
        const row = await db.media_curation_jobs.findUniqueOrThrow({
          where: { asset_id: id },
        });
        assert.equal(row.status, "pending");
        assert.equal(row.failure_code, null);
        assert.equal(row.transcript_sha256, "b".repeat(64));
        assert.equal(row.transcript_word_count, 12001);
        assert.equal(
          (
            await db.media_transcript_files.findUniqueOrThrow({
              where: { asset_id: id },
            })
          ).status,
          "ready",
        );
        assert.equal((await store.claim(id))?.wordCount, 12001);
      }, 12001);
    },
  );

  await t.test(
    "zero-word transcript can finish with zero proposals",
    async () => {
      await fixture(async (id, store) => {
        const claim = (await store.claim(id))!;
        assert.equal(claim.wordCount, 0);
        await store.finish(claim, { kind: "ready", candidates: [] });
        assert.equal(
          (
            await db.media_curation_jobs.findUniqueOrThrow({
              where: { asset_id: id },
            })
          ).status,
          "ready",
        );
        assert.equal(
          await db.media_curation_candidates.count({ where: { asset_id: id } }),
          0,
        );
      }, 0);
    },
  );

  await t.test(
    "chunk-global candidates above 12000 persist under the longer claim lease",
    async () => {
      await fixture(async (id, store) => {
        const claim = (await store.claim(id))!;
        const row = await db.media_curation_jobs.findUniqueOrThrow({
          where: { asset_id: id },
        });
        assert.ok(
          row.lease_until &&
            row.lease_until.getTime() > Date.now() + 120 * 60_000,
        );
        await store.finish(claim, {
          kind: "ready",
          candidates: [
            {
              ...candidate,
              startWordIndex: 12000,
              endWordIndexExclusive: 12001,
            },
          ],
        });
        const result = await db.media_curation_candidates.findFirstOrThrow({
          where: { asset_id: id },
        });
        assert.equal(result.start_word_index, 12000);
        assert.equal(result.end_word_index_exclusive, 12001);
      }, 12001);
    },
  );

  await t.test(
    "unsupported prompt snapshot fails explicitly before any service request",
    async () => {
      await fixture(async (id, store) => {
        await db.media_curation_jobs.update({
          where: { asset_id: id },
          data: { prompt_version: "v1" },
        });
        assert.equal(await store.claim(id), null);
        assert.equal(
          (
            await db.media_curation_jobs.findUniqueOrThrow({
              where: { asset_id: id },
            })
          ).failure_code,
          "CURATION_CONFIG_MISMATCH",
        );
      });
    },
  );
}
