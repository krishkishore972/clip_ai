import express, { type RequestHandler } from "express";
import type { ClerkMiddlewareOptions } from "@clerk/express";
import { me } from "./handlers/me.js";
import { createClerkSessionMiddleware } from "./middleware/clerk-session.js";
import { errorHandler } from "./middleware/error-handler.js";
import { requireSession } from "./middleware/require-session.js";
import {
  createResolvePrincipal,
  type UserResolver,
} from "./middleware/resolve-principal.js";
import {
  createAccountDiagnostics,
  type AccountDiagnostic,
} from "./middleware/account-diagnostics.js";
import { toNodeHandler } from "better-auth/node";
import { auth } from "./lib/auth.js";

interface AppOptions {
  clerk?: Pick<ClerkMiddlewareOptions, "jwtKey">;
  resolveUser?: UserResolver;
  accountDiagnostics?: (diagnostic: AccountDiagnostic) => void;
}

export function createApp(options: AppOptions = {}) {
  const app = express();

  app.disable("x-powered-by");  
  app.all("/api/auth/{*any}", toNodeHandler(auth));
  app.use(express.json({ limit: "1mb" }));

  app.get("/healthz", (_req, res) => {
    res.status(204).end();
  });

  app.get(
    "/me",
    requireSession,
    createResolvePrincipal(options.resolveUser),
    me,
  );

  const notFound: RequestHandler = (_req, res) => {
    res.status(404).json({
      code: "NOT_FOUND",
      message: "Route not found",
    });
  };

  app.use(notFound);
  app.use(errorHandler);

  return app;
}
