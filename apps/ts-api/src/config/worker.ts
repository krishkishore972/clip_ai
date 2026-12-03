import { isAbsolute } from "node:path";
import { z } from "zod";

const schema = z.object({
  MEDIA_TEMP_DIR: z
    .string()
    .trim()
    .min(1)
    .refine((value) => isAbsolute(value)),
  MEDIA_TASK_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(1_000)
    .max(20 * 60_000)
    .default(20 * 60_000),
  MEDIA_DOWNLOAD_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(1_000)
    .max(15 * 60_000)
    .default(15 * 60_000),
  MEDIA_PROBE_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(1_000)
    .max(60_000)
    .default(60_000),
  MEDIA_EXTRACTION_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(1_000)
    .max(15 * 60_000)
    .default(15 * 60_000),
  MEDIA_UPLOAD_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(1_000)
    .max(10 * 60_000)
    .default(10 * 60_000),
});

export type WorkerConfig = z.infer<typeof schema>;

export function loadWorkerConfig(env: NodeJS.ProcessEnv): WorkerConfig {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    // Field names only: never echo paths or other environment values.
    const fields = [
      ...new Set(parsed.error.issues.map((issue) => issue.path[0])),
    ];
    throw new Error(`Invalid worker configuration: ${fields.join(", ")}`);
  }
  return parsed.data;
}
