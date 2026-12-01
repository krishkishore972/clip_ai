import express, { type RequestHandler } from "express";
import { toNodeHandler } from "better-auth/node";
import { me } from "./handlers/me.js";
import {
  createRequireSession,
  type SessionReader,
} from "./middleware/better-auth-session.js";
import { errorHandler } from "./middleware/error-handler.js";
import { auth } from "./lib/auth.js";

interface AppOptions {
  readSession?: SessionReader;
}

export function createApp(options: AppOptions = {}) {
  const app = express();

  app.disable("x-powered-by");
  // Better Auth must receive the raw request body before the JSON parser.
  app.all("/api/auth/{*any}", toNodeHandler(auth));
  app.use(express.json({ limit: "1mb" }));

  app.get("/healthz", (_req, res) => {
    res.status(204).end();
  });

  app.get("/me", createRequireSession(options.readSession), me);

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
