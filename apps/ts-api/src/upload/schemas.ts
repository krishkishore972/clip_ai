import { z } from "zod";

export const uploadIdSchema = z.string().regex(/^[a-f0-9]{32}$/);

export const clipPreferencesSchema = z
  .strictObject({
    candidateCount: z.number().int().min(1).max(5),
    minDurationMs: z.number().int().min(1).max(60_000),
    maxDurationMs: z.number().int().min(1).max(60_000),
  })
  .refine((value) => value.maxDurationMs >= value.minDurationMs);

// Internal, server-prepared input, not a public request schema. The future
// service selects the ID/location and obtains s3UploadId directly from S3.
// Ownership, state and claims deliberately cannot be supplied here.
export const createUploadSessionSchema = z
  .strictObject({
    id: uploadIdSchema,
    storageBucket: z.string().refine((value) => value.trim().length > 0),
    storageKey: z.string().refine((value) => value.trim().length > 0),
    s3UploadId: z.string().refine((value) => value.trim().length > 0),
    filename: z
      .string()
      .min(1)
      .refine((value) => Buffer.byteLength(value, "utf8") <= 255)
      .refine((value) => !/[/\\\u0000-\u001f\u007f]/.test(value)),
    contentType: z.enum(["video/mp4", "video/quicktime", "video/webm"]),
    sizeBytes: z.number().int().min(1).max(2_000_000_000),
    partSizeBytes: z.number().int().min(5_242_880).max(16_777_216),
    clipPreferences: clipPreferencesSchema,
    expiresAt: z.date(),
  })
  .refine((value) => {
    const extensions = {
      "video/mp4": ".mp4",
      "video/quicktime": ".mov",
      "video/webm": ".webm",
    };
    return value.filename.toLowerCase().endsWith(extensions[value.contentType]);
  });

export type CreateUploadSession = z.infer<typeof createUploadSessionSchema>;
