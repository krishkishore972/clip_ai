import type { Request, RequestHandler } from "express";
import type { PrincipalLocals } from "../middleware/resolve-principal.js";
import { principalSchema } from "../auth/schemas.js";

export const me: RequestHandler<
  Record<string, string>,
  unknown,
  unknown,
  Request["query"],
  PrincipalLocals
> = (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const result = principalSchema.safeParse(res.locals.principal);

  if (!result.success) {
    res.setHeader("WWW-Authenticate", "Bearer");
    res.status(401).json({
      code: "UNAUTHENTICATED",
      message: "Sign in to continue.",
    });
    return;
  }

  res.json(result.data);
};
