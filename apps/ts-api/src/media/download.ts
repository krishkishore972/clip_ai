import {
  GetObjectCommand,
  type S3Client,
  type GetObjectCommandOutput,
} from "@aws-sdk/client-s3";
import { createWriteStream } from "node:fs";
import { chmod, mkdtemp, realpath, rm } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import { MEDIA_LIMITS } from "./validation-policy.js";

const sourceSchema = z.strictObject({
  bucket: z.string().min(1),
  key: z
    .string()
    .min(1)
    .refine((key) => Buffer.byteLength(key, "utf8") <= 1024),
  sizeBytes: z.number().int().positive().max(MEDIA_LIMITS.maxFileBytes),
});
export type DownloadSource = z.infer<typeof sourceSchema>;

const optionsSchema = z.strictObject({
  bucket: z.string().trim().min(1),
  tempRoot: z.string().min(1).refine(isAbsolute),
  timeoutMs: z
    .number()
    .int()
    .min(1)
    .max(15 * 60_000)
    .default(15 * 60_000),
});
export type DownloadOptions = z.input<typeof optionsSchema>;

export type DownloadFailureCode =
  | "DOWNLOAD_CONFIG"
  | "DOWNLOAD_INVALID_SOURCE"
  | "DOWNLOAD_SOURCE_MISSING"
  | "DOWNLOAD_UNAVAILABLE"
  | "DOWNLOAD_SIZE_MISMATCH"
  | "DOWNLOAD_TIMEOUT"
  | "DOWNLOAD_CANCELED"
  | "DOWNLOAD_DESTINATION"
  | "DOWNLOAD_CLEANUP";

export class DownloadFailure extends Error {
  constructor(public readonly code: DownloadFailureCode) {
    super(code);
    this.name = "DownloadFailure";
  }
}

const providerErrorSchema = z.object({ name: z.string() });

export interface LocalSource {
  path: string;
  directory: string;
  sizeBytes: number;
  // Removes only this attempt's unique directory. Call after BOTH validation
  // and extraction, and do not write files outside that directory.
  cleanup(): Promise<void>;
}

// Internal worker adapter. Source identity/size must come from the claimed,
// server-owned asset row, never job payload URLs or client-supplied JSON.
export class S3SourceDownloader {
  private readonly options: z.output<typeof optionsSchema>;

  constructor(
    private readonly client: S3Client,
    options: DownloadOptions,
  ) {
    const parsed = optionsSchema.safeParse(options);
    if (!parsed.success) throw new DownloadFailure("DOWNLOAD_CONFIG");
    this.options = parsed.data;
  }

  async download(input: unknown, signal?: AbortSignal): Promise<LocalSource> {
    const parsed = sourceSchema.safeParse(input);
    if (!parsed.success || parsed.data.bucket !== this.options.bucket) {
      throw new DownloadFailure("DOWNLOAD_INVALID_SOURCE");
    }
    if (signal?.aborted) throw new DownloadFailure("DOWNLOAD_CANCELED");
    const source = parsed.data;
    const deadline = new AbortController();
    const bounded = signal
      ? AbortSignal.any([signal, deadline.signal])
      : deadline.signal;
    const abortError = () =>
      new DownloadFailure(
        signal?.aborted ? "DOWNLOAD_CANCELED" : "DOWNLOAD_TIMEOUT",
      );
    let body: Readable | undefined;
    let directory: string | undefined;
    let success = false;
    let cleanup: () => Promise<void> = async () => {};
    let onAbort: () => void = () => {};
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => {
        body?.destroy();
        reject(abortError());
      };
      bounded.addEventListener("abort", onAbort, { once: true });
    });
    // Always observe rejection, including aborts during local filesystem setup.
    void aborted.catch(() => {});
    const timer = setTimeout(() => deadline.abort(), this.options.timeoutMs);
    try {
      try {
        const root = await realpath(this.options.tempRoot);
        directory = await mkdtemp(join(root, "media-source-"));
      } catch {
        throw new DownloadFailure("DOWNLOAD_DESTINATION");
      }
      const ownedDirectory = directory;
      let cleaned = false;
      cleanup = async () => {
        if (cleaned) return;
        try {
          await rm(ownedDirectory, { recursive: true, force: true });
          cleaned = true;
        } catch {
          throw new DownloadFailure("DOWNLOAD_CLEANUP");
        }
      };
      if (bounded.aborted) throw abortError();

      let output: GetObjectCommandOutput;
      try {
        const request = this.client.send(
          new GetObjectCommand({
            Bucket: this.options.bucket,
            Key: source.key,
          }),
          { abortSignal: bounded },
        );
        output = await Promise.race([
          request.then((result) => {
            // SDK credential resolution/transport may settle after our deadline.
            // Discard a late response so it cannot leak a socket or write files.
            if (bounded.aborted) {
              if (result.Body instanceof Readable) result.Body.destroy();
              throw abortError();
            }
            return result;
          }),
          aborted,
        ]);
      } catch (error) {
        if (bounded.aborted) throw abortError();
        const provider = providerErrorSchema.safeParse(error);
        if (provider.success && provider.data.name === "NoSuchKey") {
          throw new DownloadFailure("DOWNLOAD_SOURCE_MISSING");
        }
        // AccessDenied/403 and unknown failures never establish source absence.
        throw new DownloadFailure("DOWNLOAD_UNAVAILABLE");
      }
      if (!(output.Body instanceof Readable)) {
        throw new DownloadFailure("DOWNLOAD_UNAVAILABLE");
      }
      body = output.Body;
      if (
        output.$metadata.httpStatusCode !== 200 ||
        output.ContentLength !== source.sizeBytes ||
        output.ContentRange !== undefined
      ) {
        throw new DownloadFailure("DOWNLOAD_SIZE_MISMATCH");
      }
      if (bounded.aborted) throw abortError();
      const path = join(directory, "source");
      let received = 0;
      const counter = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          if (
            !Buffer.isBuffer(chunk) ||
            chunk.length > source.sizeBytes - received
          ) {
            callback(new DownloadFailure("DOWNLOAD_SIZE_MISMATCH"));
            return;
          }
          received += chunk.length;
          callback(null, chunk);
        },
      });
      const destination = createWriteStream(path, { flags: "wx", mode: 0o600 });
      let streamFailure: "destination" | "source" | undefined;
      body.once("error", () => {
        streamFailure ??= "source";
      });
      destination.once("error", () => {
        streamFailure ??= "destination";
      });
      try {
        await pipeline(body, counter, destination, { signal: bounded });
      } catch (error) {
        if (bounded.aborted) throw abortError();
        if (error instanceof DownloadFailure) throw error;
        throw new DownloadFailure(
          streamFailure === "destination"
            ? "DOWNLOAD_DESTINATION"
            : "DOWNLOAD_UNAVAILABLE",
        );
      }
      if (received !== source.sizeBytes)
        throw new DownloadFailure("DOWNLOAD_SIZE_MISMATCH");
      await chmod(path, 0o400);
      if (bounded.aborted) throw abortError();
      success = true;
      return { path, directory, sizeBytes: received, cleanup };
    } catch (error) {
      if (error instanceof DownloadFailure) throw error;
      throw new DownloadFailure("DOWNLOAD_DESTINATION");
    } finally {
      clearTimeout(timer);
      bounded.removeEventListener("abort", onAbort);
      body?.destroy();
      if (!success) await cleanup();
    }
  }
}
