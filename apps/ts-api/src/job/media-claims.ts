import { randomBytes } from "node:crypto";
import type { PrismaClient } from "../generated/prisma/client.js";
import { Prisma } from "../generated/prisma/client.js";
import type { ValidatedMedia } from "../media/validation-policy.js";
import { AUDIO_ARTIFACT_MAX_BYTES } from "../media/audio-upload.js";

// Attempts are the combined worker budget and must match the
// media_preparations CHECK constraint (0..2).
export const MEDIA_MAX_ATTEMPTS = 2;
export const MEDIA_RETRY_DELAY_SECONDS = 60;
// Longer than the approved 20-minute whole-task deadline so a live attempt is
// never skipped merely because it is still running.
export const MEDIA_CLAIM_LEASE_MS = 21 * 60_000;
const SAFE_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
const ID = /^[a-f0-9]{32}$/;

export class MediaClaimStale extends Error {
  constructor() {
    super("MEDIA_CLAIM_STALE");
    this.name = "MediaClaimStale";
  }
}

export class MediaClaimUnavailable extends Error {
  constructor() {
    super("MEDIA_CLAIM_UNAVAILABLE");
    this.name = "MediaClaimUnavailable";
  }
}

export interface ClaimedMedia {
  assetId: string;
  bucket: string;
  key: string;
  sizeBytes: number;
  attempt: number;
  token: string;
  outputId: string;
  wasReady: boolean;
}

export type MediaClaimResult =
  | { kind: "claimed"; media: ClaimedMedia }
  | { kind: "busy" }
  | { kind: "skip" };

export interface AudioArtifactReference {
  bucket: string;
  key: string;
  sha256: string;
  sizeBytes: number;
  audioStartMs: number;
  sourceSha256: string;
}

export type MediaFinishOutcome =
  | {
      kind: "ready";
      metadata: ValidatedMedia;
      artifact: AudioArtifactReference;
    }
  | { kind: "rejected"; code: string }
  | {
      kind: "prep_failed";
      metadata: ValidatedMedia;
      code: string;
    }
  | {
      kind: "retry";
      code: string;
      metadata?: ValidatedMedia;
    };

interface AssetRow {
  id: string;
  storage_bucket: string;
  storage_key: string;
  size_bytes: bigint;
  status: string;
  validated_at: Date | null;
  validation_claim_token: string | null;
  validation_lease_until: Date | null;
  validation_live: boolean;
}

interface PreparationRow {
  status: string;
  attempts: number;
  claim_token: string | null;
  lease_until: Date | null;
  output_id: string | null;
  live: boolean;
}

function safeCode(value: string): string {
  if (!SAFE_CODE.test(value)) throw new MediaClaimStale();
  return value;
}

function sizeNumber(value: bigint): number {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number <= 0) {
    throw new MediaClaimUnavailable();
  }
  return number;
}

function requireOne(count: number): void {
  if (count !== 1) throw new MediaClaimStale();
}

// Match extraction selection: the default audio stream, else the lowest index.
function primaryAudioCodec(metadata: ValidatedMedia): string {
  const selected =
    metadata.audioStreams.find((stream) => stream.isDefault) ??
    metadata.audioStreams.reduce((lowest, stream) =>
      stream.index < lowest.index ? stream : lowest,
    );
  return selected.codec;
}

export class MediaClaimStore {
  constructor(
    private readonly database: Pick<PrismaClient, "$transaction">,
    private readonly leaseMs = MEDIA_CLAIM_LEASE_MS,
  ) {
    if (!Number.isInteger(leaseMs) || leaseMs < 1_000 || leaseMs > 3_600_000) {
      throw new MediaClaimUnavailable();
    }
  }

  async claim(assetId: unknown, token: unknown): Promise<MediaClaimResult> {
    if (
      typeof assetId !== "string" ||
      !ID.test(assetId) ||
      typeof token !== "string" ||
      !ID.test(token)
    ) {
      throw new MediaClaimStale();
    }
    try {
      return await this.database.$transaction(
        async (tx) => {
          await tx.$executeRaw`SET LOCAL statement_timeout = '5s'`;
          await tx.$executeRaw`SET LOCAL lock_timeout = '5s'`;
          const assets = await tx.$queryRaw<AssetRow[]>(Prisma.sql`
            SELECT
              id,
              storage_bucket,
              storage_key,
              size_bytes,
              status,
              validated_at,
              validation_claim_token,
              validation_lease_until,
              COALESCE(validation_lease_until > clock_timestamp(), FALSE)
                AS validation_live
            FROM media_assets
            WHERE id = ${assetId}
              AND user_id IS NOT NULL
            FOR UPDATE
          `);
          const asset = assets[0];
          if (
            !asset ||
            !["uploaded_unvalidated", "validating", "ready"].includes(
              asset.status,
            )
          ) {
            return { kind: "skip" as const };
          }

          await tx.$executeRaw(Prisma.sql`
            INSERT INTO media_preparations (asset_id)
            VALUES (${assetId})
            ON CONFLICT (asset_id) DO NOTHING
          `);
          const preparations = await tx.$queryRaw<PreparationRow[]>(Prisma.sql`
            SELECT
              status,
              attempts,
              claim_token,
              lease_until,
              output_id,
              COALESCE(
                status = 'preparing' AND lease_until > clock_timestamp(),
                FALSE
              ) AS live
            FROM media_preparations
            WHERE asset_id = ${assetId}
            FOR UPDATE
          `);
          const preparation = preparations[0];
          if (!preparation) throw new MediaClaimUnavailable();
          if (
            preparation.status === "ready" ||
            preparation.status === "failed"
          ) {
            return { kind: "skip" as const };
          }

          const validationBusy =
            asset.status === "validating" && asset.validation_live;
          if (validationBusy || preparation.live) {
            const liveToken =
              (preparation.live ? preparation.claim_token : null) ??
              asset.validation_claim_token ??
              token;
            const dedupe = `process:${assetId}:recover:${liveToken}`;
            await tx.$executeRaw(Prisma.sql`
              INSERT INTO outbox_events (
                id,
                asset_id,
                task_type,
                queue_name,
                payload,
                dedupe_key,
                next_attempt_at
              )
              VALUES (
                ${randomBytes(16).toString("hex")},
                ${assetId},
                'media:validate',
                'validation',
                jsonb_build_object('assetId', ${assetId}::text),
                ${dedupe},
                GREATEST(
                  ${asset.validation_lease_until}::timestamptz,
                  ${preparation.lease_until}::timestamptz,
                  clock_timestamp() + INTERVAL '1 second'
                )
              )
              ON CONFLICT (dedupe_key) DO NOTHING
            `);
            return { kind: "busy" as const };
          }

          if (preparation.attempts >= MEDIA_MAX_ATTEMPTS) {
            // A crash after the final claimed attempt must not leave the asset
            // permanently busy. Preserve a previously passed validation.
            const wasReady =
              asset.status === "ready" || asset.validated_at !== null;
            await tx.$executeRaw(Prisma.sql`
              UPDATE media_assets
              SET status = ${wasReady ? "ready" : "validation_failed"},
                  failure_code = ${wasReady ? null : "PREPARATION_ATTEMPTS_EXHAUSTED"},
                  validation_claim_token = NULL,
                  validation_lease_until = NULL,
                  updated_at = clock_timestamp()
              WHERE id = ${assetId}
            `);
            await tx.$executeRaw(Prisma.sql`
              UPDATE media_preparations
              SET status = 'failed',
                  failure_code = 'PREPARATION_ATTEMPTS_EXHAUSTED',
                  claim_token = NULL,
                  lease_until = NULL,
                  output_id = NULL,
                  updated_at = clock_timestamp()
              WHERE asset_id = ${assetId}
            `);
            return { kind: "skip" as const };
          }

          let outputId = randomBytes(16).toString("hex");
          while (outputId === token) {
            outputId = randomBytes(16).toString("hex");
          }
          const attempt = preparation.attempts + 1;
          const assetsUpdated = await tx.$executeRaw(Prisma.sql`
            UPDATE media_assets
            SET status = 'validating',
                validation_attempts = validation_attempts + 1,
                validation_claim_token = ${token},
                validation_lease_until =
                  clock_timestamp() + ${this.leaseMs} * INTERVAL '1 millisecond',
                failure_code = NULL,
                updated_at = clock_timestamp()
            WHERE id = ${assetId}
          `);
          const preparationsUpdated = await tx.$executeRaw(Prisma.sql`
            UPDATE media_preparations
            SET status = 'preparing',
                attempts = attempts + 1,
                claim_token = ${token},
                output_id = ${outputId},
                lease_until =
                  clock_timestamp() + ${this.leaseMs} * INTERVAL '1 millisecond',
                failure_code = NULL,
                updated_at = clock_timestamp()
            WHERE asset_id = ${assetId}
          `);
          requireOne(assetsUpdated);
          requireOne(preparationsUpdated);
          return {
            kind: "claimed" as const,
            media: {
              assetId,
              bucket: asset.storage_bucket,
              key: asset.storage_key,
              sizeBytes: sizeNumber(asset.size_bytes),
              attempt,
              token,
              outputId,
              wasReady: asset.status === "ready",
            },
          };
        },
        { maxWait: 5000, timeout: 10_000 },
      );
    } catch (error) {
      if (error instanceof MediaClaimStale) throw error;
      throw new MediaClaimUnavailable();
    }
  }

  async finish(
    claimed: ClaimedMedia,
    outcome: MediaFinishOutcome,
  ): Promise<void> {
    this.validateFinish(claimed, outcome);
    try {
      await this.database.$transaction(
        async (tx) => {
          await tx.$executeRaw`SET LOCAL statement_timeout = '5s'`;
          await tx.$executeRaw`SET LOCAL lock_timeout = '5s'`;
          const assets = await tx.$queryRaw<
            {
              status: string;
              validation_claim_token: string | null;
              live: boolean;
            }[]
          >(Prisma.sql`
            SELECT
              status,
              validation_claim_token,
              COALESCE(
                status = 'validating'
                  AND validation_claim_token = ${claimed.token}
                  AND validation_lease_until > clock_timestamp(),
                FALSE
              ) AS live
            FROM media_assets
            WHERE id = ${claimed.assetId}
            FOR UPDATE
          `);
          const preparations = await tx.$queryRaw<
            {
              status: string;
              claim_token: string | null;
              output_id: string | null;
              live: boolean;
            }[]
          >(Prisma.sql`
            SELECT
              status,
              claim_token,
              output_id,
              COALESCE(
                status = 'preparing'
                  AND claim_token = ${claimed.token}
                  AND output_id = ${claimed.outputId}
                  AND lease_until > clock_timestamp(),
                FALSE
              ) AS live
            FROM media_preparations
            WHERE asset_id = ${claimed.assetId}
            FOR UPDATE
          `);
          const asset = assets[0];
          const preparation = preparations[0];
          if (
            !asset ||
            !preparation ||
            !asset.live ||
            !preparation.live ||
            asset.validation_claim_token !== claimed.token ||
            preparation.claim_token !== claimed.token ||
            preparation.output_id !== claimed.outputId
          ) {
            throw new MediaClaimStale();
          }

          if (outcome.kind === "ready") {
            await this.saveReady(tx, claimed, outcome);
          } else if (outcome.kind === "rejected") {
            await this.saveRejected(tx, claimed, outcome.code);
          } else if (outcome.kind === "prep_failed") {
            await this.saveReadyAsset(tx, claimed, outcome.metadata);
            await this.savePreparationFailure(tx, claimed, outcome.code);
          } else {
            await this.saveRetry(tx, claimed, outcome);
          }
        },
        { maxWait: 5000, timeout: 10_000 },
      );
    } catch (error) {
      if (error instanceof MediaClaimStale) throw error;
      throw new MediaClaimUnavailable();
    }
  }

  private validateFinish(
    claimed: ClaimedMedia,
    outcome: MediaFinishOutcome,
  ): void {
    if (
      !ID.test(claimed.assetId) ||
      !ID.test(claimed.token) ||
      !ID.test(claimed.outputId) ||
      claimed.token === claimed.outputId ||
      claimed.attempt < 1 ||
      claimed.attempt > MEDIA_MAX_ATTEMPTS
    ) {
      throw new MediaClaimStale();
    }
    if (outcome.kind === "ready") {
      if (
        !outcome.metadata ||
        !Number.isInteger(outcome.artifact.sizeBytes) ||
        outcome.artifact.sizeBytes <= 0 ||
        outcome.artifact.sizeBytes > AUDIO_ARTIFACT_MAX_BYTES ||
        !/^[a-f0-9]{64}$/.test(outcome.artifact.sha256) ||
        !/^[a-f0-9]{64}$/.test(outcome.artifact.sourceSha256) ||
        !Number.isInteger(outcome.artifact.audioStartMs) ||
        Math.abs(outcome.artifact.audioStartMs) > 86_400_000 ||
        !outcome.artifact.bucket.trim() ||
        !outcome.artifact.key.trim()
      ) {
        throw new MediaClaimStale();
      }
      return;
    }
    if (outcome.kind === "rejected") {
      safeCode(outcome.code);
      return;
    }
    if (outcome.kind === "prep_failed") {
      if (!outcome.metadata) throw new MediaClaimStale();
      safeCode(outcome.code);
      return;
    }
    safeCode(outcome.code);
  }

  private async saveReady(
    tx: Prisma.TransactionClient,
    claimed: ClaimedMedia,
    outcome: Extract<MediaFinishOutcome, { kind: "ready" }>,
  ): Promise<void> {
    const result = await tx.$executeRaw(Prisma.sql`
      UPDATE media_assets
      SET status = 'ready',
          failure_code = NULL,
          probed_metadata = ${JSON.stringify(outcome.metadata)}::jsonb,
          duration_ms = ${outcome.metadata.durationMs},
          width = ${outcome.metadata.videoStreams[0]!.width},
          height = ${outcome.metadata.videoStreams[0]!.height},
          fps_num = ${outcome.metadata.videoStreams[0]!.frameRate.num},
          fps_den = ${outcome.metadata.videoStreams[0]!.frameRate.den},
          video_codec = ${outcome.metadata.videoStreams[0]!.codec},
          audio_codec = ${primaryAudioCodec(outcome.metadata)},
          validated_at = clock_timestamp(),
          validation_claim_token = NULL,
          validation_lease_until = NULL,
          updated_at = clock_timestamp()
      WHERE id = ${claimed.assetId}
        AND status = 'validating'
        AND validation_claim_token = ${claimed.token}
        AND validation_lease_until > clock_timestamp()
    `);
    requireOne(result);
    const preparation = await tx.$executeRaw(Prisma.sql`
      UPDATE media_preparations
      SET status = 'ready',
          failure_code = NULL,
          claim_token = NULL,
          lease_until = NULL,
          output_id = NULL,
          storage_bucket = ${outcome.artifact.bucket},
          audio_key = ${outcome.artifact.key},
          audio_sha256 = ${outcome.artifact.sha256},
          source_sha256 = ${outcome.artifact.sourceSha256},
          audio_size_bytes = ${outcome.artifact.sizeBytes},
          audio_start_ms = ${outcome.artifact.audioStartMs},
          prepared_at = clock_timestamp(),
          updated_at = clock_timestamp()
      WHERE asset_id = ${claimed.assetId}
        AND status = 'preparing'
        AND claim_token = ${claimed.token}
        AND output_id = ${claimed.outputId}
        AND lease_until > clock_timestamp()
    `);
    requireOne(preparation);
    await tx.$executeRaw`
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
        ${claimed.assetId},
        'multi',
        ${outcome.artifact.bucket},
        ${outcome.artifact.key},
        ${outcome.artifact.sha256},
        ${outcome.artifact.sizeBytes},
        ${outcome.artifact.audioStartMs},
        ${outcome.metadata.durationMs}
      )
      ON CONFLICT (asset_id) DO NOTHING
    `;
    await tx.$executeRaw`
      INSERT INTO outbox_events (
        id, asset_id, task_type, queue_name, payload, dedupe_key
      )
      VALUES (
        ${randomBytes(16).toString("hex")},
        ${claimed.assetId},
        'media:transcribe-file',
        'transcription',
        jsonb_build_object('assetId', ${claimed.assetId}::text),
        ${`transcription:${claimed.assetId}:initial`}
      )
      ON CONFLICT (dedupe_key) DO NOTHING
    `;
  }

  private async saveRejected(
    tx: Prisma.TransactionClient,
    claimed: ClaimedMedia,
    code: string,
  ): Promise<void> {
    const asset = await tx.$executeRaw(Prisma.sql`
      UPDATE media_assets
      SET status = 'rejected',
          failure_code = ${code},
          validation_claim_token = NULL,
          validation_lease_until = NULL,
          updated_at = clock_timestamp()
      WHERE id = ${claimed.assetId}
        AND status = 'validating'
        AND validation_claim_token = ${claimed.token}
        AND validation_lease_until > clock_timestamp()
    `);
    requireOne(asset);
    await this.savePreparationFailure(tx, claimed, code);
  }

  private async saveReadyAsset(
    tx: Prisma.TransactionClient,
    claimed: ClaimedMedia,
    metadata: ValidatedMedia,
  ): Promise<void> {
    const result = await tx.$executeRaw(Prisma.sql`
      UPDATE media_assets
      SET status = 'ready',
          failure_code = NULL,
          probed_metadata = ${JSON.stringify(metadata)}::jsonb,
          duration_ms = ${metadata.durationMs},
          width = ${metadata.videoStreams[0]!.width},
          height = ${metadata.videoStreams[0]!.height},
          fps_num = ${metadata.videoStreams[0]!.frameRate.num},
          fps_den = ${metadata.videoStreams[0]!.frameRate.den},
          video_codec = ${metadata.videoStreams[0]!.codec},
          audio_codec = ${primaryAudioCodec(metadata)},
          validated_at = clock_timestamp(),
          validation_claim_token = NULL,
          validation_lease_until = NULL,
          updated_at = clock_timestamp()
      WHERE id = ${claimed.assetId}
        AND status = 'validating'
        AND validation_claim_token = ${claimed.token}
        AND validation_lease_until > clock_timestamp()
    `);
    requireOne(result);
  }

  private async restoreReadyAsset(
    tx: Prisma.TransactionClient,
    claimed: ClaimedMedia,
  ): Promise<void> {
    const result = await tx.$executeRaw(Prisma.sql`
      UPDATE media_assets
      SET status = 'ready',
          failure_code = NULL,
          validation_claim_token = NULL,
          validation_lease_until = NULL,
          updated_at = clock_timestamp()
      WHERE id = ${claimed.assetId}
        AND status = 'validating'
        AND validation_claim_token = ${claimed.token}
        AND validation_lease_until > clock_timestamp()
    `);
    requireOne(result);
  }

  private async markAssetRetryable(
    tx: Prisma.TransactionClient,
    claimed: ClaimedMedia,
    code: string,
  ): Promise<void> {
    const result = await tx.$executeRaw(Prisma.sql`
      UPDATE media_assets
      SET status = 'uploaded_unvalidated',
          failure_code = ${code},
          validation_claim_token = NULL,
          validation_lease_until = NULL,
          updated_at = clock_timestamp()
      WHERE id = ${claimed.assetId}
        AND status = 'validating'
        AND validation_claim_token = ${claimed.token}
        AND validation_lease_until > clock_timestamp()
    `);
    requireOne(result);
  }

  private async markValidationFailed(
    tx: Prisma.TransactionClient,
    claimed: ClaimedMedia,
    code: string,
  ): Promise<void> {
    const result = await tx.$executeRaw(Prisma.sql`
      UPDATE media_assets
      SET status = 'validation_failed',
          failure_code = ${code},
          validation_claim_token = NULL,
          validation_lease_until = NULL,
          updated_at = clock_timestamp()
      WHERE id = ${claimed.assetId}
        AND status = 'validating'
        AND validation_claim_token = ${claimed.token}
        AND validation_lease_until > clock_timestamp()
    `);
    requireOne(result);
  }

  private async savePreparationFailure(
    tx: Prisma.TransactionClient,
    claimed: ClaimedMedia,
    code: string,
  ): Promise<void> {
    const result = await tx.$executeRaw(Prisma.sql`
      UPDATE media_preparations
      SET status = 'failed',
          failure_code = ${code},
          claim_token = NULL,
          lease_until = NULL,
          output_id = NULL,
          updated_at = clock_timestamp()
      WHERE asset_id = ${claimed.assetId}
        AND status = 'preparing'
        AND claim_token = ${claimed.token}
        AND output_id = ${claimed.outputId}
        AND lease_until > clock_timestamp()
    `);
    requireOne(result);
  }

  private async saveRetry(
    tx: Prisma.TransactionClient,
    claimed: ClaimedMedia,
    outcome: Extract<MediaFinishOutcome, { kind: "retry" }>,
  ): Promise<void> {
    if (outcome.metadata) {
      await this.saveReadyAsset(tx, claimed, outcome.metadata);
    } else if (claimed.wasReady) {
      // A previously validated asset stays ready when only preparation fails.
      await this.restoreReadyAsset(tx, claimed);
    } else if (claimed.attempt < MEDIA_MAX_ATTEMPTS) {
      await this.markAssetRetryable(tx, claimed, outcome.code);
    } else {
      await this.markValidationFailed(tx, claimed, outcome.code);
    }

    if (claimed.attempt < MEDIA_MAX_ATTEMPTS) {
      const result = await tx.$executeRaw(Prisma.sql`
        UPDATE media_preparations
        SET status = 'pending',
            failure_code = NULL,
            claim_token = NULL,
            lease_until = NULL,
            output_id = NULL,
            updated_at = clock_timestamp()
        WHERE asset_id = ${claimed.assetId}
          AND status = 'preparing'
          AND claim_token = ${claimed.token}
          AND output_id = ${claimed.outputId}
          AND lease_until > clock_timestamp()
      `);
      requireOne(result);
      const dedupe = `process:${claimed.assetId}:retry:${claimed.attempt}`;
      await tx.$executeRaw(Prisma.sql`
        INSERT INTO outbox_events (
          id,
          asset_id,
          task_type,
          queue_name,
          payload,
          dedupe_key,
          next_attempt_at
        )
        VALUES (
          ${randomBytes(16).toString("hex")},
          ${claimed.assetId},
          'media:validate',
          'validation',
          jsonb_build_object('assetId', ${claimed.assetId}::text),
          ${dedupe},
          clock_timestamp() + ${MEDIA_RETRY_DELAY_SECONDS} * INTERVAL '1 second'
        )
        ON CONFLICT (dedupe_key) DO NOTHING
      `);
      return;
    }

    // Final attempt: keep separate outcomes. A passed validation stays ready;
    // only preparation is terminal, never a false media rejection.
    await this.savePreparationFailure(tx, claimed, outcome.code);
  }
}
