import { randomBytes } from "node:crypto";
import type { Principal } from "../auth/schemas.js";
import {
  Prisma,
  type PrismaClient,
  type upload_sessions,
} from "../generated/prisma/client.js";
import { UploadSessionClaimStore } from "./claim-store.js";
import { UploadError } from "./errors.js";
import type { CompletedUploadRecorder } from "./service.js";
import { UploadSessionStoreUnavailable } from "./session-store.js";

export class UploadCompletionStore implements CompletedUploadRecorder {
  constructor(private readonly database: Pick<PrismaClient, "$transaction">) {}

  async finish(
    principal: Principal,
    claim: upload_sessions,
  ): Promise<upload_sessions> {
    try {
      return await this.database.$transaction(
        async (tx) => {
          await tx.$executeRaw`SET LOCAL statement_timeout = '5s'`;
          await tx.$executeRaw`SET LOCAL lock_timeout = '5s'`;
          const assets = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
          INSERT INTO media_assets (
            id,
            user_id,
            storage_bucket,
            storage_key,
            original_filename,
            declared_content_type,
            size_bytes
          )
          VALUES (
            ${claim.id},
            ${principal.userId},
            ${claim.storage_bucket},
            ${claim.storage_key},
            ${claim.original_filename},
            ${claim.declared_content_type},
            ${claim.size_bytes}
          )
          ON CONFLICT (id) DO UPDATE
          SET id = EXCLUDED.id
          WHERE media_assets.user_id = EXCLUDED.user_id
            AND media_assets.storage_bucket = EXCLUDED.storage_bucket
            AND media_assets.storage_key = EXCLUDED.storage_key
            AND media_assets.original_filename = EXCLUDED.original_filename
            AND media_assets.declared_content_type = EXCLUDED.declared_content_type
            AND media_assets.size_bytes = EXCLUDED.size_bytes
          RETURNING id
        `);
          if (assets.length !== 1) throw new UploadError("upload_conflict");
          const preferences = await tx.$queryRaw<
            { asset_id: string }[]
          >(Prisma.sql`
          INSERT INTO media_curation_jobs (
            asset_id,
            candidate_count,
            min_duration_ms,
            max_duration_ms,
            prompt_version
          )
          VALUES (
            ${claim.id},
            ${claim.candidate_count},
            ${claim.min_duration_ms},
            ${claim.max_duration_ms},
            'v2'
          )
          ON CONFLICT (asset_id) DO UPDATE
          SET asset_id = EXCLUDED.asset_id
          WHERE media_curation_jobs.candidate_count = EXCLUDED.candidate_count
            AND media_curation_jobs.min_duration_ms = EXCLUDED.min_duration_ms
            AND media_curation_jobs.max_duration_ms = EXCLUDED.max_duration_ms
            AND media_curation_jobs.prompt_version = EXCLUDED.prompt_version
          RETURNING asset_id
        `);
          if (preferences.length !== 1)
            throw new UploadError("upload_conflict");
          const eventId = randomBytes(16).toString("hex");
          const dedupe = `validate:${claim.id}:initial`;
          const events = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
          INSERT INTO outbox_events (
            id,
            asset_id,
            task_type,
            queue_name,
            payload,
            dedupe_key
          )
          VALUES (
            ${eventId},
            ${claim.id},
            'media:validate',
            'validation',
            jsonb_build_object('assetId', ${claim.id}::text),
            ${dedupe}
          )
          ON CONFLICT (dedupe_key) DO UPDATE
          SET id = outbox_events.id
          WHERE outbox_events.asset_id = EXCLUDED.asset_id
            AND outbox_events.task_type = EXCLUDED.task_type
            AND outbox_events.queue_name = EXCLUDED.queue_name
            AND outbox_events.payload = EXCLUDED.payload
          RETURNING id
        `);
          if (events.length !== 1) throw new UploadError("upload_conflict");
          const completed = await new UploadSessionClaimStore(
            tx,
          ).finishCompletion(principal, claim.id, claim.claim_token);
          // Fencing is part of this transaction: never commit orphaned asset/job
          // writes if another attempt owns the claim or the lease expired.
          if (!completed) throw new UploadError("upload_conflict");
          return completed;
        },
        { maxWait: 5000, timeout: 10_000 },
      );
    } catch (error) {
      if (error instanceof UploadError) throw error;
      throw new UploadSessionStoreUnavailable();
    }
  }
}
