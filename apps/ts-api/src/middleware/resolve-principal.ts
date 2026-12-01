import { getAuth } from "@clerk/express";
import type { Request, RequestHandler } from "express";
import {
  resolveUser,
  type Principal,
  type VerifiedIdentity,
} from "../auth/resolve-user.js";
import { authConfig } from "../config/auth.js";
import { principalSchema } from "../auth/schemas.js";

export interface PrincipalLocals {
  principal?: Principal;
}

export type UserResolver = (identity: VerifiedIdentity) => Promise<Principal>;

type PrincipalMiddleware = RequestHandler<
  Record<string, string>,
  unknown,
  unknown,
  Request["query"],
  PrincipalLocals
>;

// Resolver injection supports offline tests; production uses resolveUser.
export function createResolvePrincipal(
  resolver: UserResolver = resolveUser,
): PrincipalMiddleware {
  // Register after clerkMiddleware and requireSession, never as a session guard.
  return async (req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    delete res.locals.principal;

    // Missing Clerk middleware is a wiring error, handled by Express, not a
    // database failure. Never infer identity from request JSON or custom headers.
    const auth = getAuth(req, { acceptsToken: "session_token" });
    const issuer = auth.sessionClaims?.iss;

    if (
      !auth.isAuthenticated ||
      !auth.userId?.trim() ||
      !auth.sessionId ||
      issuer !== authConfig.issuer ||
      (auth.sessionClaims?.sts !== undefined &&
        auth.sessionClaims.sts !== "active")
    ) {
      res.setHeader("WWW-Authenticate", "Bearer");
      res.status(401).json({
        code: "UNAUTHENTICATED",
        message: "Sign in to continue.",
      });
      return;
    }

    let principal: Principal;

    try {
      const result = principalSchema.safeParse(
        await resolver({ issuer, subject: auth.userId }),
      );

      if (!result.success) {
        throw new Error("Missing internal user ID");
      }

      principal = result.data;
    } catch {
      res.status(503).json({
        code: "identity_unavailable",
        message: "User account is temporarily unavailable.",
      });
      return;
    }

    res.locals.principal = { userId: principal.userId };
    next();
  };
}

export const resolvePrincipal = createResolvePrincipal();
