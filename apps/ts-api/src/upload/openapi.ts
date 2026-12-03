import { z } from "zod";
import { principalSchema } from "../auth/schemas.js";
import {
  completeUploadRequestSchema,
  createUploadRequestSchema,
  mediaPreparationStatusResponseSchema,
  mediaStatusResponseSchema,
  signedPartsResponseSchema,
  signPartsRequestSchema,
  uploadSessionResponseSchema,
} from "./contracts.js";

const jsonSchema = (schema: z.ZodType) => {
  const { $schema: _dialect, ...result } = z.toJSONSchema(schema);
  return result;
};
const content = (name: string) => ({
  "application/json": { schema: { $ref: `#/components/schemas/${name}` } },
});
const errors = Object.fromEntries(
  [400, 401, 403, 404, 409, 413, 415, 500, 503].map((code) => [
    String(code),
    { description: `HTTP ${code}`, content: content("Error") },
  ]),
);
const operation = (
  operationId: string,
  status: number,
  response?: string,
  request?: string,
) => ({
  operationId,
  ...(request
    ? { requestBody: { required: true, content: content(request) } }
    : {}),
  responses: {
    ...errors,
    [status]: {
      description: "Success",
      ...(response ? { content: content(response) } : {}),
    },
  },
});
const uploadParameter = {
  name: "uploadId",
  in: "path",
  required: true,
  schema: { type: "string", pattern: "^[a-f0-9]{32}$" },
};

// Exported for a drift test; the generated JSON is the published TS API upload
// contract. The historical Go contract remains independent during migration.
export const uploadOpenApi = {
  openapi: "3.1.0",
  info: {
    title: "Video AI TypeScript Upload API",
    version: "1.0.0",
    description:
      "Better Auth session-cookie API. No Upload-Token. Upload IDs equal asset IDs. Completed upload does not mean validated/playable media. Create is not automatically retried or durably deduplicated. Multipart recovery retries may return 409 until a five-minute operation lease expires. Native clients send Cookie explicitly. Browser mutations require the configured API Origin; no cross-origin CORS is enabled.",
  },
  security: [{ betterAuthSession: [] }],
  paths: {
    "/me": {
      get: operation("getCurrentUser", 200, "Me"),
    },
    "/uploads": {
      post: operation(
        "createUpload",
        201,
        "UploadSession",
        "CreateUploadRequest",
      ),
    },
    "/uploads/{uploadId}": {
      parameters: [uploadParameter],
      get: operation("getUpload", 200, "UploadSession"),
      delete: operation("abortUpload", 204),
    },
    "/uploads/{uploadId}/parts/sign": {
      parameters: [uploadParameter],
      post: operation(
        "signUploadParts",
        200,
        "SignedUploadParts",
        "SignUploadPartsRequest",
      ),
    },
    "/uploads/{uploadId}/complete": {
      parameters: [uploadParameter],
      post: operation(
        "completeUpload",
        200,
        "UploadSession",
        "CompleteUploadRequest",
      ),
    },
    "/media/{assetId}/status": {
      parameters: [{ ...uploadParameter, name: "assetId" }],
      get: operation("getMediaStatus", 200, "MediaStatus"),
    },
    "/media/{assetId}/preparation": {
      parameters: [{ ...uploadParameter, name: "assetId" }],
      get: operation("getMediaPreparation", 200, "MediaPreparationStatus"),
    },
  },
  components: {
    securitySchemes: {
      betterAuthSession: {
        type: "apiKey",
        in: "cookie",
        name: "better-auth.session_token",
        description:
          "Better Auth manages the cookie name and value; HTTPS may use the __Secure- prefix. Native clients forward authClient.getCookie().",
      },
    },
    schemas: {
      Me: jsonSchema(principalSchema),
      CreateUploadRequest: jsonSchema(createUploadRequestSchema),
      SignUploadPartsRequest: jsonSchema(signPartsRequestSchema),
      CompleteUploadRequest: jsonSchema(completeUploadRequestSchema),
      UploadSession: jsonSchema(uploadSessionResponseSchema),
      SignedUploadParts: jsonSchema(signedPartsResponseSchema),
      MediaStatus: jsonSchema(mediaStatusResponseSchema),
      MediaPreparationStatus: jsonSchema(mediaPreparationStatusResponseSchema),
      Error: jsonSchema(
        z.strictObject({ code: z.string(), message: z.string() }),
      ),
    },
  },
};
