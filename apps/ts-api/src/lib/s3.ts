import { S3Client } from "@aws-sdk/client-s3";
import type { UploadConfig } from "../config/upload.js";

export function createS3Client(config: UploadConfig): S3Client {
  return new S3Client({
    region: config.AWS_REGION,
    ...(config.S3_ENDPOINT ? { endpoint: config.S3_ENDPOINT } : {}),
    forcePathStyle: config.S3_FORCE_PATH_STYLE === "true",
    // Do not silently replay ambiguous multipart mutations. The service must
    // reconcile uncertain results before deciding whether to try again.
    maxAttempts: 1,
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
    requestHandler: {
      connectionTimeout: 5000,
      requestTimeout: 30_000,
    },
    // Credentials intentionally omitted: use the default AWS provider chain.
  });
}
