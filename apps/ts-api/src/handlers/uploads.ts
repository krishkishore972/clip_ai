import express, { type RequestHandler } from "express";
import type { createRequireSession } from "../middleware/better-auth-session.js";
import type { Principal } from "../auth/schemas.js";
import { principalSchema } from "../auth/schemas.js";
import { UploadError } from "../upload/errors.js";
import type { MediaStatusReader } from "../upload/media-status.js";
import type { MediaPreparationReader } from "../upload/media-preparation.js";
import type { UploadService } from "../upload/service.js";
import {
  InvalidUploadSession,
  UploadSessionStoreUnavailable,
} from "../upload/session-store.js";
import { UploadStorageError } from "../upload/s3-storage.js";
import { ZodError } from "zod";
import {
  uploadSessionResponseSchema,
  signedPartsResponseSchema,
  mediaStatusResponseSchema,
  mediaPreparationStatusResponseSchema,
} from "../upload/contracts.js";

export type UploadRoutesService = Pick<
  UploadService,
  "create" | "get" | "signParts" | "complete" | "abort"
>;
type RouteAction = (
  principal: Principal,
  id: string,
  body: unknown,
  signal: AbortSignal,
) => Promise<unknown>;

// Native client sends an explicit session cookie and no Origin. Browser calls
// must be same-origin with the configured API; no permissive CORS is enabled.
function requestPolicy(baseUrl?: string): RequestHandler {
  const trusted = baseUrl ? new URL(baseUrl).origin : undefined;
  return (req, res, next) => {
    if (!["GET", "HEAD", "OPTIONS"].includes(req.method)) {
      const origin = req.get("origin");
      if (
        req.get("sec-fetch-site") === "cross-site" ||
        (origin !== undefined && origin !== trusted)
      ) {
        res.status(403).json({
          code: "FORBIDDEN_ORIGIN",
          message: "Request origin is not allowed.",
        });
        return;
      }
      if (req.method === "POST" && !req.is("application/json")) {
        res.status(415).json({
          code: "UNSUPPORTED_CONTENT_TYPE",
          message: "Use application/json.",
        });
        return;
      }
    }
    next();
  };
}

export function createUploadRouter(
  requireSession: ReturnType<typeof createRequireSession>,
  service: UploadRoutesService | undefined,
  baseUrl?: string,
) {
  const router = express.Router();
  router.use(
    requireSession,
    requestPolicy(baseUrl),
    express.json({ limit: "1mb" }),
  );
  const handler =
    (action: RouteAction, status = 200): RequestHandler =>
    async (req, res, next) => {
      const owner = principalSchema.safeParse(res.locals.principal);
      if (!owner.success) {
        res
          .status(401)
          .json({ code: "UNAUTHENTICATED", message: "Sign in to continue." });
        return;
      }
      const controller = new AbortController();
      const disconnect = () => {
        if (!res.writableFinished) controller.abort();
      };
      req.once("aborted", disconnect);
      res.once("close", disconnect);
      const signal = AbortSignal.any([
        controller.signal,
        AbortSignal.timeout(120_000),
      ]);
      try {
        if (!service) throw new UploadError("upload_unavailable");
        const id =
          typeof req.params.uploadId === "string" ? req.params.uploadId : "";
        const result = await action(
          owner.data,
          id,
          req.body as unknown,
          signal,
        );
        if (signal.aborted) throw new UploadError("upload_unavailable");
        if (status === 204) res.status(204).end();
        else {
          const schema = req.path.endsWith("/parts/sign")
            ? signedPartsResponseSchema
            : uploadSessionResponseSchema;
          res.status(status).json(schema.parse(result));
        }
      } catch (error) {
        next(error);
      } finally {
        req.removeListener("aborted", disconnect);
        res.removeListener("close", disconnect);
      }
    };
  router.post(
    "/",
    handler(
      (principal, _id, body, signal) =>
        service!.create(principal, body, signal),
      201,
    ),
  );
  router.get(
    "/:uploadId",
    handler((principal, id, _body, signal) =>
      service!.get(principal, id, signal),
    ),
  );
  router.post(
    "/:uploadId/parts/sign",
    handler((principal, id, body, signal) =>
      service!.signParts(principal, id, body, signal),
    ),
  );
  router.post(
    "/:uploadId/complete",
    handler((principal, id, body, signal) =>
      service!.complete(principal, id, body, signal),
    ),
  );
  router.delete(
    "/:uploadId",
    handler(
      (principal, id, _body, signal) => service!.abort(principal, id, signal),
      204,
    ),
  );
  return router;
}

export function mediaStatusHandler(
  reader?: Pick<MediaStatusReader, "read">,
): RequestHandler {
  return async (req, res, next) => {
    try {
      const principal = principalSchema.parse(res.locals.principal);
      if (!reader) throw new UploadError("upload_unavailable");
      const id =
        typeof req.params.assetId === "string" ? req.params.assetId : "";
      res.set("Cache-Control", "no-store");
      res.json(
        mediaStatusResponseSchema.parse(await reader.read(principal, id)),
      );
    } catch (error) {
      next(error);
    }
  };
}

// Separate from validation: preparation has its own lifecycle and failure
// codes. Read-only, so it never creates work.
export function mediaPreparationHandler(
  reader?: Pick<MediaPreparationReader, "read">,
): RequestHandler {
  return async (req, res, next) => {
    try {
      const principal = principalSchema.parse(res.locals.principal);
      if (!reader) throw new UploadError("upload_unavailable");
      const id =
        typeof req.params.assetId === "string" ? req.params.assetId : "";
      res.set("Cache-Control", "no-store");
      res.json(
        mediaPreparationStatusResponseSchema.parse(
          await reader.read(principal, id),
        ),
      );
    } catch (error) {
      next(error);
    }
  };
}

export const uploadErrorHandler: express.ErrorRequestHandler = (
  error: unknown,
  _req,
  res,
  next,
) => {
  if (res.headersSent) {
    next(error);
    return;
  }
  let mapped = error;
  if (error instanceof InvalidUploadSession)
    mapped = new UploadError("invalid_upload");
  if (
    error instanceof UploadSessionStoreUnavailable ||
    error instanceof UploadStorageError
  ) {
    mapped = new UploadError(
      error instanceof UploadStorageError && error.code === "conflict"
        ? "upload_conflict"
        : "upload_unavailable",
    );
  }
  if (mapped instanceof UploadError) {
    const status = {
      invalid_upload: 400,
      upload_not_found: 404,
      upload_conflict: 409,
      file_too_large: 413,
      upload_unavailable: 503,
    }[mapped.code];
    res.status(status).json({ code: mapped.code, message: mapped.message });
    return;
  }
  // Invalid response shapes are internal errors, never echo Zod diagnostics.
  if (error instanceof ZodError) {
    res
      .status(500)
      .json({ code: "INTERNAL_ERROR", message: "Invalid service response." });
    return;
  }
  next(error);
};
