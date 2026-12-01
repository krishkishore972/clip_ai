import { z } from "zod";

const schema = z.object({
  S3_BUCKET: z.string().trim().min(1),
  AWS_REGION: z.string().trim().min(1),
  S3_ENDPOINT: z.string().url().optional(),
  S3_FORCE_PATH_STYLE: z.enum(["true", "false"]).default("false"),
  UPLOAD_SESSION_TTL_SECONDS: z.coerce
    .number()
    .int()
    .positive()
    .max(86_400)
    .default(86_400),
  S3_PRESIGN_TTL_SECONDS: z.coerce
    .number()
    .int()
    .min(60)
    .max(604_800)
    .default(900),
  MAX_UPLOAD_BYTES: z.coerce
    .number()
    .int()
    .positive()
    .max(2_000_000_000)
    .default(2_000_000_000),
  PART_SIZE_BYTES: z.coerce
    .number()
    .int()
    .min(5_242_880)
    .max(16_777_216)
    .default(16_777_216),
});

export type UploadConfig = z.infer<typeof schema>;

export function loadUploadConfig(env: NodeJS.ProcessEnv): UploadConfig {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    // Field names only: validation diagnostics must not print environment values.
    const fields = [
      ...new Set(parsed.error.issues.map((issue) => issue.path[0])),
    ];
    throw new Error(`Invalid upload configuration: ${fields.join(", ")}`);
  }
  return parsed.data;
}
