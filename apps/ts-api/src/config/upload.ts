import { z } from "zod";

const schema = z.object({
  S3_BUCKET: z.string().min(1),
  AWS_REGION: z.string().min(1),
  S3_ENDPOINT: z.string().url().optional(),
  S3_FORCE_PATH_STYLE: z.enum(["true", "false"]).default("false"),
  UPLOAD_TOKEN_SECRET: z.string().min(32),
  UPLOAD_TOKEN_TTL_SECONDS: z.coerce.number().int().positive().default(86_400),
  S3_PRESIGN_TTL_SECONDS: z.coerce.number().int().min(60).max(604_800).default(900),
  MAX_UPLOAD_BYTES: z.coerce.number().int().positive().default(2_000_000_000),
  PART_SIZE_BYTES: z.coerce.number().int().positive().default(16 * 1024 * 1024),
});