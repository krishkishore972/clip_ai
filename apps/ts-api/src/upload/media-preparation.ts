import type { Principal } from "../auth/schemas.js";
import { principalSchema } from "../auth/schemas.js";
import type { PrismaClient } from "../generated/prisma/client.js";
import {
  mediaPreparationStatusResponseSchema,
  type MediaPreparationStatusResponse,
} from "./contracts.js";
import { UploadError } from "./errors.js";
import { uploadIdSchema } from "./schemas.js";

const SAFE_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

// Only ever surface a code the client can render. A ready row cannot carry one
// (database CHECK), and a failed row must not hide behind an unknown value.
function safeFailureCode(status: string, code: string | null): string | null {
  if (status === "ready") return null;
  if (code !== null && SAFE_CODE.test(code)) return code;
  return status === "failed" ? "PREPARATION_FAILED" : null;
}

// Read-only, owner-scoped view of audio preparation. It never creates a
// preparation row, enqueues work, or returns bucket/key/hash storage identity.
export class MediaPreparationReader {
  constructor(private readonly database: Pick<PrismaClient, "media_assets">) {}

  async read(
    principal: Principal,
    id: string,
  ): Promise<MediaPreparationStatusResponse> {
    if (
      !principalSchema.safeParse(principal).success ||
      !uploadIdSchema.safeParse(id).success
    ) {
      throw new UploadError("invalid_upload");
    }
    const row = await this.database.media_assets
      .findFirst({
        where: { id, user_id: principal.userId },
        select: {
          id: true,
          updated_at: true,
          media_preparations: {
            select: {
              status: true,
              attempts: true,
              failure_code: true,
              updated_at: true,
              prepared_at: true,
            },
          },
        },
      })
      .catch(() => {
        throw new UploadError("upload_unavailable");
      });
    if (!row) throw new UploadError("upload_not_found");

    const preparation = row.media_preparations;
    const parsed = mediaPreparationStatusResponseSchema.safeParse(
      preparation
        ? {
            assetId: row.id,
            status: preparation.status,
            attempts: preparation.attempts,
            failureCode: safeFailureCode(
              preparation.status,
              preparation.failure_code,
            ),
            updatedAt: preparation.updated_at.toISOString(),
            preparedAt: preparation.prepared_at?.toISOString() ?? null,
          }
        : {
            assetId: row.id,
            status: "not_prepared",
            attempts: 0,
            failureCode: null,
            updatedAt: row.updated_at.toISOString(),
            preparedAt: null,
          },
    );
    if (!parsed.success) throw new UploadError("upload_unavailable");
    return parsed.data;
  }
}
