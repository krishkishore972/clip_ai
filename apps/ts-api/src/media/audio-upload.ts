import {
  HeadObjectCommand,
  PutObjectCommand,
  type S3Client,
} from "@aws-sdk/client-s3";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat } from "node:fs/promises";
import { z } from "zod";

// Keep this aligned with the media_preparations CHECK constraint.
export const AUDIO_ARTIFACT_MAX_BYTES = 240_000_000;
export const AUDIO_ARTIFACT_CONTENT_TYPE = "audio/wav";

const idSchema = z.string().regex(/^[a-f0-9]{32}$/);
const hashSchema = z.string().regex(/^[a-f0-9]{64}$/);
const keySchema = z
  .string()
  .min(1)
  .max(1024)
  .refine((key) => !key.includes("\0"))
  .refine((key) =>
    /^uploads\/[a-f0-9]{32}\/derived\/v1\/[a-f0-9]{32}\/audio\.wav$/.test(key),
  );
const optionsSchema = z.strictObject({
  sizeBytes: z.number().int().positive().max(AUDIO_ARTIFACT_MAX_BYTES),
  sha256: hashSchema,
  key: keySchema,
});
const uploaderOptionsSchema = z.strictObject({
  bucket: z.string().trim().min(1),
  timeoutMs: z
    .number()
    .int()
    .min(1)
    .max(10 * 60_000)
    .default(10 * 60_000),
});

export type AudioArtifactFailureCode =
  | "AUDIO_ARTIFACT_INVALID"
  | "AUDIO_ARTIFACT_LOCAL"
  | "AUDIO_ARTIFACT_TIMEOUT"
  | "AUDIO_ARTIFACT_CANCELED"
  | "AUDIO_ARTIFACT_UNAVAILABLE"
  | "AUDIO_ARTIFACT_VERIFY";

export class AudioArtifactFailure extends Error {
  constructor(public readonly code: AudioArtifactFailureCode) {
    super(code);
    this.name = "AudioArtifactFailure";
  }
}

export interface UploadedAudioArtifact {
  bucket: string;
  key: string;
  sha256: string;
  sizeBytes: number;
  contentType: typeof AUDIO_ARTIFACT_CONTENT_TYPE;
}

// Derived keys are constructed from server-owned IDs only. Never accept a key
// from a job payload or client request.
export function createAudioDerivativeKey(
  assetId: string,
  outputId: string,
): string {
  if (!idSchema.safeParse(assetId).success) invalid();
  if (!idSchema.safeParse(outputId).success) invalid();
  return `uploads/${assetId}/derived/v1/${outputId}/audio.wav`;
}

function invalid(): never {
  throw new AudioArtifactFailure("AUDIO_ARTIFACT_INVALID");
}

// Stream the already-private local file; never load the whole WAV into memory.
export async function hashLocalFile(
  path: string,
  expectedSize: number,
  signal?: AbortSignal,
): Promise<string> {
  if (
    !path ||
    path.includes("\0") ||
    !Number.isSafeInteger(expectedSize) ||
    expectedSize <= 0 ||
    expectedSize > AUDIO_ARTIFACT_MAX_BYTES
  ) {
    invalid();
  }
  if (signal?.aborted)
    throw new AudioArtifactFailure("AUDIO_ARTIFACT_CANCELED");

  let info;
  try {
    info = await lstat(path);
  } catch {
    throw new AudioArtifactFailure("AUDIO_ARTIFACT_LOCAL");
  }
  if (!info.isFile() || info.size !== expectedSize) {
    throw new AudioArtifactFailure("AUDIO_ARTIFACT_INVALID");
  }

  const hash = createHash("sha256");
  const stream = createReadStream(path, { highWaterMark: 1024 * 1024 });
  let bytes = 0;
  const onAbort = () =>
    stream.destroy(new AudioArtifactFailure("AUDIO_ARTIFACT_CANCELED"));
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    for await (const chunk of stream) {
      bytes += chunk.length;
      if (bytes > expectedSize) {
        stream.destroy();
        throw new AudioArtifactFailure("AUDIO_ARTIFACT_INVALID");
      }
      hash.update(chunk);
    }
  } catch (error) {
    if (error instanceof AudioArtifactFailure) throw error;
    throw new AudioArtifactFailure(
      signal?.aborted ? "AUDIO_ARTIFACT_CANCELED" : "AUDIO_ARTIFACT_LOCAL",
    );
  } finally {
    signal?.removeEventListener("abort", onAbort);
    stream.destroy();
  }
  if (bytes !== expectedSize) {
    throw new AudioArtifactFailure("AUDIO_ARTIFACT_INVALID");
  }
  return hash.digest("hex");
}

export class S3AudioUploader {
  private readonly options: z.output<typeof uploaderOptionsSchema>;

  constructor(
    private readonly client: S3Client,
    options: z.input<typeof uploaderOptionsSchema>,
  ) {
    const parsed = uploaderOptionsSchema.safeParse(options);
    if (!parsed.success) invalid();
    this.options = parsed.data;
  }

  async upload(
    path: string,
    input: unknown,
    signal?: AbortSignal,
  ): Promise<UploadedAudioArtifact> {
    const parsed = optionsSchema.safeParse(input);
    if (!parsed.success || !path || path.includes("\0")) invalid();
    const artifact = parsed.data;
    if (signal?.aborted)
      throw new AudioArtifactFailure("AUDIO_ARTIFACT_CANCELED");

    let info;
    try {
      info = await lstat(path);
    } catch {
      throw new AudioArtifactFailure("AUDIO_ARTIFACT_LOCAL");
    }
    if (!info.isFile() || info.size !== artifact.sizeBytes) {
      throw new AudioArtifactFailure("AUDIO_ARTIFACT_INVALID");
    }

    const controller = new AbortController();
    const bounded = signal
      ? AbortSignal.any([signal, controller.signal])
      : controller.signal;
    const abortError = () =>
      new AudioArtifactFailure(
        signal?.aborted ? "AUDIO_ARTIFACT_CANCELED" : "AUDIO_ARTIFACT_TIMEOUT",
      );
    const timer = setTimeout(() => controller.abort(), this.options.timeoutMs);
    const stream = createReadStream(path, { highWaterMark: 1024 * 1024 });
    const onAbort = () => stream.destroy();
    bounded.addEventListener("abort", onAbort, { once: true });
    let onAbortOuter: () => void = () => {};
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbortOuter = () => reject(abortError());
      bounded.addEventListener("abort", onAbortOuter, { once: true });
    });
    // Observe the rejection even when local validation fails before sending.
    void aborted.catch(() => {});
    try {
      if (bounded.aborted) throw abortError();
      const checksum = Buffer.from(artifact.sha256, "hex").toString("base64");
      await Promise.race([
        this.client.send(
          new PutObjectCommand({
            Bucket: this.options.bucket,
            Key: artifact.key,
            Body: stream,
            ContentLength: artifact.sizeBytes,
            ContentType: AUDIO_ARTIFACT_CONTENT_TYPE,
            ChecksumSHA256: checksum,
            Metadata: { sha256: artifact.sha256 },
          }),
          { abortSignal: bounded },
        ),
        aborted,
      ]);
      if (bounded.aborted) throw abortError();

      const head = await Promise.race([
        this.client.send(
          new HeadObjectCommand({
            Bucket: this.options.bucket,
            Key: artifact.key,
          }),
          { abortSignal: bounded },
        ),
        aborted,
      ]);
      if (
        head.ContentLength !== artifact.sizeBytes ||
        head.ContentType !== AUDIO_ARTIFACT_CONTENT_TYPE ||
        head.Metadata?.sha256 !== artifact.sha256 ||
        (head.ChecksumSHA256 !== undefined && head.ChecksumSHA256 !== checksum)
      ) {
        throw new AudioArtifactFailure("AUDIO_ARTIFACT_VERIFY");
      }
      return {
        bucket: this.options.bucket,
        key: artifact.key,
        sha256: artifact.sha256,
        sizeBytes: artifact.sizeBytes,
        contentType: AUDIO_ARTIFACT_CONTENT_TYPE,
      };
    } catch (error) {
      if (error instanceof AudioArtifactFailure) throw error;
      if (bounded.aborted) throw abortError();
      throw new AudioArtifactFailure("AUDIO_ARTIFACT_UNAVAILABLE");
    } finally {
      clearTimeout(timer);
      bounded.removeEventListener("abort", onAbort);
      bounded.removeEventListener("abort", onAbortOuter);
      stream.destroy();
    }
  }
}
