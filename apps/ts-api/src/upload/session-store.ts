import { principalSchema, type Principal } from "../auth/schemas.js";
import type { Prisma, upload_sessions } from "../generated/prisma/client.js";
import { createUploadSessionSchema, uploadIdSchema } from "./schemas.js";

// The real Prisma delegate satisfies this small interface; offline tests supply
// a recorder. No database client or connection is created during module import.
export interface UploadSessionDatabase {
  upload_sessions: {
    create(args: {
      data: Prisma.upload_sessionsUncheckedCreateInput;
    }): Promise<upload_sessions>;
    findFirst(args: {
      where: { id: string; user_id: string };
    }): Promise<upload_sessions | null>;
  };
}

export class InvalidUploadSession extends Error {
  constructor() {
    super("Invalid upload session.");
  }
}

export class UploadSessionStoreUnavailable extends Error {
  constructor() {
    super("Upload session storage is unavailable.");
  }
}

export class UploadSessionStore {
  constructor(
    private readonly database: UploadSessionDatabase,
    private readonly now: () => Date = () => new Date(),
  ) {}

  // Internal lookup, not a public response. Both predicates must be in the
  // query so missing and cross-owner sessions have the same result.
  // Expiry/state are intentionally not filtered: reconciliation needs them.
  async findOwned(
    principal: Principal,
    uploadId: unknown,
  ): Promise<upload_sessions | null> {
    const owner = principalSchema.safeParse(principal);
    const id = uploadIdSchema.safeParse(uploadId);
    if (!owner.success || !id.success) {
      throw new InvalidUploadSession();
    }

    try {
      return await this.database.upload_sessions.findFirst({
        where: { id: id.data, user_id: owner.data.userId },
      });
    } catch {
      throw new UploadSessionStoreUnavailable();
    }
  }

  // principal must come from Better Auth middleware, never from request JSON.
  // The returned row is internal: do not serialize S3 multipart IDs to clients.
  async create(principal: Principal, input: unknown): Promise<upload_sessions> {
    const owner = principalSchema.safeParse(principal);
    const parsed = createUploadSessionSchema.safeParse(input);
    const createdAt = this.now();
    if (
      !owner.success ||
      !parsed.success ||
      !Number.isFinite(createdAt.getTime()) ||
      parsed.data.expiresAt.getTime() <= createdAt.getTime()
    ) {
      throw new InvalidUploadSession();
    }

    const value = parsed.data;
    try {
      // Explicit field mapping prevents mass assignment of ownership, status,
      // timestamps or claims. Plain create rejects collisions, never reassigns
      // or overwrites an existing upload.
      return await this.database.upload_sessions.create({
        data: {
          id: value.id,
          user_id: owner.data.userId,
          storage_bucket: value.storageBucket,
          storage_key: value.storageKey,
          s3_upload_id: value.s3UploadId,
          original_filename: value.filename,
          declared_content_type: value.contentType,
          size_bytes: BigInt(value.sizeBytes),
          part_size_bytes: value.partSizeBytes,
          candidate_count: value.clipPreferences.candidateCount,
          min_duration_ms: BigInt(value.clipPreferences.minDurationMs),
          max_duration_ms: BigInt(value.clipPreferences.maxDurationMs),
          status: "uploading",
          claim_token: null,
          lease_until: null,
          expires_at: value.expiresAt,
          completed_at: null,
          created_at: createdAt,
          updated_at: createdAt,
        },
      });
    } catch {
      // Adapter errors may include SQL, connection credentials or user data.
      // Error mapping/reconciliation at the service boundary comes next.
      throw new UploadSessionStoreUnavailable();
    }
  }
}
