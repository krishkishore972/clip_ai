import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { TestContext } from "node:test";
import type { PrismaClient } from "../../src/generated/prisma/client.js";
import {
  MEDIA_MAX_ATTEMPTS,
  MediaClaimStale,
  MediaClaimStore,
  type ClaimedMedia,
} from "../../src/job/media-claims.js";
import { validateInspectedMedia } from "../../src/media/validation-policy.js";

const SHA256 = "a".repeat(64);
const metadata = validateInspectedMedia({
  sizeBytes: 1000,
  container: "mp4",
  durationSeconds: 2,
  formatStartTimeSeconds: 0,
  videoStreams: [
    {
      index: 0,
      codec: "h264",
      width: 320,
      height: 240,
      frameRate: { num: 30, den: 1 },
      rotationDegrees: 0,
      attachedPicture: false,
      startTimeSeconds: 0,
    },
  ],
  audioStreams: [
    { index: 1, codec: "mp3", isDefault: false, startTimeSeconds: 0 },
    { index: 2, codec: "aac", isDefault: true, startTimeSeconds: 0 },
  ],
});

function id(): string {
  return randomBytes(16).toString("hex");
}

async function asset(
  db: PrismaClient,
  values: { id: string; status?: string; ready?: boolean },
) {
  await db.media_assets.create({
    data: {
      id: values.id,
      user_id: "owner",
      storage_bucket: "claim-bucket",
      storage_key: `claims/${values.id}.mp4`,
      declared_content_type: "video/mp4",
      size_bytes: 1000n,
      status: values.status ?? "uploaded_unvalidated",
      ...(values.ready
        ? {
            duration_ms: 2000n,
            width: 320,
            height: 240,
            fps_num: 30,
            fps_den: 1,
            video_codec: "h264",
            audio_codec: "aac",
            validated_at: new Date(),
          }
        : {}),
    },
  });
}

async function cleanup(db: PrismaClient, assetId: string) {
  await db.outbox_events.deleteMany({ where: { asset_id: assetId } });
  await db.media_transcript_files.deleteMany({ where: { asset_id: assetId } });
  await db.media_preparations.deleteMany({ where: { asset_id: assetId } });
  await db.media_assets.deleteMany({ where: { id: assetId } });
}

async function expireLeases(db: PrismaClient, assetId: string) {
  await db.$executeRaw`
    UPDATE media_assets
    SET validation_lease_until = clock_timestamp() - INTERVAL '1 second'
    WHERE id = ${assetId}
  `;
  await db.$executeRaw`
    UPDATE media_preparations
    SET lease_until = clock_timestamp() - INTERVAL '1 second'
    WHERE asset_id = ${assetId}
  `;
}

function artifact(assetId: string, outputId: string) {
  return {
    bucket: "claim-bucket",
    key: `uploads/${assetId}/derived/v1/${outputId}/audio.wav`,
    sha256: SHA256,
    sizeBytes: 64_000,
    audioStartMs: 0,
    sourceSha256: SHA256,
  };
}

export async function testMediaClaims(t: TestContext, db: PrismaClient) {
  const store = new MediaClaimStore(db);

  await t.test(
    "claim fences both rows and a ready finish commits atomically",
    async () => {
      const assetId = id();
      const token = id();
      await asset(db, { id: assetId });
      try {
        const result = await store.claim(assetId, token);
        assert.equal(result.kind, "claimed");
        if (result.kind !== "claimed") return;
        const claimed = result.media;
        assert.equal(claimed.attempt, 1);
        assert.equal(claimed.wasReady, false);
        assert.equal(claimed.bucket, "claim-bucket");
        assert.equal(claimed.sizeBytes, 1000);

        const row = await db.media_assets.findUniqueOrThrow({
          where: { id: assetId },
        });
        assert.equal(row.status, "validating");
        assert.equal(row.validation_claim_token, token);
        assert.equal(row.validation_attempts, 1);
        assert.ok(row.validation_lease_until);

        const preparation = await db.media_preparations.findUniqueOrThrow({
          where: { asset_id: assetId },
        });
        assert.equal(preparation.status, "preparing");
        assert.equal(preparation.attempts, 1);
        assert.equal(preparation.claim_token, token);
        assert.equal(preparation.output_id, claimed.outputId);
        assert.ok(preparation.lease_until);

        await store.finish(claimed, {
          kind: "ready",
          metadata,
          artifact: artifact(assetId, claimed.outputId),
        });

        const committed = await db.media_assets.findUniqueOrThrow({
          where: { id: assetId },
        });
        assert.equal(committed.status, "ready");
        assert.equal(committed.duration_ms, 2000n);
        assert.equal(committed.width, 320);
        assert.equal(committed.height, 240);
        assert.equal(committed.fps_num, 30);
        assert.equal(committed.fps_den, 1);
        assert.equal(committed.video_codec, "h264");
        assert.equal(committed.audio_codec, "aac");
        assert.ok(committed.validated_at);
        assert.equal(committed.validation_claim_token, null);
        assert.equal(committed.validation_lease_until, null);
        assert.deepEqual(committed.probed_metadata, metadata);

        const ready = await db.media_preparations.findUniqueOrThrow({
          where: { asset_id: assetId },
        });
        assert.equal(ready.status, "ready");
        assert.equal(ready.storage_bucket, "claim-bucket");
        assert.equal(
          ready.audio_key,
          `uploads/${assetId}/derived/v1/${claimed.outputId}/audio.wav`,
        );
        assert.equal(ready.audio_sha256, SHA256);
        assert.equal(ready.source_sha256, SHA256);
        assert.equal(ready.audio_size_bytes, 64_000n);
        assert.equal(ready.audio_start_ms, 0n);
        assert.equal(ready.claim_token, null);
        assert.equal(ready.output_id, null);
        assert.ok(ready.prepared_at);

        await assert.rejects(
          store.finish(claimed, {
            kind: "ready",
            metadata,
            artifact: artifact(assetId, claimed.outputId),
          }),
          MediaClaimStale,
        );
        // The fallback claim is a no-op once both rows are terminal.
        assert.equal((await store.claim(assetId, id())).kind, "skip");
      } finally {
        await cleanup(db, assetId);
      }
    },
  );

  await t.test(
    "a live claim is busy and schedules one bounded recovery",
    async () => {
      const assetId = id();
      const first = id();
      await asset(db, { id: assetId });
      try {
        const claimed = await store.claim(assetId, first);
        assert.equal(claimed.kind, "claimed");
        if (claimed.kind !== "claimed") return;

        assert.equal((await store.claim(assetId, id())).kind, "busy");
        const events = await db.outbox_events.findMany({
          where: { asset_id: assetId },
        });
        assert.equal(events.length, 1);
        assert.equal(events[0]!.task_type, "media:validate");
        assert.equal(events[0]!.queue_name, "validation");
        assert.deepEqual(events[0]!.payload, { assetId });
        assert.ok(events[0]!.dedupe_key.length > 0);
        assert.ok(events[0]!.next_attempt_at.getTime() > Date.now());
      } finally {
        await cleanup(db, assetId);
      }
    },
  );

  await t.test(
    "stale tokens and malformed outcomes cannot mutate state",
    async () => {
      const assetId = id();
      await asset(db, { id: assetId });
      try {
        const result = await store.claim(assetId, id());
        assert.equal(result.kind, "claimed");
        if (result.kind !== "claimed") return;
        const stale: ClaimedMedia = { ...result.media, token: id() };
        await assert.rejects(
          store.finish(stale, { kind: "rejected", code: "AUDIO_REQUIRED" }),
          MediaClaimStale,
        );
        await assert.rejects(
          store.finish(result.media, {
            kind: "rejected",
            code: "lower case",
          }),
          MediaClaimStale,
        );
        const row = await db.media_assets.findUniqueOrThrow({
          where: { id: assetId },
        });
        assert.equal(row.status, "validating");
        assert.equal(row.validation_claim_token, result.media.token);
      } finally {
        await cleanup(db, assetId);
      }
    },
  );

  await t.test(
    "rejections finish the asset and preparation with one code",
    async () => {
      const assetId = id();
      await asset(db, { id: assetId });
      try {
        const result = await store.claim(assetId, id());
        assert.equal(result.kind, "claimed");
        if (result.kind !== "claimed") return;
        await store.finish(result.media, {
          kind: "rejected",
          code: "AUDIO_REQUIRED",
        });
        const row = await db.media_assets.findUniqueOrThrow({
          where: { id: assetId },
        });
        assert.equal(row.status, "rejected");
        assert.equal(row.failure_code, "AUDIO_REQUIRED");
        assert.equal(row.validation_claim_token, null);
        const preparation = await db.media_preparations.findUniqueOrThrow({
          where: { asset_id: assetId },
        });
        assert.equal(preparation.status, "failed");
        assert.equal(preparation.failure_code, "AUDIO_REQUIRED");
      } finally {
        await cleanup(db, assetId);
      }
    },
  );

  await t.test(
    "retryable failures are rescheduled, then exhausted safely",
    async () => {
      const assetId = id();
      await asset(db, { id: assetId });
      try {
        const first = await store.claim(assetId, id());
        assert.equal(first.kind, "claimed");
        if (first.kind !== "claimed") return;
        await store.finish(first.media, {
          kind: "retry",
          code: "DOWNLOAD_UNAVAILABLE",
        });

        const retrying = await db.media_assets.findUniqueOrThrow({
          where: { id: assetId },
        });
        assert.equal(retrying.status, "uploaded_unvalidated");
        assert.equal(retrying.failure_code, "DOWNLOAD_UNAVAILABLE");
        assert.equal(retrying.validation_claim_token, null);
        const rescheduled = await db.media_preparations.findUniqueOrThrow({
          where: { asset_id: assetId },
        });
        assert.equal(rescheduled.status, "pending");
        assert.equal(rescheduled.claim_token, null);
        assert.equal(rescheduled.output_id, null);
        const events = await db.outbox_events.findMany({
          where: { asset_id: assetId },
        });
        assert.equal(events.length, 1);
        assert.equal(events[0]!.dedupe_key, `process:${assetId}:retry:1`);

        const second = await store.claim(assetId, id());
        assert.equal(second.kind, "claimed");
        if (second.kind !== "claimed") return;
        assert.equal(second.media.attempt, 2);
        await store.finish(second.media, {
          kind: "retry",
          code: "PROBE_FAILED",
        });

        const failed = await db.media_assets.findUniqueOrThrow({
          where: { id: assetId },
        });
        assert.equal(failed.status, "validation_failed");
        assert.equal(failed.failure_code, "PROBE_FAILED");
        const terminal = await db.media_preparations.findUniqueOrThrow({
          where: { asset_id: assetId },
        });
        assert.equal(terminal.status, "failed");
        assert.equal(terminal.failure_code, "PROBE_FAILED");
        assert.equal(
          await db.outbox_events.count({ where: { asset_id: assetId } }),
          1,
        );
        assert.equal((await store.claim(assetId, id())).kind, "skip");
      } finally {
        await cleanup(db, assetId);
      }
    },
  );

  await t.test(
    "a previously ready asset is never demoted by preparation failures",
    async () => {
      const assetId = id();
      await asset(db, { id: assetId, status: "ready", ready: true });
      try {
        const first = await store.claim(assetId, id());
        assert.equal(first.kind, "claimed");
        if (first.kind !== "claimed") return;
        assert.equal(first.media.wasReady, true);
        await store.finish(first.media, {
          kind: "retry",
          code: "DOWNLOAD_UNAVAILABLE",
        });

        const stillReady = await db.media_assets.findUniqueOrThrow({
          where: { id: assetId },
        });
        assert.equal(stillReady.status, "ready");
        assert.equal(stillReady.failure_code, null);
        assert.equal(stillReady.validation_claim_token, null);
        assert.ok(stillReady.validated_at);

        const second = await store.claim(assetId, id());
        assert.equal(second.kind, "claimed");
        if (second.kind !== "claimed") return;
        await store.finish(second.media, {
          kind: "retry",
          code: "PROBE_FAILED",
        });
        const finalAsset = await db.media_assets.findUniqueOrThrow({
          where: { id: assetId },
        });
        assert.equal(finalAsset.status, "ready");
        assert.equal(finalAsset.failure_code, null);
        const preparation = await db.media_preparations.findUniqueOrThrow({
          where: { asset_id: assetId },
        });
        assert.equal(preparation.status, "failed");
        assert.equal(preparation.failure_code, "PROBE_FAILED");
      } finally {
        await cleanup(db, assetId);
      }
    },
  );

  await t.test(
    "preparation failure keeps a validated asset ready",
    async () => {
      const assetId = id();
      await asset(db, { id: assetId });
      try {
        const result = await store.claim(assetId, id());
        assert.equal(result.kind, "claimed");
        if (result.kind !== "claimed") return;
        await store.finish(result.media, {
          kind: "prep_failed",
          metadata,
          code: "EXTRACTION_INVALID_OUTPUT",
        });
        const row = await db.media_assets.findUniqueOrThrow({
          where: { id: assetId },
        });
        assert.equal(row.status, "ready");
        assert.equal(row.duration_ms, 2000n);
        assert.equal(row.validation_claim_token, null);
        const preparation = await db.media_preparations.findUniqueOrThrow({
          where: { asset_id: assetId },
        });
        assert.equal(preparation.status, "failed");
        assert.equal(preparation.failure_code, "EXTRACTION_INVALID_OUTPUT");
      } finally {
        await cleanup(db, assetId);
      }
    },
  );

  await t.test(
    "an exhausted unclaimed attempt is recovered, not left live",
    async () => {
      const assetId = id();
      await asset(db, { id: assetId });
      try {
        const first = await store.claim(assetId, id());
        assert.equal(first.kind, "claimed");
        if (first.kind !== "claimed") return;
        await expireLeases(db, assetId);

        const second = await store.claim(assetId, id());
        assert.equal(second.kind, "claimed");
        if (second.kind !== "claimed") return;
        assert.equal(second.media.attempt, MEDIA_MAX_ATTEMPTS);
        await expireLeases(db, assetId);

        assert.equal((await store.claim(assetId, id())).kind, "skip");
        const row = await db.media_assets.findUniqueOrThrow({
          where: { id: assetId },
        });
        assert.equal(row.status, "validation_failed");
        assert.equal(row.failure_code, "PREPARATION_ATTEMPTS_EXHAUSTED");
        assert.equal(row.validation_claim_token, null);
        const preparation = await db.media_preparations.findUniqueOrThrow({
          where: { asset_id: assetId },
        });
        assert.equal(preparation.status, "failed");
        assert.equal(
          preparation.failure_code,
          "PREPARATION_ATTEMPTS_EXHAUSTED",
        );
      } finally {
        await cleanup(db, assetId);
      }
    },
  );

  await t.test(
    "an exhausted recovery keeps a previously validated asset ready",
    async () => {
      const assetId = id();
      await asset(db, { id: assetId, status: "ready", ready: true });
      try {
        const first = await store.claim(assetId, id());
        assert.equal(first.kind, "claimed");
        if (first.kind !== "claimed") return;
        await expireLeases(db, assetId);
        const second = await store.claim(assetId, id());
        assert.equal(second.kind, "claimed");
        if (second.kind !== "claimed") return;
        await expireLeases(db, assetId);

        assert.equal((await store.claim(assetId, id())).kind, "skip");
        const row = await db.media_assets.findUniqueOrThrow({
          where: { id: assetId },
        });
        assert.equal(row.status, "ready");
        assert.equal(row.failure_code, null);
        assert.equal(row.validation_claim_token, null);
        const preparation = await db.media_preparations.findUniqueOrThrow({
          where: { asset_id: assetId },
        });
        assert.equal(preparation.status, "failed");
        assert.equal(
          preparation.failure_code,
          "PREPARATION_ATTEMPTS_EXHAUSTED",
        );
      } finally {
        await cleanup(db, assetId);
      }
    },
  );
}
