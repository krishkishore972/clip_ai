import { randomBytes } from "node:crypto";
import type { Prisma, PrismaClient } from "../generated/prisma/client.js";
import { z } from "zod";
import { mediaJobSchema } from "../lib/bullmq.js";
import {
  constraintsSchema,
  CURATION_TRANSCRIPT_MAX_WORDS,
  type Candidate,
} from "./contracts.js";

const snapshotSchema = z.object({
  assetId: z.string().regex(/^[a-f0-9]{32}$/),
  bucket: z.string().min(1),
  key: z.string().min(1).max(1024),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  sizeBytes: z.number().int().positive().max(16_777_216),
  wordCount: z.number().int().min(0).max(CURATION_TRANSCRIPT_MAX_WORDS),
  sourceDurationMs: z.number().int().positive().max(7_200_000),
  constraints: constraintsSchema,
});
export type CurationClaim = z.infer<typeof snapshotSchema> & {
  token: string;
  attempt: number;
};
export type CurationOutcome =
  | { kind: "ready"; candidates: Candidate[] }
  | { kind: "failed"; code: string; retryable: boolean };

export class CurationStore {
  constructor(private readonly db: Pick<PrismaClient, "$transaction">) {}

  async claim(assetId: string): Promise<CurationClaim | null> {
    mediaJobSchema.parse({ assetId });
    return this.db.$transaction(
      async (tx) => {
        await tx.$executeRaw`SET LOCAL statement_timeout = '5s'`;
        const rows = await tx.$queryRaw<
          {
            status: string;
            attempts: number;
            model: string;
            prompt_version: string;
            candidate_count: number;
            min_duration_ms: bigint;
            max_duration_ms: bigint;
            transcript_bucket: string | null;
            transcript_key: string | null;
            transcript_sha256: string | null;
            transcript_size_bytes: bigint | null;
            transcript_word_count: number | null;
            source_duration_ms: bigint | null;
            due: boolean;
          }[]
        >`
        SELECT
          j.*,
          (
            j.next_attempt_at <= clock_timestamp()
            AND (j.lease_until IS NULL OR j.lease_until <= clock_timestamp())
          ) AS due
        FROM media_curation_jobs AS j
        JOIN media_assets AS a ON a.id = j.asset_id
        WHERE j.asset_id = ${assetId}
          AND a.status = 'ready'
          AND a.user_id IS NOT NULL
        FOR UPDATE OF j
      `;
        const row = rows[0];
        if (
          !row ||
          !row.due ||
          !row.transcript_sha256 ||
          !["pending", "running"].includes(row.status)
        )
          return null;
        const code =
          row.attempts >= 2
            ? "CURATION_ATTEMPTS_EXHAUSTED"
            : row.model !== "openai/gpt-oss-120b" || row.prompt_version !== "v2"
              ? "CURATION_CONFIG_MISMATCH"
              : undefined;
        if (code) {
          await tx.$executeRaw`
          UPDATE media_curation_jobs
          SET status = 'failed',
              failure_code = ${code},
              claim_token = NULL,
              lease_until = NULL,
              completed_at = clock_timestamp(),
              updated_at = clock_timestamp()
          WHERE asset_id = ${assetId}
        `;
          return null;
        }
        const snapshot = snapshotSchema.parse({
          assetId,
          bucket: row.transcript_bucket,
          key: row.transcript_key,
          sha256: row.transcript_sha256,
          sizeBytes: Number(row.transcript_size_bytes),
          wordCount: row.transcript_word_count,
          sourceDurationMs: Number(row.source_duration_ms),
          constraints: {
            candidateCount: row.candidate_count,
            minDurationMs: Number(row.min_duration_ms),
            maxDurationMs: Number(row.max_duration_ms),
          },
        });
        const token = randomBytes(16).toString("hex");
        await tx.$executeRaw`
        UPDATE media_curation_jobs
        SET status = 'running',
            attempts = attempts + 1,
            failure_code = NULL,
            claim_token = ${token},
            lease_until = clock_timestamp() + INTERVAL '121 minutes',
            started_at = COALESCE(started_at, clock_timestamp()),
            updated_at = clock_timestamp()
        WHERE asset_id = ${assetId}
      `;
        await this.event(tx, assetId, `lease:${token}`, 121 * 60);
        return { ...snapshot, token, attempt: row.attempts + 1 };
      },
      { maxWait: 5000, timeout: 10_000 },
    );
  }

  async finish(claim: CurationClaim, outcome: CurationOutcome): Promise<void> {
    if (
      outcome.kind === "failed" &&
      !/^[A-Z][A-Z0-9_]{0,63}$/.test(outcome.code)
    )
      throw new Error("Invalid curation failure code");
    if (outcome.kind === "ready")
      this.validateFinish(claim, outcome.candidates);
    await this.db.$transaction(
      async (tx) => {
        await tx.$executeRaw`SET LOCAL statement_timeout = '5s'`;
        const retry =
          outcome.kind === "failed" && outcome.retryable && claim.attempt < 2;
        const count = await tx.$executeRaw`
        UPDATE media_curation_jobs
        SET status = ${outcome.kind === "ready" ? "ready" : retry ? "pending" : "failed"},
            failure_code = ${outcome.kind === "failed" ? outcome.code : null},
            claim_token = NULL,
            lease_until = NULL,
            completed_at = CASE WHEN ${retry} THEN NULL ELSE clock_timestamp() END,
            next_attempt_at = clock_timestamp() + INTERVAL '60 seconds',
            updated_at = clock_timestamp()
        WHERE asset_id = ${claim.assetId}
          AND status = 'running'
          AND claim_token = ${claim.token}
          AND transcript_sha256 = ${claim.sha256}
          AND lease_until > clock_timestamp()
      `;
        if (count !== 1) throw new Error("Curation claim is stale");
        if (outcome.kind === "ready") {
          for (const [index, candidate] of outcome.candidates.entries()) {
            await tx.$executeRaw`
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
              ${randomBytes(16).toString("hex")},
              ${claim.assetId},
              ${index},
              ${candidate.startWordIndex},
              ${candidate.endWordIndexExclusive},
              ${candidate.startMs},
              ${candidate.endMs},
              ${candidate.title},
              ${candidate.hook},
              ${candidate.reason}
            )
          `;
          }
        } else if (retry) {
          await this.event(tx, claim.assetId, `retry:${claim.token}`, 60);
        }
      },
      { maxWait: 5000, timeout: 10_000 },
    );
  }

  private validateFinish(claim: CurationClaim, candidates: Candidate[]) {
    if (candidates.length > claim.constraints.candidateCount)
      throw new Error("Invalid curation candidate count");
    const ranges = new Set<string>();
    for (const candidate of candidates) {
      const range = `${candidate.startWordIndex}:${candidate.endWordIndexExclusive}`;
      const duration = candidate.endMs - candidate.startMs;
      if (
        ![
          candidate.startWordIndex,
          candidate.endWordIndexExclusive,
          candidate.startMs,
          candidate.endMs,
        ].every(Number.isSafeInteger) ||
        candidate.startWordIndex < 0 ||
        candidate.endWordIndexExclusive <= candidate.startWordIndex ||
        candidate.endWordIndexExclusive > claim.wordCount ||
        candidate.startMs < 0 ||
        candidate.endMs > claim.sourceDurationMs ||
        duration < claim.constraints.minDurationMs ||
        duration > claim.constraints.maxDurationMs ||
        ranges.has(range)
      )
        throw new Error("Invalid curation candidate bounds");
      ranges.add(range);
    }
  }

  private async event(
    tx: Prisma.TransactionClient,
    assetId: string,
    suffix: string,
    seconds: number,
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
        'media:curate',
        'curation',
        jsonb_build_object('assetId', ${assetId}::text),
        ${`curation:${assetId}:${suffix}`},
        clock_timestamp() + ${seconds} * INTERVAL '1 second'
      )
      ON CONFLICT (dedupe_key) DO NOTHING
    `;
  }
}
