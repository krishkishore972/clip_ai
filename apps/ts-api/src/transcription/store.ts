import { randomBytes } from "node:crypto";
import { Prisma, type PrismaClient } from "../generated/prisma/client.js";
import { mediaJobSchema } from "../lib/bullmq.js";
import { transcriptInputSchema, type TranscriptInput } from "./contracts.js";
import { enqueueCuration } from "../curation/handoff.js";

export interface TranscriptClaim extends TranscriptInput {
  token: string;
  outputId: string;
  attempt: number;
}
export interface TranscriptArtifact {
  key: string;
  sha256: string;
  sizeBytes: number;
  wordCount: number;
  durationMs: number;
}
type Finish =
  | { kind: "ready"; artifact: TranscriptArtifact }
  | { kind: "failed"; code: string; retryable: boolean };

export class TranscriptStore {
  constructor(private readonly db: Pick<PrismaClient, "$transaction">) {}

  async claim(assetId: string): Promise<TranscriptClaim | null> {
    mediaJobSchema.parse({ assetId });
    return this.db.$transaction(
      async (tx) => {
        await tx.$executeRaw`SET LOCAL statement_timeout = '5s'`;
        const rows = await tx.$queryRaw<
          {
            asset_id: string;
            status: string;
            attempts: number;
            storage_bucket: string;
            audio_key: string;
            audio_sha256: string;
            audio_size_bytes: bigint;
            audio_start_ms: bigint;
            source_duration_ms: bigint;
            due: boolean;
          }[]
        >`
        SELECT
          t.*,
          (
            t.next_attempt_at <= clock_timestamp()
            AND (
              t.lease_until IS NULL
              OR t.lease_until <= clock_timestamp()
            )
          ) AS due
        FROM media_transcript_files AS t
        JOIN media_assets AS a ON a.id = t.asset_id
        WHERE t.asset_id = ${assetId}
          AND t.requested_language = 'multi'
          AND a.status = 'ready'
          AND a.user_id IS NOT NULL
        FOR UPDATE OF t
      `;
        const row = rows[0];
        if (
          !row ||
          !row.due ||
          !["pending", "transcribing"].includes(row.status)
        )
          return null;
        if (row.attempts >= 2) {
          await tx.$executeRaw`
          UPDATE media_transcript_files
          SET status = 'failed',
              failure_code = 'TRANSCRIPT_ATTEMPTS_EXHAUSTED',
              claim_token = NULL,
              output_id = NULL,
              lease_until = NULL,
              updated_at = clock_timestamp()
          WHERE asset_id = ${assetId}
        `;
          return null;
        }
        const input = transcriptInputSchema.parse({
          assetId,
          bucket: row.storage_bucket,
          key: row.audio_key,
          sha256: row.audio_sha256,
          sizeBytes: Number(row.audio_size_bytes),
          audioStartMs: Number(row.audio_start_ms),
          sourceDurationMs: Number(row.source_duration_ms),
        });
        const token = randomBytes(16).toString("hex");
        const outputId = randomBytes(16).toString("hex");
        await tx.$executeRaw`
        UPDATE media_transcript_files
        SET status = 'transcribing',
            attempts = attempts + 1,
            failure_code = NULL,
            claim_token = ${token},
            output_id = ${outputId},
            lease_until = clock_timestamp() + INTERVAL '21 minutes',
            updated_at = clock_timestamp()
        WHERE asset_id = ${assetId}
      `;
        // Committed before any paid work starts. Delivery after expiry recovers
        // crashes, including exhaustion on the final attempt.
        await this.event(tx, assetId, `lease:${token}`, 21 * 60);
        return { ...input, token, outputId, attempt: row.attempts + 1 };
      },
      { timeout: 10_000, maxWait: 5000 },
    );
  }

  async finish(claim: TranscriptClaim, outcome: Finish): Promise<void> {
    if (
      outcome.kind === "failed" &&
      !/^[A-Z][A-Z0-9_]{0,63}$/.test(outcome.code)
    )
      throw new Error("Invalid transcription failure code");
    await this.db.$transaction(
      async (tx) => {
        await tx.$executeRaw`SET LOCAL statement_timeout = '5s'`;
        const fence = Prisma.sql`
        asset_id = ${claim.assetId}
        AND status = 'transcribing'
        AND claim_token = ${claim.token}
        AND output_id = ${claim.outputId}
        AND lease_until > clock_timestamp()
      `;
        let count: number;
        if (outcome.kind === "ready") {
          const a = outcome.artifact;
          count = await tx.$executeRaw(Prisma.sql`
          UPDATE media_transcript_files
          SET status = 'ready',
              transcript_key = ${a.key},
              transcript_sha256 = ${a.sha256},
              transcript_size_bytes = ${a.sizeBytes},
              word_count = ${a.wordCount},
              duration_ms = ${a.durationMs},
              model = 'nova-3',
              completed_at = clock_timestamp(),
              failure_code = NULL,
              claim_token = NULL,
              output_id = NULL,
              lease_until = NULL,
              updated_at = clock_timestamp()
          WHERE ${fence}
        `);
        } else {
          const retry = outcome.retryable && claim.attempt < 2;
          count = await tx.$executeRaw(Prisma.sql`
          UPDATE media_transcript_files
          SET status = ${retry ? "pending" : "failed"},
              failure_code = ${outcome.code},
              claim_token = NULL,
              output_id = NULL,
              lease_until = NULL,
              next_attempt_at = clock_timestamp() + INTERVAL '60 seconds',
              updated_at = clock_timestamp()
          WHERE ${fence}
        `);
          if (count === 1 && retry)
            await this.event(tx, claim.assetId, `retry:${claim.token}`, 60);
        }
        if (count !== 1) throw new Error("Transcription claim is stale");
        if (outcome.kind === "ready")
          await enqueueCuration(tx, claim, outcome.artifact);
      },
      { timeout: 10_000, maxWait: 5000 },
    );
  }

  private async event(
    tx: Prisma.TransactionClient,
    assetId: string,
    suffix: string,
    delaySeconds: number,
  ) {
    await tx.$executeRaw`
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
        'media:transcribe-file',
        'transcription',
        jsonb_build_object('assetId', ${assetId}::text),
        ${`transcription:${assetId}:${suffix}`},
        clock_timestamp() + ${delaySeconds} * INTERVAL '1 second'
      )
      ON CONFLICT (dedupe_key) DO NOTHING
    `;
  }
}
