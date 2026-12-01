import { clerkMiddleware, type ClerkMiddlewareOptions } from "@clerk/express";
import type { RequestHandler } from "express";
import { authConfig } from "../config/auth.js";

export function createClerkSessionMiddleware(
  options: Pick<ClerkMiddlewareOptions, "jwtKey"> = {},
): RequestHandler {
  // jwtKey supports offline verification tests; production uses Clerk keys.
  return clerkMiddleware({
    ...options,
    authorizedParties: authConfig.authorizedParties,
    ...(authConfig.audience ? { audience: authConfig.audience } : {}),
  });
}
