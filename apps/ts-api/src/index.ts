import "dotenv/config";
import { createApp } from "./app.js";
import { getPrismaClient } from "./lib/prisma.js";
import { loadUploadConfig } from "./config/upload.js";
import { createS3Client } from "./lib/s3.js";
import { S3UploadStorage } from "./upload/s3-storage.js";
import { UploadSessionStore } from "./upload/session-store.js";
import { UploadSessionClaimStore } from "./upload/claim-store.js";
import { UploadCompletionStore } from "./upload/completion-store.js";
import { UploadService } from "./upload/service.js";
import { MediaStatusReader } from "./upload/media-status.js";
import { MediaPreparationReader } from "./upload/media-preparation.js";

// Configuration validation only; startup does not contact AWS.
const uploadConfig = loadUploadConfig(process.env);
const prisma = getPrismaClient();
const s3 = createS3Client(uploadConfig);
const uploads = new UploadService(
  new UploadSessionStore(prisma),
  new UploadSessionClaimStore(prisma),
  new S3UploadStorage(s3, uploadConfig.S3_BUCKET),
  new UploadCompletionStore(prisma),
  uploadConfig,
);
const app = createApp({
  uploads,
  mediaStatus: new MediaStatusReader(prisma),
  mediaPreparation: new MediaPreparationReader(prisma),
  apiBaseUrl: process.env.BETTER_AUTH_URL,
});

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
  } finally {
    s3.destroy();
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
      s3.destroy();
      clearTimeout(timeout);
    }
  });
}

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
