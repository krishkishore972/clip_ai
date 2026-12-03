import { z } from "zod";

export const MEDIA_LIMITS = Object.freeze({
  maxFileBytes: 2_000_000_000,
  maxDurationSeconds: 2 * 60 * 60,
  maxLongEdge: 4096,
  maxShortEdge: 2160,
  maxFrameRate: 120,
});

export const MEDIA_CONTAINERS = ["mp4", "mov", "webm"] as const;
export const VIDEO_CODECS = ["h264", "hevc", "vp8", "vp9", "av1"] as const;
export const AUDIO_CODECS = ["aac", "mp3", "opus", "vorbis"] as const;

const positiveInteger = z
  .number()
  .int()
  .positive()
  .max(Number.MAX_SAFE_INTEGER);
const frameRateSchema = z.strictObject({
  num: positiveInteger,
  den: positiveInteger,
});

// This is normalized server-inspection data, NOT an upload request schema.
// probeLocalMedia identifies containers from content, supplies the measured
// local byte count, and includes all playable video/audio streams.
export const inspectedMediaSchema = z.strictObject({
  sizeBytes: positiveInteger,
  container: z.string().min(1),
  durationSeconds: z.number().finite().positive(),
  formatStartTimeSeconds: z.number().finite().optional(),
  videoStreams: z.array(
    z.strictObject({
      index: z.number().int().nonnegative(),
      codec: z.string().min(1),
      width: positiveInteger,
      height: positiveInteger,
      // Average rate is not a declaration of constant frame rate.
      frameRate: frameRateSchema,
      rotationDegrees: z.number().finite(),
      attachedPicture: z.boolean(),
      startTimeSeconds: z.number().finite().optional(),
    }),
  ),
  audioStreams: z.array(
    z.strictObject({
      index: z.number().int().nonnegative(),
      codec: z.string().min(1),
      isDefault: z.boolean().optional(),
      startTimeSeconds: z.number().finite().optional(),
    }),
  ),
});

export type InspectedMedia = z.infer<typeof inspectedMediaSchema>;
export type MediaRejectionCode =
  | "INVALID_MEDIA_METADATA"
  | "FILE_SIZE_LIMIT"
  | "UNSUPPORTED_MEDIA"
  | "DURATION_LIMIT"
  | "VIDEO_REQUIRED"
  | "AUDIO_REQUIRED"
  | "RESOLUTION_LIMIT"
  | "FRAME_RATE_LIMIT";

export class MediaPolicyRejection extends Error {
  constructor(public readonly code: MediaRejectionCode) {
    // Do not include filenames, probe output or user content.
    super(code);
    this.name = "MediaPolicyRejection";
  }
}

function reject(code: MediaRejectionCode): never {
  throw new MediaPolicyRejection(code);
}

function supportedAudio(codec: string): boolean {
  // FFprobe names uncompressed PCM variants pcm_s16le, pcm_f32le, etc.
  return (
    AUDIO_CODECS.some((allowed) => allowed === codec) ||
    /^pcm_[a-z0-9_]+$/.test(codec)
  );
}

export function validateInspectedMedia(input: unknown) {
  const parsed = inspectedMediaSchema.safeParse(input);
  if (!parsed.success) reject("INVALID_MEDIA_METADATA");
  const media = parsed.data;

  if (media.sizeBytes > MEDIA_LIMITS.maxFileBytes) reject("FILE_SIZE_LIMIT");
  if (!MEDIA_CONTAINERS.some((container) => container === media.container)) {
    reject("UNSUPPORTED_MEDIA");
  }
  if (media.durationSeconds > MEDIA_LIMITS.maxDurationSeconds) {
    reject("DURATION_LIMIT");
  }
  const videoStreams = media.videoStreams.filter(
    (stream) => !stream.attachedPicture,
  );
  if (videoStreams.length === 0) reject("VIDEO_REQUIRED");
  if (media.audioStreams.length === 0) reject("AUDIO_REQUIRED");

  for (const stream of videoStreams) {
    if (!VIDEO_CODECS.some((codec) => codec === stream.codec)) {
      reject("UNSUPPORTED_MEDIA");
    }
    if (
      Math.max(stream.width, stream.height) > MEDIA_LIMITS.maxLongEdge ||
      Math.min(stream.width, stream.height) > MEDIA_LIMITS.maxShortEdge
    ) {
      reject("RESOLUTION_LIMIT");
    }
    // Exact rational comparison, including rates such as 120000/1001.
    if (
      BigInt(stream.frameRate.num) >
      BigInt(MEDIA_LIMITS.maxFrameRate) * BigInt(stream.frameRate.den)
    ) {
      reject("FRAME_RATE_LIMIT");
    }
  }
  for (const stream of media.audioStreams) {
    if (!supportedAudio(stream.codec)) reject("UNSUPPORTED_MEDIA");
  }
  const durationMs = Math.round(media.durationSeconds * 1000);
  if (durationMs <= 0) reject("INVALID_MEDIA_METADATA");

  return { ...media, videoStreams, durationMs };
}

export type ValidatedMedia = ReturnType<typeof validateInspectedMedia>;
