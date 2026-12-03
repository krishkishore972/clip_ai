import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  HeadObjectCommand,
  UploadPartCommand,
  paginateListParts,
  type S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { z } from "zod";

const partSchema = z.object({
  PartNumber: z.number().int().min(1).max(10_000),
  ETag: z
    .string()
    .min(1)
    .max(1024)
    .regex(/^[^\u0000-\u001f\u007f]+$/),
  Size: z
    .number()
    .int()
    .min(0)
    .max(5 * 1024 ** 3),
});
const completionPartSchema = partSchema.pick({ PartNumber: true, ETag: true });

export type StoragePart = {
  partNumber: number;
  eTag: string;
  sizeBytes: number;
};
export type CompletionPart = Pick<StoragePart, "partNumber" | "eTag">;
export type MultipartObject = { key: string; s3UploadId: string };
export type ObjectMetadata = { sizeBytes: number; contentType: string };

export class UploadStorageError extends Error {
  constructor(
    readonly code:
      | "unavailable"
      | "upload_missing"
      | "object_missing"
      | "invalid"
      | "conflict",
  ) {
    super(`Upload storage: ${code}.`);
  }
}

function errorName(error: unknown): string | undefined {
  if (
    error &&
    typeof error === "object" &&
    "name" in error &&
    typeof error.name === "string"
  ) {
    return error.name;
  }
}

// Internal adapter: keys/IDs come from server-owned rows, never public JSON.
// All data bytes travel from Expo to S3, not through this class.
export class S3UploadStorage {
  constructor(
    private readonly client: S3Client,
    private readonly bucket: string,
    private readonly timeoutMs = 30_000,
  ) {
    if (
      !bucket.trim() ||
      !Number.isInteger(timeoutMs) ||
      timeoutMs < 1 ||
      timeoutMs > 30_000
    ) {
      throw new UploadStorageError("invalid");
    }
  }

  private async run<T>(
    signal: AbortSignal,
    operation: (bounded: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const controller = new AbortController();
    const bounded = AbortSignal.any([signal, controller.signal]);
    let onAbort: () => void = () => {};
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(new UploadStorageError("unavailable"));
      bounded.addEventListener("abort", onAbort, { once: true });
    });
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      bounded.throwIfAborted();
      return await Promise.race([operation(bounded), aborted]);
    } catch (error) {
      if (error instanceof UploadStorageError) throw error;
      const name = errorName(error);
      if (name === "NoSuchUpload")
        throw new UploadStorageError("upload_missing");
      if (name === "NotFound" || name === "NoSuchKey")
        throw new UploadStorageError("object_missing");
      if (
        name === "PreconditionFailed" ||
        name === "ConditionalRequestConflict"
      )
        throw new UploadStorageError("conflict");
      // AccessDenied/403, timeouts and transport errors are never "missing".
      throw new UploadStorageError("unavailable");
    } finally {
      clearTimeout(timer);
      bounded.removeEventListener("abort", onAbort);
    }
  }

  begin(
    key: string,
    contentType: string,
    signal: AbortSignal,
  ): Promise<string> {
    return this.run(signal, async (bounded) => {
      const result = await this.client.send(
        new CreateMultipartUploadCommand({
          Bucket: this.bucket,
          Key: key,
          ContentType: contentType,
        }),
        { abortSignal: bounded },
      );
      if (!result.UploadId) throw new UploadStorageError("unavailable");
      return result.UploadId;
    });
  }

  signPart(
    object: MultipartObject,
    partNumber: number,
    expiresIn: number,
    signal: AbortSignal,
  ): Promise<string> {
    if (
      !Number.isInteger(partNumber) ||
      partNumber < 1 ||
      partNumber > 10_000 ||
      !Number.isInteger(expiresIn) ||
      expiresIn < 1 ||
      expiresIn > 604_800
    )
      throw new UploadStorageError("invalid");
    return this.run(signal, async () =>
      getSignedUrl(
        this.client,
        new UploadPartCommand({
          Bucket: this.bucket,
          Key: object.key,
          UploadId: object.s3UploadId,
          PartNumber: partNumber,
        }),
        { expiresIn },
      ),
    );
  }

  listParts(
    object: MultipartObject,
    signal: AbortSignal,
  ): Promise<StoragePart[]> {
    return this.run(signal, async (bounded) => {
      const parts: StoragePart[] = [];
      let marker = 0;
      let previousNumber = 0;
      for await (const page of paginateListParts(
        { client: this.client, pageSize: 1000, stopOnSameToken: true },
        { Bucket: this.bucket, Key: object.key, UploadId: object.s3UploadId },
        { abortSignal: bounded },
      )) {
        for (const raw of page.Parts ?? []) {
          const parsed = partSchema.safeParse(raw);
          if (
            !parsed.success ||
            parsed.data.PartNumber <= previousNumber ||
            parts.length >= 10_000
          ) {
            throw new UploadStorageError("unavailable");
          }
          previousNumber = parsed.data.PartNumber;
          parts.push({
            partNumber: parsed.data.PartNumber,
            eTag: parsed.data.ETag,
            sizeBytes: parsed.data.Size,
          });
        }
        // S3 can return a continuation marker even on the final page. The SDK
        // paginator follows that marker, so explicitly honor IsTruncated first.
        if (page.IsTruncated === false) break;
        if (page.IsTruncated !== true) {
          throw new UploadStorageError("unavailable");
        }
        const next = Number(page.NextPartNumberMarker);
        if (!Number.isInteger(next) || next <= marker || next > 10_000) {
          throw new UploadStorageError("unavailable");
        }
        marker = next;
      }
      return parts;
    });
  }

  complete(
    object: MultipartObject,
    parts: CompletionPart[],
    signal: AbortSignal,
  ): Promise<void> {
    if (parts.length === 0 || parts.length > 10_000)
      throw new UploadStorageError("invalid");
    let previousNumber = 0;
    const completed = parts.map((part) => {
      const parsed = completionPartSchema.safeParse({
        PartNumber: part.partNumber,
        ETag: part.eTag,
      });
      if (!parsed.success || parsed.data.PartNumber <= previousNumber) {
        throw new UploadStorageError("invalid");
      }
      previousNumber = parsed.data.PartNumber;
      return parsed.data;
    });
    return this.run(signal, async (bounded) => {
      await this.client.send(
        new CompleteMultipartUploadCommand({
          Bucket: this.bucket,
          Key: object.key,
          UploadId: object.s3UploadId,
          // Originals are immutable: completion must not overwrite a key.
          IfNoneMatch: "*",
          MultipartUpload: { Parts: completed },
        }),
        { abortSignal: bounded },
      );
    });
  }

  async abort(object: MultipartObject, signal: AbortSignal): Promise<void> {
    try {
      await this.run(signal, async (bounded) => {
        await this.client.send(
          new AbortMultipartUploadCommand({
            Bucket: this.bucket,
            Key: object.key,
            UploadId: object.s3UploadId,
          }),
          { abortSignal: bounded },
        );
      });
    } catch (error) {
      if (
        !(error instanceof UploadStorageError) ||
        error.code !== "upload_missing"
      )
        throw error;
    }
  }

  head(key: string, signal: AbortSignal): Promise<ObjectMetadata> {
    return this.run(signal, async (bounded) => {
      const result = await this.client.send(
        new HeadObjectCommand({
          Bucket: this.bucket,
          Key: key,
        }),
        { abortSignal: bounded },
      );
      if (
        !Number.isSafeInteger(result.ContentLength) ||
        result.ContentLength! < 0 ||
        !result.ContentType
      )
        throw new UploadStorageError("unavailable");
      return {
        sizeBytes: result.ContentLength!,
        contentType: result.ContentType,
      };
    });
  }
}
