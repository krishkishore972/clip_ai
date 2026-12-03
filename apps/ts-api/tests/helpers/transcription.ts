import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { TestContext } from "node:test";
import type { PrismaClient } from "../../src/generated/prisma/client.js";
import { TranscriptStore } from "../../src/transcription/store.js";
import { OutboxDispatcher } from "../../src/job/dispatcher.js";

export async function testTranscription(t: TestContext, db: PrismaClient) {
  async function fixture(
    run: (id: string, store: TranscriptStore) => Promise<void>,
  ) {
    const id = randomBytes(16).toString("hex");
    await db.media_assets.create({
      data: {
        id,
        user_id: "owner",
        status: "ready",
        storage_bucket: "transcript-test",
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
    await db.media_transcript_files.create({
      data: {
        asset_id: id,
        requested_language: "multi",
        storage_bucket: "transcript-test",
        audio_key: `uploads/${id}/derived/v1/${"a".repeat(32)}/audio.wav`,
        audio_sha256: "a".repeat(64),
        audio_size_bytes: 64000n,
        audio_start_ms: 0n,
        source_duration_ms: 2000n,
      },
    });
    try {
      await run(id, new TranscriptStore(db));
    } finally {
      await db.outbox_events.deleteMany({ where: { asset_id: id } });
      await db.media_transcript_files.deleteMany({ where: { asset_id: id } });
      await db.media_assets.deleteMany({ where: { id } });
    }
  }

  await t.test(
    "transcription concurrent claims, ready finish and duplicate skip",
    async () => {
      await fixture(async (id, store) => {
        const claims = await Promise.all([store.claim(id), store.claim(id)]);
        assert.equal(claims.filter(Boolean).length, 1);
        const claim = claims.find(Boolean)!;
        assert.equal(claim.attempt, 1);
        assert.equal(
          await db.outbox_events.count({
            where: { asset_id: id, task_type: "media:transcribe-file" },
          }),
          1,
        );
        const artifact = {
          key: `uploads/${id}/derived/v1/${claim.outputId}/transcript.json`,
          sha256: "b".repeat(64),
          sizeBytes: 200,
          wordCount: 0,
          durationMs: 2000,
        };
        await assert.rejects(
          store.finish(
            { ...claim, token: "f".repeat(32) },
            { kind: "ready", artifact },
          ),
        );
        await store.finish(claim, { kind: "ready", artifact });
        const row = await db.media_transcript_files.findUniqueOrThrow({
          where: { asset_id: id },
        });
        assert.equal(row.status, "ready");
        assert.equal(row.claim_token, null);
        assert.equal(row.model, "nova-3");
        assert.equal(await store.claim(id), null);
        await assert.rejects(store.finish(claim, { kind: "ready", artifact }));
      });
    },
  );

  await t.test(
    "transcription retry is delayed and stops at two durable attempts",
    async () => {
      await fixture(async (id, store) => {
        const first = (await store.claim(id))!;
        await store.finish(first, {
          kind: "failed",
          code: "TRANSCRIPT_PROVIDER_UNAVAILABLE",
          retryable: true,
        });
        assert.equal(await store.claim(id), null);
        assert.equal(
          await db.outbox_events.count({
            where: { asset_id: id, dedupe_key: { contains: ":retry:" } },
          }),
          1,
        );
        await db.$executeRaw`
        UPDATE media_transcript_files
        SET next_attempt_at = clock_timestamp() - INTERVAL '1 second'
        WHERE asset_id = ${id}
      `;
        const second = (await store.claim(id))!;
        assert.equal(second.attempt, 2);
        await assert.rejects(
          store.finish(first, {
            kind: "failed",
            code: "STALE",
            retryable: false,
          }),
        );
        await store.finish(second, {
          kind: "failed",
          code: "TRANSCRIPT_PROVIDER_UNAVAILABLE",
          retryable: true,
        });
        assert.equal(
          (
            await db.media_transcript_files.findUniqueOrThrow({
              where: { asset_id: id },
            })
          ).status,
          "failed",
        );
        assert.equal(await store.claim(id), null);
      });
    },
  );

  await t.test(
    "transcription expired claims recover and final crashed attempt exhausts",
    async () => {
      await fixture(async (id, store) => {
        const first = (await store.claim(id))!;
        const expire = () => db.$executeRaw`
        UPDATE media_transcript_files
        SET lease_until = clock_timestamp() - INTERVAL '1 second'
        WHERE asset_id = ${id}
      `;
        await expire();
        const second = (await store.claim(id))!;
        assert.notEqual(second.token, first.token);
        await assert.rejects(
          store.finish(first, {
            kind: "failed",
            code: "STALE",
            retryable: false,
          }),
        );
        await expire();
        assert.equal(await store.claim(id), null);
        const row = await db.media_transcript_files.findUniqueOrThrow({
          where: { asset_id: id },
        });
        assert.equal(row.status, "failed");
        assert.equal(row.failure_code, "TRANSCRIPT_ATTEMPTS_EXHAUSTED");
      });
    },
  );

  await t.test(
    "transcription permanent failure leaves source asset ready",
    async () => {
      await fixture(async (id, store) => {
        const claim = (await store.claim(id))!;
        await store.finish(claim, {
          kind: "failed",
          code: "TRANSCRIPT_PROVIDER_AUTH",
          retryable: false,
        });
        assert.equal(
          (await db.media_assets.findUniqueOrThrow({ where: { id } })).status,
          "ready",
        );
        assert.equal(await store.claim(id), null);
      });
    },
  );

  await t.test(
    "transcription outbox uses its own route and publishes asset ID only",
    async () => {
      await fixture(async (id) => {
        const eventId = randomBytes(16).toString("hex");
        await db.outbox_events.create({
          data: {
            id: eventId,
            asset_id: id,
            task_type: "media:transcribe-file",
            queue_name: "transcription",
            payload: { assetId: id },
            dedupe_key: eventId,
          },
        });
        const published: unknown[] = [];
        const dispatcher = new OutboxDispatcher(
          db,
          {
            publish: async (event, data) => {
              published.push({ event, data });
            },
          },
          { taskType: "media:transcribe-file", queueName: "transcription" },
        );
        assert.equal(await dispatcher.dispatchOne(), "dispatched");
        assert.deepEqual(published, [
          { event: eventId, data: { assetId: id } },
        ]);
      });
    },
  );
}
