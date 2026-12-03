// Generated from apps/api/openapi/openapi.yaml (legacy preparation only). Do not edit.
// Regenerate: pnpm --filter mobile gen:api

export type Token = string;

export type MediaPreparationState =
  "not_prepared" | "pending" | "preparing" | "ready" | "failed";

export type MediaPreparationStatus = {
  assetId: Token;
  status: MediaPreparationState;
  attempts: number;
  failureCode: string | null;
  updatedAt: string;
  preparedAt: string | null;
};
