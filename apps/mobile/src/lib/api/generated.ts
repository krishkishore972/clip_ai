// Generated from apps/ts-api/openapi/openapi.json. Do not edit.
// Regenerate: pnpm --filter mobile gen:api

export type Me = {
  userId: string;
};

export type CreateUploadRequest = {
  filename: string;
  contentType: "video/mp4" | "video/quicktime" | "video/webm";
  sizeBytes: number;
  clipPreferences: {
    candidateCount: number;
    minDurationMs: number;
    maxDurationMs: number;
  };
};

export type SignUploadPartsRequest = {
  partNumbers: number[];
};

export type CompleteUploadRequest = {
  parts: {
    partNumber: number;
    eTag: string;
  }[];
};

export type UploadSession = {
  uploadId: string;
  status:
    | "uploading"
    | "completing"
    | "aborting"
    | "aborted"
    | "uploaded_unvalidated";
  partSizeBytes: number;
  partCount: number;
  expiresAt: string;
  uploadedParts:
    | {
        partNumber: number;
        eTag: string;
        sizeBytes: number;
      }[]
    | null;
};

export type SignedUploadParts = {
  parts: {
    partNumber: number;
    url: string;
    headers: Record<string, string>;
    expiresAt: string;
  }[];
};

export type MediaStatus = {
  assetId: string;
  status:
    | "uploaded_unvalidated"
    | "validating"
    | "ready"
    | "rejected"
    | "validation_failed";
  attempts: number;
  maxAttempts: 2;
  failureCode: string | null;
  updatedAt: string;
  validatedAt: string | null;
};

export type MediaPreparationStatus = {
  assetId: string;
  status: "not_prepared" | "pending" | "preparing" | "ready" | "failed";
  attempts: number;
  failureCode: string | null;
  updatedAt: string;
  preparedAt: string | null;
};

export type Error = {
  code: string;
  message: string;
};

export type ClipPreferences = CreateUploadRequest["clipPreferences"];
export type CompleteUploadPart = CompleteUploadRequest["parts"][number];
export type SignedUploadPart = SignedUploadParts["parts"][number];
export type MediaAssetStatus = MediaStatus;
export type MediaValidationState = MediaStatus["status"];
export type MediaPreparationState = MediaPreparationStatus["status"];
