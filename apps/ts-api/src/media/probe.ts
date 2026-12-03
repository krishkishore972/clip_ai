import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";
import { validateProbeMetadata } from "./probe-metadata.js";
import { MEDIA_LIMITS, MediaPolicyRejection } from "./validation-policy.js";

export type ProbeFailureCode =
  | "PROBE_CONFIG"
  | "PROBE_LOCAL_FILE"
  | "PROBE_UNAVAILABLE"
  | "PROBE_TIMEOUT"
  | "PROBE_CANCELED"
  | "PROBE_OUTPUT_LIMIT"
  | "PROBE_FAILED";

export class ProbeFailure extends Error {
  constructor(public readonly code: ProbeFailureCode) {
    super(code);
    this.name = "ProbeFailure";
  }
}

const optionsSchema = z.strictObject({
  binary: z
    .string()
    .trim()
    .min(1)
    .refine((value) => !value.includes("\0"))
    .default("ffprobe"),
  timeoutMs: z.number().int().min(1).max(60_000).default(60_000),
  maxOutputBytes: z
    .number()
    .int()
    .min(1)
    .max(4 * 1024 * 1024)
    .default(1024 * 1024),
});
export type ProbeOptions = z.input<typeof optionsSchema> & {
  signal?: AbortSignal;
};

const processErrorSchema = z.object({
  code: z.string().or(z.number()).nullable().optional(),
  killed: z.boolean().optional(),
});
const mediaErrorSchema = z.object({
  error: z.object({ code: z.number() }),
});

function parseJson(stdout: string): unknown {
  try {
    return JSON.parse(stdout) as unknown;
  } catch {
    throw new ProbeFailure("PROBE_FAILED");
  }
}

// Caller owns an immutable file in a private attempt directory and its cleanup.
// Metadata inspection only: not full-frame decoding or an OS process sandbox.
export async function probeLocalMedia(
  path: string,
  options: ProbeOptions = {},
) {
  const { signal, ...settings } = options;
  const parsed = optionsSchema.safeParse(settings);
  if (!parsed.success) throw new ProbeFailure("PROBE_CONFIG");
  if (signal?.aborted) throw new ProbeFailure("PROBE_CANCELED");
  if (!path || path.includes("\0")) throw new ProbeFailure("PROBE_LOCAL_FILE");
  const absolutePath = resolve(path);

  const file = await (async () => {
    try {
      const info = await lstat(absolutePath);
      if (!info.isFile()) throw new ProbeFailure("PROBE_LOCAL_FILE");
      return await open(
        absolutePath,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
    } catch {
      throw new ProbeFailure("PROBE_LOCAL_FILE");
    }
  })();
  try {
    const before = await file.stat();
    if (!before.isFile()) throw new ProbeFailure("PROBE_LOCAL_FILE");
    if (before.size <= 0)
      throw new MediaPolicyRejection("INVALID_MEDIA_METADATA");
    if (before.size > MEDIA_LIMITS.maxFileBytes)
      throw new MediaPolicyRejection("FILE_SIZE_LIMIT");
    const header = Buffer.alloc(Math.min(64 * 1024, before.size));
    const { bytesRead } = await file.read(header, 0, header.length, 0);
    if (signal?.aborted) throw new ProbeFailure("PROBE_CANCELED");

    const stdout = await new Promise<string>((resolveOutput, reject) => {
      let finish = () => reject(new ProbeFailure("PROBE_FAILED"));
      const child = execFile(
        parsed.data.binary,
        [
          "-v",
          "error",
          "-protocol_whitelist",
          "file",
          "-format_whitelist",
          "mov,matroska,webm",
          "-max_alloc",
          "67108864",
          "-probesize",
          "10000000",
          "-analyzeduration",
          "10000000",
          "-print_format",
          "json",
          "-show_error",
          "-show_entries",
          "error=code:format=format_name,duration,start_time:format_tags=major_brand:stream=index,codec_type,codec_name,width,height,avg_frame_rate,r_frame_rate,start_time:stream_disposition=attached_pic,default:stream_tags=rotate:stream_side_data=rotation",
          "-i",
          absolutePath,
        ],
        {
          encoding: "utf8",
          timeout: parsed.data.timeoutMs,
          maxBuffer: parsed.data.maxOutputBytes,
          killSignal: "SIGKILL",
          signal,
          windowsHide: true,
        },
        (error, stdout) => {
          finish = () => {
            if (!error) {
              resolveOutput(stdout);
              return;
            }
            const failure = processErrorSchema.safeParse(error);
            const code = failure.success ? failure.data.code : undefined;
            if (signal?.aborted || code === "ABORT_ERR") {
              reject(new ProbeFailure("PROBE_CANCELED"));
            } else if (code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
              reject(new ProbeFailure("PROBE_OUTPUT_LIMIT"));
            } else if (code === "ENOENT" || code === "EACCES") {
              reject(new ProbeFailure("PROBE_UNAVAILABLE"));
            } else if (failure.success && failure.data.killed) {
              reject(new ProbeFailure("PROBE_TIMEOUT"));
            } else {
              // Only known FFmpeg invalid-data/EOF codes establish invalid media.
              // Unknown exits (including crashes) are infrastructure failures.
              let output: unknown;
              try {
                output = JSON.parse(stdout) as unknown;
              } catch {
                /* no trusted error report */
              }
              const mediaError = mediaErrorSchema.safeParse(output);
              if (
                mediaError.success &&
                [-1094995529, -541478725].includes(mediaError.data.error.code)
              ) {
                reject(new MediaPolicyRejection("INVALID_MEDIA_METADATA"));
              } else {
                reject(new ProbeFailure("PROBE_FAILED"));
              }
            }
          };
        },
      );
      // AbortError may arrive before the process exits. Wait for close before
      // releasing the caller to clean up its attempt directory.
      child.once("close", () => finish());
    });
    const after = await file.stat();
    const current = await lstat(absolutePath);
    if (
      !current.isFile() ||
      current.ino !== before.ino ||
      current.dev !== before.dev ||
      after.size !== before.size ||
      after.mtimeMs !== before.mtimeMs ||
      after.ctimeMs !== before.ctimeMs ||
      current.size !== before.size ||
      current.mtimeMs !== before.mtimeMs ||
      current.ctimeMs !== before.ctimeMs
    )
      throw new ProbeFailure("PROBE_LOCAL_FILE");
    if (signal?.aborted) throw new ProbeFailure("PROBE_CANCELED");
    return validateProbeMetadata(
      parseJson(stdout),
      before.size,
      header.subarray(0, bytesRead),
    );
  } catch (error) {
    if (error instanceof ProbeFailure || error instanceof MediaPolicyRejection)
      throw error;
    throw new ProbeFailure("PROBE_LOCAL_FILE");
  } finally {
    try {
      await file.close();
    } catch {
      throw new ProbeFailure("PROBE_LOCAL_FILE");
    }
  }
}
