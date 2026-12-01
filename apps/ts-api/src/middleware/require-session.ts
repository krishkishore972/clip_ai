import { getAuth } from "@clerk/express";
import type { RequestHandler } from "express";
import { authConfig } from "../config/auth.js";

export const requireSession: RequestHandler = (req, res, next) => {
  res.setHeader("Cache-Control", "no-store");

  // Preserve the API's bearer-token-only policy.
  const authorization = req.get("authorization");
  const match = authorization?.match(/^Bearer\s+(\S+)$/i);
  const authorizationCount = req.rawHeaders.filter(
    (value, index) =>
      index % 2 === 0 && value.toLowerCase() === "authorization",
  ).length;

  if (authorizationCount !== 1 || !match || match[1].length > 16_384) {
    res.setHeader("WWW-Authenticate", "Bearer");
    res.status(401).json({
      code: "UNAUTHENTICATED",
      message: "Sign in to continue.",
    });
    return;
  }

  const auth = getAuth(req);

  if (
    !auth.isAuthenticated ||
    !auth.userId ||
    !auth.sessionId ||
    auth.sessionClaims?.iss !== authConfig.issuer ||
    (auth.sessionClaims.sts !== undefined &&
      auth.sessionClaims.sts !== "active")
  ) {
    res.setHeader("WWW-Authenticate", "Bearer");
    res.status(401).json({
      code: "UNAUTHENTICATED",
      message: "Sign in to continue.",
    });
    return;
  }

  next();
};
