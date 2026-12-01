import type { RequestHandler } from "express";
import { z } from "zod";

const clerkReasonSchema = z.enum([
  "token-invalid-authorized-parties",
  "token-invalid-issuer",
  "token-invalid-signature",
  "token-expired",
  "session-token-expired",
  "token-not-active-yet",
  "token-iat-in-the-future",
  "secret-key-invalid",
  "jwk-remote-failed-to-load",
  "jwk-remote-invalid",
  "jwk-remote-missing",
  "jwk-failed-to-resolve",
]);

export type AccountReason =
  | "ACCOUNT_READY"
  | "CLERK_AUTHORIZED_PARTY_REJECTED"
  | "CLERK_ISSUER_REJECTED"
  | "CLERK_SIGNATURE_REJECTED"
  | "CLERK_TOKEN_EXPIRED"
  | "CLERK_TOKEN_TIME_REJECTED"
  | "CLERK_KEY_CONFIGURATION"
  | "CLERK_SIGNING_KEY_UNAVAILABLE"
  | "SESSION_REJECTED"
  | "IDENTITY_UNAVAILABLE"
  | "SERVER_ERROR"
  | "UNEXPECTED_REDIRECT"
  | "REQUEST_REJECTED"
  | "REQUEST_ABORTED";

export interface AccountDiagnostic {
  event: "account_setup";
  method: "GET";
  path: "/me";
  status: number;
  authorizationPresent: boolean;
  reason: AccountReason;
}

export function accountReason(
  status: number,
  sdkReason: unknown,
): AccountReason {
  if (status === 200) return "ACCOUNT_READY";
  if (status === 503) return "IDENTITY_UNAVAILABLE";
  if (status >= 500) return "SERVER_ERROR";
  if (status >= 300 && status < 400) return "UNEXPECTED_REDIRECT";
  if (status !== 401) return "REQUEST_REJECTED";

  const result = clerkReasonSchema.safeParse(sdkReason);

  if (!result.success) return "SESSION_REJECTED";

  switch (result.data) {
    case "token-invalid-authorized-parties":
      return "CLERK_AUTHORIZED_PARTY_REJECTED";
    case "token-invalid-issuer":
      return "CLERK_ISSUER_REJECTED";
    case "token-invalid-signature":
      return "CLERK_SIGNATURE_REJECTED";
    case "token-expired":
    case "session-token-expired":
      return "CLERK_TOKEN_EXPIRED";
    case "token-not-active-yet":
    case "token-iat-in-the-future":
      return "CLERK_TOKEN_TIME_REJECTED";
    case "secret-key-invalid":
      return "CLERK_KEY_CONFIGURATION";
    default:
      return "CLERK_SIGNING_KEY_UNAVAILABLE";
  }
}

export function createAccountDiagnostics(
  report: (diagnostic: AccountDiagnostic) => void = (diagnostic) => {
    console.info(JSON.stringify(diagnostic));
  },
): RequestHandler {
  return (req, res, next) => {
    if (req.method !== "GET" || req.path !== "/me") {
      next();
      return;
    }

    const authorizationPresent = req.get("authorization") !== undefined;
    let reported = false;

    const complete = (aborted: boolean) => {
      if (reported) return;
      reported = true;

      report({
        event: "account_setup",
        method: "GET",
        path: "/me",
        status: aborted ? 0 : res.statusCode,
        authorizationPresent,
        reason: aborted
          ? "REQUEST_ABORTED"
          : accountReason(res.statusCode, res.getHeader("x-clerk-auth-reason")),
      });
    };

    res.once("finish", () => complete(false));
    res.once("close", () => complete(!res.writableFinished));
    next();
  };
}
