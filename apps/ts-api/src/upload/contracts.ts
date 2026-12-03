import { z } from "zod";
import {
  clipPreferencesSchema,
  createUploadSessionSchema,
  uploadIdSchema,
} from "./schemas.js";

export const createUploadRequestSchema = z.strictObject({
  filename: createUploadSessionSchema.shape.filename,
  contentType: createUploadSessionSchema.shape.contentType,
  sizeBytes: createUploadSessionSchema.shape.sizeBytes,
  clipPreferences: clipPreferencesSchema,
});
export const signPartsRequestSchema = z.strictObject({
  partNumbers: z.array(z.number().int().min(1).max(10_000)).min(1).max(100),
});
export const completeUploadRequestSchema = z.strictObject({
  parts: z
    .array(
      z.strictObject({
        partNumber: z.number().int().min(1).max(10_000),
        eTag: z
          .string()
          .min(1)
          .max(1024)
          .regex(/^[^\u0000-\u001f\u007f]+$/),
      }),
    )
    .min(1)
    .max(10_000),
});
export const uploadedPartSchema = z.strictObject({
  partNumber: z.number().int().min(1).max(10_000),
  eTag: z.string(),
  sizeBytes: z.number().int().min(0),
});
export const uploadSessionResponseSchema = z.strictObject({
  uploadId: uploadIdSchema,
  status: z.enum([
    "uploading",
    "completing",
    "aborting",
    "aborted",
    "uploaded_unvalidated",
  ]),
  partSizeBytes: z.number().int(),
  partCount: z.number().int(),
  expiresAt: z.iso.datetime(),
  uploadedParts: z.array(uploadedPartSchema).nullable(),
});
export const signedPartsResponseSchema = z.strictObject({
  parts: z.array(
    z.strictObject({
      partNumber: z.number().int(),
      url: z.url(),
      headers: z.record(z.string(), z.string()),
      expiresAt: z.iso.datetime(),
    }),
  ),
});
export const mediaStatusResponseSchema = z.strictObject({
  assetId: uploadIdSchema,
  status: z.enum([
    "uploaded_unvalidated",
    "validating",
    "ready",
    "rejected",
    "validation_failed",
  ]),
  attempts: z.number().int().min(0).max(2),
  maxAttempts: z.literal(2),
  failureCode: z
    .string()
    .regex(/^[A-Z][A-Z0-9_]{0,63}$/)
    .nullable(),
  updatedAt: z.iso.datetime(),
  validatedAt: z.iso.datetime().nullable(),
});
export type UploadSessionResponse = z.infer<typeof uploadSessionResponseSchema>;
export type SignedPartsResponse = z.infer<typeof signedPartsResponseSchema>;
export type MediaStatusResponse = z.infer<typeof mediaStatusResponseSchema>;

// Preparation is separate from validation and exposes no storage identity.
// A missing row is reported as "not_prepared" rather than an error.
export const mediaPreparationStatusResponseSchema = z.strictObject({
  assetId: uploadIdSchema,
  status: z.enum(["not_prepared", "pending", "preparing", "ready", "failed"]),
  attempts: z.number().int().min(0).max(2),
  failureCode: z
    .string()
    .regex(/^[A-Z][A-Z0-9_]{0,63}$/)
    .nullable(),
  updatedAt: z.iso.datetime(),
  preparedAt: z.iso.datetime().nullable(),
});
export type MediaPreparationStatusResponse = z.infer<
  typeof mediaPreparationStatusResponseSchema
>;
