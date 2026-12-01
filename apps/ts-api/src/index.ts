import "dotenv/config";
import express, { type RequestHandler } from "express";
import { errorHandler } from "./middleware/error-handler.js";
import { clerkMiddleware } from "@clerk/express";
import { authConfig } from "./config/auth.js";
import { getPrismaClient } from "./lib/prisma.js";

const prisma = getPrismaClient();
const app = express();

app.disable("x-powered-by");
app.use(
  clerkMiddleware({
    authorizedParties: authConfig.authorizedParties,
    ...(authConfig.audience ? { audience: authConfig.audience } : {}),
  }),
);

app.use(express.json({ limit: "1mb" }));

app.get("/healthz", (_req, res) => {
  res.status(204).end();
});

const notFound: RequestHandler = (_req, res) => {
  res.status(404).json({
    code: "NOT_FOUND",
    message: "Route not found",
  });
};

app.use(notFound);
app.use(errorHandler);

const port = Number(process.env.PORT ?? "8080");
const host = process.env.HOST ?? "127.0.0.1";

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error("PORT must be an integer between 1 and 65535");
}

const server = app.listen(port, host, () => {
  console.log(`API listening on http://${host}:${port}`);
});

server.on("error", async (error) => {
  console.error("Server failed:", error.message);
  process.exitCode = 1;
  try {
    await prisma.$disconnect();
  } catch {
    console.error("Database cleanup failed");
  }
});

let shuttingDown = false;

function shutdown(): void {
  if (shuttingDown) {
    return;
  }

  shuttingDown = true;
  console.log("Shutting down");

  const timeout = setTimeout(() => {
    server.closeAllConnections();
    process.exit(1);
  }, 10_000);

  timeout.unref();

  server.close(async (error) => {
    try {
      await prisma.$disconnect();
      process.exitCode = error ? 1 : 0;
    } catch {
      console.error("Database cleanup failed");
      process.exitCode = 1;
    } finally {
      clearTimeout(timeout);
    }
  });
}

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
