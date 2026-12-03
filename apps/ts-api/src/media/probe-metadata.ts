import { z } from "zod";
import {
  MediaPolicyRejection,
  validateInspectedMedia,
} from "./validation-policy.js";

const streamSchema = z.object({
  index: z.number().int().nonnegative(),
  codec_type: z.string(),
  codec_name: z.string().optional(),
  width: z.number().optional(),
  height: z.number().optional(),
  avg_frame_rate: z.string().optional(),
  r_frame_rate: z.string().optional(),
  start_time: z.string().optional(),
  disposition: z
    .object({
      attached_pic: z.literal(0).or(z.literal(1)).optional(),
      default: z.literal(0).or(z.literal(1)).optional(),
    })
    .optional(),
  tags: z.object({ rotate: z.string().optional() }).optional(),
  side_data_list: z
    .array(z.object({ rotation: z.number().optional() }))
    .optional(),
});

const probeSchema = z.object({
  format: z.object({
    format_name: z.string(),
    duration: z.string(),
    start_time: z.string().optional(),
    tags: z.object({ major_brand: z.string().optional() }).optional(),
  }),
  streams: z.array(streamSchema),
});

function invalid(): never {
  throw new MediaPolicyRejection("INVALID_MEDIA_METADATA");
}

function startTime(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!/^-?[0-9]+(?:\.[0-9]+)?$/.test(value)) invalid();
  const seconds = Number(value);
  if (!Number.isFinite(seconds)) invalid();
  return seconds;
}

function rational(value: string | undefined) {
  if (!value || !/^[0-9]+\/[0-9]+$/.test(value)) return undefined;
  const [num, den] = value.split("/").map(Number);
  if (
    !Number.isSafeInteger(num) ||
    !Number.isSafeInteger(den) ||
    num <= 0 ||
    den <= 0
  )
    return undefined;
  return { num, den };
}

// Called with bounded header bytes from the same local input being probed.
// Read only EBML header elements, never search arbitrary bytes for "webm".
function webmDocType(header: Buffer): boolean {
  let offset = 0;
  function vint(id: boolean): { value: number; length: number } {
    const first = header[offset];
    if (!first) invalid();
    let length = 1;
    let marker = 0x80;
    while (!(first & marker)) {
      length++;
      marker >>= 1;
    }
    if (length > (id ? 4 : 8) || offset + length > header.length) invalid();
    let value = id ? first : first & (marker - 1);
    for (let i = 1; i < length; i++) value = value * 256 + header[offset + i];
    if (!Number.isSafeInteger(value)) invalid();
    if (!id && value === 2 ** (7 * length) - 1) invalid();
    offset += length;
    return { value, length };
  }
  if (vint(true).value !== 0x1a45dfa3) invalid();
  const size = vint(false).value;
  const end = offset + size;
  if (end > header.length) invalid();
  let docType: string | undefined;
  while (offset < end) {
    const id = vint(true).value;
    const size = vint(false).value;
    if (offset + size > end) invalid();
    if (id === 0x4282) {
      if (docType !== undefined) invalid();
      docType = header.subarray(offset, offset + size).toString("utf8");
    }
    offset += size;
  }
  return offset === end && docType === "webm";
}

function containerName(
  format: z.infer<typeof probeSchema>["format"],
  header: Buffer,
): string {
  if (["mov,mp4,m4a,3gp,3g2,mj2", "mov", "mp4"].includes(format.format_name)) {
    // Require an actual leading ISO BMFF ftyp box, not an extension/MIME type.
    if (header.length < 16 || header.toString("latin1", 4, 8) !== "ftyp") {
      throw new MediaPolicyRejection("UNSUPPORTED_MEDIA");
    }
    const size = header.readUInt32BE(0);
    if (size < 16 || size > header.length) invalid();
    const brand = header.toString("latin1", 8, 12);
    if (format.tags?.major_brand !== brand) invalid();
    if (brand === "qt  ") return "mov";
    // Families, not an exhaustive brand registry; 3GP/3G2/MJPEG2000 excluded.
    if (
      /^(?:isom|iso[0-9]|mp4[12]|avc1|hvc1|hev1|av01|M4V |MSNV)$/.test(brand)
    ) {
      return "mp4";
    }
    throw new MediaPolicyRejection("UNSUPPORTED_MEDIA");
  }
  if (["matroska,webm", "webm"].includes(format.format_name)) {
    if (webmDocType(header)) return "webm";
  }
  throw new MediaPolicyRejection("UNSUPPORTED_MEDIA");
}

export function validateProbeMetadata(
  input: unknown,
  sizeBytes: number,
  header: Buffer,
) {
  const parsed = probeSchema.safeParse(input);
  if (!parsed.success) invalid();
  const { format, streams } = parsed.data;
  const container = containerName(format, header);
  // Reject absent audio before interpreting video properties or extracting.
  if (!streams.some((stream) => stream.codec_type === "audio")) {
    throw new MediaPolicyRejection("AUDIO_REQUIRED");
  }
  if (!/^[0-9]+(?:\.[0-9]+)?$/.test(format.duration)) invalid();
  const videoStreams = streams
    .filter(
      (stream) =>
        stream.codec_type === "video" && !stream.disposition?.attached_pic,
    )
    .map((stream) => {
      const frameRate =
        rational(stream.avg_frame_rate) ?? rational(stream.r_frame_rate);
      if (!frameRate) invalid();
      const sideRotation = stream.side_data_list?.find(
        (side) => side.rotation !== undefined,
      )?.rotation;
      const tag = stream.tags?.rotate;
      if (tag !== undefined && !/^-?[0-9]+(?:\.[0-9]+)?$/.test(tag)) invalid();
      return {
        index: stream.index,
        codec: stream.codec_name,
        width: stream.width,
        height: stream.height,
        frameRate,
        rotationDegrees: sideRotation ?? (tag === undefined ? 0 : Number(tag)),
        attachedPicture: false,
        startTimeSeconds: startTime(stream.start_time),
      };
    });
  return validateInspectedMedia({
    sizeBytes,
    container,
    durationSeconds: Number(format.duration),
    formatStartTimeSeconds: startTime(format.start_time),
    videoStreams,
    audioStreams: streams
      .filter((stream) => stream.codec_type === "audio")
      .map((stream) => ({
        index: stream.index,
        codec: stream.codec_name,
        isDefault: stream.disposition?.default === 1,
        startTimeSeconds: startTime(stream.start_time),
      })),
  });
}
