import { randomBytes } from "node:crypto";
import type { Prisma } from "../generated/prisma/client.js";
import type {
  TranscriptArtifact,
  TranscriptClaim,
} from "../transcription/store.js";
import { CURATION_TRANSCRIPT_MAX_WORDS } from "./contracts.js";

// Called only inside the fenced transcript-ready transaction. Missing preferences
// are not invented for historical assets; normal upload completion creates them.
export async function enqueueCuration(
  tx: Prisma.TransactionClient,
  claim: TranscriptClaim,
  artifact: TranscriptArtifact,
) {
  const rows = await tx.$queryRaw<
    {
      status: string;
      transcript_bucket: string | null;
      transcript_key: string | null;
      transcript_sha256: string | null;
      transcript_size_bytes: bigint | null;
      transcript_word_count: number | null;
      source_duration_ms: bigint | null;
    }[]
  >`
    SELECT
      status,
      transcript_bucket,
      transcript_key,
      transcript_sha256,
      transcript_size_bytes,
      transcript_word_count,
      source_duration_ms
    FROM media_curation_jobs
    WHERE asset_id = ${claim.assetId}
    FOR UPDATE
  `;
  const job = rows[0];
  if (!job || job.status !== "pending") return;
  if (
    job.transcript_sha256 &&
    (job.transcript_sha256 !== artifact.sha256 ||
      job.transcript_bucket !== claim.bucket ||
      job.transcript_key !== artifact.key ||
      job.transcript_size_bytes !== BigInt(artifact.sizeBytes) ||
      job.transcript_word_count !== artifact.wordCount ||
      job.source_duration_ms !== BigInt(claim.sourceDurationMs))
  )
    throw new Error("Curation transcript binding conflict");
  if (artifact.wordCount > CURATION_TRANSCRIPT_MAX_WORDS) {
    await tx.$executeRaw`
      UPDATE media_curation_jobs
      SET status = 'failed',
          failure_code = 'CURATION_INPUT_TOO_LARGE',
          completed_at = clock_timestamp(),
          updated_at = clock_timestamp()
      WHERE asset_id = ${claim.assetId}
    `;
    return;
  }
  await tx.$executeRaw`
    UPDATE media_curation_jobs
    SET transcript_bucket = ${claim.bucket},
        transcript_key = ${artifact.key},
        transcript_sha256 = ${artifact.sha256},
        transcript_size_bytes = ${artifact.sizeBytes},
        transcript_word_count = ${artifact.wordCount},
        source_duration_ms = ${claim.sourceDurationMs},
        next_attempt_at = clock_timestamp(),
        updated_at = clock_timestamp()
    WHERE asset_id = ${claim.assetId}
  `;
  await tx.$executeRaw`
    INSERT INTO outbox_events (
      id,
      asset_id,
      task_type,
      queue_name,
      payload,
      dedupe_key
    )
    VALUES (
      ${randomBytes(16).toString("hex")},
      ${claim.assetId},
      'media:curate',
      'curation',
      jsonb_build_object('assetId', ${claim.assetId}::text),
      ${`curation:${claim.assetId}:${artifact.sha256}:initial`}
    )
    ON CONFLICT (dedupe_key) DO NOTHING
  `;
}
