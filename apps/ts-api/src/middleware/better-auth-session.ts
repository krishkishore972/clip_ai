import { fromNodeHeaders } from "better-auth/node";
import type { Request, RequestHandler } from "express";
import { principalSchema, type Principal } from "../auth/schemas.js";
import { auth } from "../lib/auth.js";

export interface PrincipalLocals {
  principal?: Principal;
}

// Only the fields this API needs. Better Auth returns more, but the session
// reader is injected in tests, so keep the boundary small and explicit.
export interface VerifiedSession {
  user?: { id?: unknown };
}

export type SessionReader = (
  headers: Headers,
) => Promise<VerifiedSession | null>;

export const readBetterAuthSession: SessionReader = (headers) =>
  auth.api.getSession({ headers });

type SessionMiddleware = RequestHandler<
  Record<string, string>,
  unknown,
  unknown,
  Request["query"],
  PrincipalLocals
>;

export function createRequireSession(
  readSession: SessionReader = readBetterAuthSession,
): SessionMiddleware {
  // Register after the Better Auth handler; this guard never trusts identity
  // from request JSON, query parameters or custom headers.
  return async (req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    delete res.locals.principal;

    let session: VerifiedSession | null;

    try {
      session = await readSession(fromNodeHeaders(req.headers));
    } catch {
      // Never surface adapter errors: they can contain SQL or connection data.
      res.status(503).json({
        code: "identity_unavailable",
        message: "User account is temporarily unavailable.",
      });
      return;
    }

    const principal = principalSchema.safeParse({ userId: session?.user?.id });

    if (!principal.success) {
      res.status(401).json({
        code: "UNAUTHENTICATED",
        message: "Sign in to continue.",
      });
      return;
    }

    res.locals.principal = principal.data;
    next();
  };
}

export const requireSession = createRequireSession();
