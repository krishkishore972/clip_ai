import { randomUUID } from "node:crypto";
import { z } from "zod";
import { principalSchema, type Principal } from "../auth/schemas.js";
import { Prisma, type upload_sessions } from "../generated/prisma/client.js";
import { uploadIdSchema } from "./schemas.js";
import {
  InvalidUploadSession,
  UploadSessionStoreUnavailable,
} from "./session-store.js";

export interface UploadClaimDatabase {
  $queryRaw(query: Prisma.Sql): Promise<upload_sessions[]>;
}

type Operation = "completing" | "aborting";
const claimTokenSchema = z.uuid();

function identity(principal: Principal, uploadId: unknown) {
  const owner = principalSchema.safeParse(principal);
  const id = uploadIdSchema.safeParse(uploadId);
  if (!owner.success || !id.success) throw new InvalidUploadSession();
  return { userId: owner.data.userId, id: id.data };
}

export class UploadSessionClaimStore {
  // Also accepts a Prisma transaction client. Completion finalization MUST use
  // the same transaction as asset/outbox persistence in the future service.
  constructor(private readonly database: UploadClaimDatabase) {}

  claimCompletion(principal: Principal, uploadId: unknown) {
    return this.claim(principal, uploadId, "completing");
  }

  claimAbort(principal: Principal, uploadId: unknown) {
    return this.claim(principal, uploadId, "aborting");
  }

  private async claim(
    principal: Principal,
    uploadId: unknown,
    operation: Operation,
  ): Promise<upload_sessions | null> {
    const owner = identity(principal, uploadId);
    const token = randomUUID();
    try {
      const rows = await this.database.$queryRaw(Prisma.sql`
        UPDATE upload_sessions
        SET status = ${operation},
            claim_token = ${token},
            lease_until = clock_timestamp() + INTERVAL '5 minutes',
            updated_at = clock_timestamp()
        WHERE id = ${owner.id}
          AND user_id = ${owner.userId}
          AND (
            (
              status = 'uploading'
              AND (
                ${operation} = 'aborting'
                OR expires_at > clock_timestamp()
              )
            )
            OR (
              status = ${operation}
              AND lease_until <= clock_timestamp()
            )
          )
        RETURNING *
      `);
      // No read-then-write: PostgreSQL rechecks the conditional update after
      // competing row locks. A miss is not evidence that the upload exists.
      return rows[0] ?? null;
    } catch {
      throw new UploadSessionStoreUnavailable();
    }
  }

  finishCompletion(
    principal: Principal,
    uploadId: unknown,
    claimToken: unknown,
  ) {
    return this.finish(principal, uploadId, claimToken, "completing");
  }

  finishAbort(principal: Principal, uploadId: unknown, claimToken: unknown) {
    return this.finish(principal, uploadId, claimToken, "aborting");
  }

  private async finish(
    principal: Principal,
    uploadId: unknown,
    claimToken: unknown,
    operation: Operation,
  ): Promise<upload_sessions | null> {
    const owner = identity(principal, uploadId);
    const token = claimTokenSchema.safeParse(claimToken);
    if (!token.success) throw new InvalidUploadSession();
    const terminal = operation === "completing" ? "completed" : "aborted";
    try {
      const rows = await this.database.$queryRaw(Prisma.sql`
        UPDATE upload_sessions
        SET status = ${terminal},
            claim_token = NULL,
            lease_until = NULL,
            completed_at = CASE
              WHEN ${terminal} = 'completed' THEN clock_timestamp()
              ELSE NULL
            END,
            updated_at = clock_timestamp()
        WHERE id = ${owner.id}
          AND user_id = ${owner.userId}
          AND status = ${operation}
          AND claim_token = ${token.data}
          AND lease_until > clock_timestamp()
        RETURNING *
      `);
      return rows[0] ?? null;
    } catch {
      throw new UploadSessionStoreUnavailable();
    }
  }
}
