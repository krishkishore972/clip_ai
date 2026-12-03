import type { Principal } from "../auth/schemas.js";
import { principalSchema } from "../auth/schemas.js";
import type { PrismaClient } from "../generated/prisma/client.js";
import {
  mediaStatusResponseSchema,
  type MediaStatusResponse,
} from "./contracts.js";
import { UploadError } from "./errors.js";
import { uploadIdSchema } from "./schemas.js";

export class MediaStatusReader {
  constructor(private readonly database: Pick<PrismaClient, "media_assets">) {}

  async read(principal: Principal, id: string): Promise<MediaStatusResponse> {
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
          status: true,
          validation_attempts: true,
          failure_code: true,
          updated_at: true,
          validated_at: true,
        },
      })
      .catch(() => {
        throw new UploadError("upload_unavailable");
      });
    if (!row) throw new UploadError("upload_not_found");
    const parsed = mediaStatusResponseSchema.safeParse({
      assetId: row.id,
      status: row.status,
      attempts: row.validation_attempts,
      maxAttempts: 2,
      failureCode: row.failure_code,
      updatedAt: row.updated_at.toISOString(),
      validatedAt: row.validated_at?.toISOString() ?? null,
    });
    if (!parsed.success) throw new UploadError("upload_unavailable");
    return parsed.data;
  }
}
