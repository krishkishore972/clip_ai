import { randomBytes } from "node:crypto";
import type { Principal } from "../auth/schemas.js";
import { principalSchema } from "../auth/schemas.js";
import type { UploadConfig } from "../config/upload.js";
import type { upload_sessions } from "../generated/prisma/client.js";
import type { UploadSessionClaimStore } from "./claim-store.js";
import {
  completeUploadRequestSchema,
  createUploadRequestSchema,
  signPartsRequestSchema,
  type UploadSessionResponse,
  type SignedPartsResponse,
} from "./contracts.js";
import { UploadError } from "./errors.js";
import { createUploadSessionSchema, uploadIdSchema } from "./schemas.js";
import type { UploadSessionStore } from "./session-store.js";
import {
  UploadStorageError,
  type S3UploadStorage,
  type StoragePart,
} from "./s3-storage.js";

export interface CompletedUploadRecorder {
  finish(
    principal: Principal,
    claim: upload_sessions,
  ): Promise<upload_sessions>;
}
type Sessions = Pick<UploadSessionStore, "create" | "findOwned">;
type Claims = Pick<
  UploadSessionClaimStore,
  "claimCompletion" | "claimAbort" | "finishAbort"
>;
type Storage = Pick<
  S3UploadStorage,
  "begin" | "signPart" | "listParts" | "complete" | "abort" | "head"
>;

export function publicSession(
  row: upload_sessions,
  parts: StoragePart[] | null = null,
): UploadSessionResponse {
  return {
    uploadId: row.id,
    status:
      row.status === "completed"
        ? "uploaded_unvalidated"
        : (row.status as Exclude<
            UploadSessionResponse["status"],
            "uploaded_unvalidated"
          >),
    partSizeBytes: row.part_size_bytes,
    partCount: Math.ceil(Number(row.size_bytes) / row.part_size_bytes),
    expiresAt: row.expires_at.toISOString(),
    uploadedParts: parts,
  };
}

export class UploadService {
  constructor(
    private readonly sessions: Sessions,
    private readonly claims: Claims,
    private readonly storage: Storage,
    private readonly recorder: CompletedUploadRecorder,
    private readonly config: UploadConfig,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private validateIdentity(principal: Principal, id?: unknown) {
    if (
      !principalSchema.safeParse(principal).success ||
      (id !== undefined && !uploadIdSchema.safeParse(id).success)
    ) {
      throw new UploadError("invalid_upload");
    }
  }

  private async owned(principal: Principal, id: string) {
    this.validateIdentity(principal, id);
    const row = await this.sessions.findOwned(principal, id);
    if (!row) throw new UploadError("upload_not_found");
    if (row.storage_bucket !== this.config.S3_BUCKET)
      throw new UploadError("upload_conflict");
    return row;
  }

  private active(row: upload_sessions) {
    if (
      row.status !== "uploading" ||
      row.expires_at.getTime() <= this.now().getTime()
    ) {
      throw new UploadError("upload_conflict");
    }
  }

  async create(principal: Principal, input: unknown, signal: AbortSignal) {
    this.validateIdentity(principal);
    if (
      input &&
      typeof input === "object" &&
      "sizeBytes" in input &&
      typeof input.sizeBytes === "number" &&
      input.sizeBytes > this.config.MAX_UPLOAD_BYTES
    ) {
      throw new UploadError("file_too_large");
    }
    const parsed = createUploadRequestSchema.safeParse(input);
    if (!parsed.success) throw new UploadError("invalid_upload");
    if (parsed.data.sizeBytes > this.config.MAX_UPLOAD_BYTES)
      throw new UploadError("file_too_large");
    const id = randomBytes(16).toString("hex");
    const extension = parsed.data.filename
      .slice(parsed.data.filename.lastIndexOf("."))
      .toLowerCase();
    const plan = {
      ...parsed.data,
      id,
      storageBucket: this.config.S3_BUCKET,
      storageKey: `uploads/${id}/source${extension}`,
      s3UploadId: "pending",
      partSizeBytes: this.config.PART_SIZE_BYTES,
      expiresAt: new Date(
        this.now().getTime() + this.config.UPLOAD_SESSION_TTL_SECONDS * 1000,
      ),
    };
    // Check extension/type and all internal invariants before any S3 mutation.
    if (!createUploadSessionSchema.safeParse(plan).success)
      throw new UploadError("invalid_upload");
    signal.throwIfAborted();
    const s3UploadId = await this.storage.begin(
      plan.storageKey,
      plan.contentType,
      signal,
    );
    try {
      signal.throwIfAborted();
      const row = await this.sessions.create(principal, {
        ...plan,
        s3UploadId,
      });
      return publicSession(row);
    } catch (error) {
      // A lost DB acknowledgement may have inserted the row; keep it recoverable
      // rather than risking an abort of a concurrently reconciled upload.
      let exists = true;
      try {
        exists = (await this.sessions.findOwned(principal, id)) !== null;
      } catch {
        /* uncertainty: keep it */
      }
      if (!exists) {
        try {
          await this.storage.abort(
            { key: plan.storageKey, s3UploadId },
            AbortSignal.timeout(5000),
          );
        } catch {
          /* lifecycle fallback */
        }
      }
      throw error;
    }
  }

  async get(principal: Principal, id: string, signal: AbortSignal) {
    const row = await this.owned(principal, id);
    const parts =
      row.status === "uploading"
        ? await this.storage.listParts(
            { key: row.storage_key, s3UploadId: row.s3_upload_id },
            signal,
          )
        : null;
    return publicSession(row, parts);
  }

  async signParts(
    principal: Principal,
    id: string,
    input: unknown,
    signal: AbortSignal,
  ): Promise<SignedPartsResponse> {
    const row = await this.owned(principal, id);
    this.active(row);
    const parsed = signPartsRequestSchema.safeParse(input);
    if (!parsed.success) throw new UploadError("invalid_upload");
    const numbers = parsed.data.partNumbers;
    const count = publicSession(row).partCount;
    if (
      new Set(numbers).size !== numbers.length ||
      numbers.some((number) => number > count)
    ) {
      throw new UploadError("invalid_upload");
    }
    const object = { key: row.storage_key, s3UploadId: row.s3_upload_id };
    await this.storage.listParts(object, signal);
    const parts: SignedPartsResponse["parts"] = [];
    for (const number of numbers) {
      const started = this.now();
      const ttl = Math.min(
        this.config.S3_PRESIGN_TTL_SECONDS,
        Math.floor((row.expires_at.getTime() - started.getTime()) / 1000),
      );
      if (ttl < 1) throw new UploadError("upload_conflict");
      const url = await this.storage.signPart(object, number, ttl, signal);
      // Signing can resolve credentials asynchronously. Do not deliver a URL
      // whose actual signing time may have pushed its lifetime past the session.
      const signedAt = new URL(url).searchParams.get("X-Amz-Date");
      const match = signedAt?.match(
        /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/,
      );
      if (!match) throw new UploadError("upload_unavailable");
      const signingTime = Date.UTC(
        Number(match[1]),
        Number(match[2]) - 1,
        Number(match[3]),
        Number(match[4]),
        Number(match[5]),
        Number(match[6]),
      );
      const expiresAt = new Date(signingTime + ttl * 1000);
      if (expiresAt > row.expires_at || expiresAt <= this.now())
        throw new UploadError("upload_conflict");
      const current = await this.owned(principal, id);
      this.active(current);
      parts.push({
        partNumber: number,
        url,
        headers: {},
        expiresAt: expiresAt.toISOString(),
      });
    }
    return { parts };
  }

  async complete(
    principal: Principal,
    id: string,
    input: unknown,
    signal: AbortSignal,
  ) {
    const row = await this.owned(principal, id);
    const parsed = completeUploadRequestSchema.safeParse(input);
    if (!parsed.success) throw new UploadError("invalid_upload");
    const count = publicSession(row).partCount;
    const requested = parsed.data.parts;
    if (
      requested.length !== count ||
      requested.some((part, index) => part.partNumber !== index + 1)
    ) {
      throw new UploadError("invalid_upload");
    }
    if (row.status === "completed") return publicSession(row);
    const claim = await this.claims.claimCompletion(principal, id);
    if (!claim) {
      const current = await this.owned(principal, id);
      if (current.status === "completed") return publicSession(current);
      throw new UploadError("upload_conflict");
    }
    const object = { key: claim.storage_key, s3UploadId: claim.s3_upload_id };
    // If a previous attempt completed S3 but lost the DB commit, the multipart
    // ID is gone. Head the immutable, server-selected key and reconcile below.
    let listed: StoragePart[] | null = null;
    try {
      listed = await this.storage.listParts(object, signal);
    } catch (error) {
      if (
        !(error instanceof UploadStorageError) ||
        error.code !== "upload_missing"
      )
        throw error;
    }
    if (listed) {
      if (
        listed.length !== count ||
        listed.some((part, index) => {
          const expectedSize = Math.min(
            claim.part_size_bytes,
            Number(claim.size_bytes) - index * claim.part_size_bytes,
          );
          return (
            part.partNumber !== index + 1 ||
            part.eTag !== requested[index]?.eTag ||
            part.sizeBytes !== expectedSize
          );
        })
      )
        throw new UploadError("upload_conflict");
      try {
        await this.storage.complete(object, requested, signal);
      } catch (error) {
        // Completion may have succeeded despite a transport error. Never replay
        // it blindly. An authoritative HEAD can establish the final object.
        if (!(error instanceof UploadStorageError)) throw error;
      }
    }
    const metadata = await this.storage.head(claim.storage_key, signal);
    if (
      BigInt(metadata.sizeBytes) !== claim.size_bytes ||
      metadata.contentType !== claim.declared_content_type
    ) {
      throw new UploadError("upload_conflict");
    }
    signal.throwIfAborted();
    return publicSession(await this.recorder.finish(principal, claim));
  }

  async abort(
    principal: Principal,
    id: string,
    signal: AbortSignal,
  ): Promise<void> {
    const row = await this.owned(principal, id);
    if (row.status === "aborted") return;
    const claim = await this.claims.claimAbort(principal, id);
    if (!claim) throw new UploadError("upload_conflict");
    const object = { key: claim.storage_key, s3UploadId: claim.s3_upload_id };
    await this.storage.abort(object, signal);
    // Abort acknowledgement alone need not mean in-flight parts have settled.
    try {
      await this.storage.listParts(object, signal);
      throw new UploadError("upload_unavailable");
    } catch (error) {
      if (
        !(error instanceof UploadStorageError) ||
        error.code !== "upload_missing"
      )
        throw error;
    }
    if (!(await this.claims.finishAbort(principal, id, claim.claim_token)))
      throw new UploadError("upload_conflict");
  }
}
