import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { lstat, mkdtemp, open, rm, chmod } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import {
  inspectedMediaSchema,
  validateInspectedMedia,
  MEDIA_LIMITS,
  type ValidatedMedia,
} from "./validation-policy.js";

export const AUDIO_OUTPUT = Object.freeze({
  codec: "pcm_s16le" as const,
  sampleRate: 16_000,
  channels: 1,
  bitsPerSample: 16,
  // Full two-hour PCM payload plus bounded WAV headers.
  maxFileBytes: MEDIA_LIMITS.maxDurationSeconds * 16_000 * 2 + 64 * 1024,
});

export type ExtractionFailureCode =
  | "EXTRACTION_CONFIG"
  | "EXTRACTION_METADATA"
  | "EXTRACTION_TIMING"
  | "EXTRACTION_LOCAL_FILE"
  | "EXTRACTION_UNAVAILABLE"
  | "EXTRACTION_TIMEOUT"
  | "EXTRACTION_CANCELED"
  | "EXTRACTION_OUTPUT_LIMIT"
  | "EXTRACTION_INVALID_OUTPUT"
  | "EXTRACTION_FAILED"
  | "EXTRACTION_CLEANUP";

export class ExtractionFailure extends Error {
  constructor(public readonly code: ExtractionFailureCode) {
    super(code);
    this.name = "ExtractionFailure";
  }
}

const optionsSchema = z.strictObject({
  binary: z
    .string()
    .trim()
    .min(1)
    .refine((value) => !value.includes("\0"))
    .default("ffmpeg"),
  timeoutMs: z
    .number()
    .int()
    .min(1)
    .max(15 * 60_000)
    .default(15 * 60_000),
  maxOutputBytes: z
    .number()
    .int()
    .min(1)
    .max(4 * 1024 * 1024)
    .default(1024 * 1024),
});
export type ExtractionOptions = z.input<typeof optionsSchema> & {
  signal?: AbortSignal;
};
const metadataSchema = inspectedMediaSchema.extend({
  durationMs: z.number().int().positive(),
});
const processErrorSchema = z.object({
  code: z.string().or(z.number()).nullable().optional(),
  killed: z.boolean().optional(),
});

// Validate the actual finalized WAV, not just FFmpeg's exit code.
// No full-buffer read or second media download/probe is needed.
async function inspectWav(path: string) {
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch(() => {
    throw new ExtractionFailure("EXTRACTION_INVALID_OUTPUT");
  });
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size <= 44)
      throw new ExtractionFailure("EXTRACTION_INVALID_OUTPUT");
    if (info.size >= AUDIO_OUTPUT.maxFileBytes)
      throw new ExtractionFailure("EXTRACTION_OUTPUT_LIMIT");
    const header = Buffer.alloc(Math.min(info.size, 64 * 1024));
    const { bytesRead } = await file.read(header, 0, header.length, 0);
    if (
      bytesRead < 44 ||
      header.toString("latin1", 0, 4) !== "RIFF" ||
      header.toString("latin1", 8, 12) !== "WAVE" ||
      header.readUInt32LE(4) !== info.size - 8
    )
      throw new ExtractionFailure("EXTRACTION_INVALID_OUTPUT");
    let offset = 12;
    let formatSeen = false;
    while (offset + 8 <= bytesRead) {
      const name = header.toString("latin1", offset, offset + 4);
      const length = header.readUInt32LE(offset + 4);
      const start = offset + 8;
      if (start + length > info.size)
        throw new ExtractionFailure("EXTRACTION_INVALID_OUTPUT");
      if (name === "fmt ") {
        if (formatSeen || length < 16 || start + 16 > bytesRead)
          throw new ExtractionFailure("EXTRACTION_INVALID_OUTPUT");
        formatSeen = true;
        if (
          header.readUInt16LE(start) !== 1 ||
          header.readUInt16LE(start + 2) !== 1 ||
          header.readUInt32LE(start + 4) !== 16_000 ||
          header.readUInt32LE(start + 8) !== 32_000 ||
          header.readUInt16LE(start + 12) !== 2 ||
          header.readUInt16LE(start + 14) !== 16
        )
          throw new ExtractionFailure("EXTRACTION_INVALID_OUTPUT");
      }
      if (name === "data") {
        if (
          !formatSeen ||
          length <= 0 ||
          length % 2 !== 0 ||
          start + length !== info.size
        ) {
          throw new ExtractionFailure("EXTRACTION_INVALID_OUTPUT");
        }
        const durationMs = Math.round(length / 32);
        if (durationMs <= 0)
          throw new ExtractionFailure("EXTRACTION_INVALID_OUTPUT");
        return { sizeBytes: info.size, durationMs };
      }
      offset = start + length + (length % 2);
    }
    throw new ExtractionFailure("EXTRACTION_INVALID_OUTPUT");
  } finally {
    await file.close();
  }
}

// Caller must pass this file's current probeLocalMedia result and keep the
// private source immutable. This function never uploads, trims or overwrites it.
export async function extractLocalAudio(
  sourcePath: string,
  inspected: ValidatedMedia,
  options: ExtractionOptions = {},
) {
  const { signal, ...settings } = options;
  const config = optionsSchema.safeParse(settings);
  if (!config.success) throw new ExtractionFailure("EXTRACTION_CONFIG");
  const parsed = metadataSchema.safeParse(inspected);
  if (!parsed.success) throw new ExtractionFailure("EXTRACTION_METADATA");
  const { durationMs, ...fields } = parsed.data;
  const metadata = validateInspectedMedia(fields);
  if (durationMs !== metadata.durationMs)
    throw new ExtractionFailure("EXTRACTION_METADATA");
  const tracks = [...metadata.audioStreams].sort((a, b) => a.index - b.index);
  const selected = tracks.find((stream) => stream.isDefault) ?? tracks[0];
  const videoStart =
    metadata.videoStreams[0]?.startTimeSeconds ??
    metadata.formatStartTimeSeconds;
  if (selected.startTimeSeconds === undefined || videoStart === undefined) {
    throw new ExtractionFailure("EXTRACTION_TIMING");
  }
  const audioStartMs = Math.round(
    (selected.startTimeSeconds - videoStart) * 1000,
  );
  if (!Number.isSafeInteger(audioStartMs))
    throw new ExtractionFailure("EXTRACTION_TIMING");
  if (signal?.aborted) throw new ExtractionFailure("EXTRACTION_CANCELED");
  if (!sourcePath || sourcePath.includes("\0"))
    throw new ExtractionFailure("EXTRACTION_LOCAL_FILE");
  const source = resolve(sourcePath);
  let directory: string | undefined;
  let success = false;
  let cleaned = false;
  const cleanup = async () => {
    if (!directory || cleaned) return;
    try {
      await rm(directory, { recursive: true, force: true });
      cleaned = true;
    } catch {
      throw new ExtractionFailure("EXTRACTION_CLEANUP");
    }
  };
  try {
    const before = await lstat(source);
    if (!before.isFile() || before.size !== metadata.sizeBytes) {
      throw new ExtractionFailure("EXTRACTION_LOCAL_FILE");
    }
    directory = await mkdtemp(join(dirname(source), "audio-extract-"));
    const path = join(directory, "audio.wav");
    await new Promise<void>((resolveRun, reject) => {
      let finish = () => reject(new ExtractionFailure("EXTRACTION_FAILED"));
      const child = execFile(
        config.data.binary,
        [
          "-v",
          "error",
          "-nostdin",
          "-n",
          "-protocol_whitelist",
          "file",
          "-format_whitelist",
          "mov,matroska,webm",
          "-max_alloc",
          "67108864",
          "-threads",
          "2",
          "-i",
          source,
          "-map",
          `0:${selected.index}`,
          "-vn",
          "-sn",
          "-dn",
          "-map_metadata",
          "-1",
          "-c:a",
          AUDIO_OUTPUT.codec,
          // Preserve timestamp gaps as silence; do not run denoising, gain
          // normalization, silence removal or editorial trimming.
          "-af",
          "aresample=16000:async=1:min_hard_comp=0",
          "-ar",
          String(AUDIO_OUTPUT.sampleRate),
          "-ac",
          String(AUDIO_OUTPUT.channels),
          "-threads",
          "2",
          "-f",
          "wav",
          "-fs",
          String(AUDIO_OUTPUT.maxFileBytes),
          path,
        ],
        {
          encoding: "utf8",
          timeout: config.data.timeoutMs,
          maxBuffer: config.data.maxOutputBytes,
          killSignal: "SIGKILL",
          signal,
          windowsHide: true,
        },
        (error) => {
          finish = () => {
            if (!error) {
              resolveRun();
              return;
            }
            const failure = processErrorSchema.safeParse(error);
            const code = failure.success ? failure.data.code : undefined;
            if (signal?.aborted || code === "ABORT_ERR")
              reject(new ExtractionFailure("EXTRACTION_CANCELED"));
            else if (code === "ENOENT" || code === "EACCES")
              reject(new ExtractionFailure("EXTRACTION_UNAVAILABLE"));
            else if (code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")
              reject(new ExtractionFailure("EXTRACTION_OUTPUT_LIMIT"));
            else if (failure.success && failure.data.killed)
              reject(new ExtractionFailure("EXTRACTION_TIMEOUT"));
            else reject(new ExtractionFailure("EXTRACTION_FAILED"));
          };
        },
      );
      // Abort callbacks can precede process exit. Cleanup must wait for close.
      child.once("close", () => finish());
    });
    if (signal?.aborted) throw new ExtractionFailure("EXTRACTION_CANCELED");
    const after = await lstat(source);
    if (
      !after.isFile() ||
      before.ino !== after.ino ||
      before.dev !== after.dev ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs
    )
      throw new ExtractionFailure("EXTRACTION_LOCAL_FILE");
    const wav = await inspectWav(path);
    await chmod(path, 0o400);
    success = true;
    return {
      path,
      directory,
      ...wav,
      contentType: "audio/wav" as const,
      codec: AUDIO_OUTPUT.codec,
      sampleRate: AUDIO_OUTPUT.sampleRate,
      channels: AUDIO_OUTPUT.channels,
      selectedStreamIndex: selected.index,
      audioStartMs,
      sourceDurationMs: metadata.durationMs,
      cleanup,
    };
  } catch (error) {
    if (error instanceof ExtractionFailure) throw error;
    throw new ExtractionFailure("EXTRACTION_LOCAL_FILE");
  } finally {
    if (!success) await cleanup();
  }
}

export type ExtractedAudio = Awaited<ReturnType<typeof extractLocalAudio>>;
