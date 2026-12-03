import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseEnvFile } from "dotenv";

// Turbo runs package scripts from the package directory, but resolve paths
// explicitly so this script also works when invoked directly.
const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tsx = join(
  packageDir,
  "node_modules",
  ".bin",
  process.platform === "win32" ? "tsx.cmd" : "tsx",
);

// The worker requires an existing absolute temp directory. Read .env only to
// decide whether it already supplies one: the children still load .env
// themselves, and dotenv never overrides a variable passed explicitly.
const envPath = join(packageDir, ".env");
const fileEnv = existsSync(envPath) ? parseEnvFile(readFileSync(envPath)) : {};
const configuredTemp = (
  process.env.MEDIA_TEMP_DIR ??
  fileEnv.MEDIA_TEMP_DIR ??
  ""
).trim();
const mediaTemp = configuredTemp || join(tmpdir(), "video-ai-media");

if (!isAbsolute(mediaTemp)) {
  console.error("[dev] MEDIA_TEMP_DIR must be an absolute path.");
  process.exit(1);
}

try {
  mkdirSync(mediaTemp, { recursive: true });
} catch {
  console.error("[dev] could not create the media temp directory.");
  process.exit(1);
}

const childEnv = { ...process.env };
if (!configuredTemp) {
  childEnv.MEDIA_TEMP_DIR = mediaTemp;
  console.info(`[dev] MEDIA_TEMP_DIR not set; using ${mediaTemp}`);
}

// The API is watched. The dispatcher and worker run once so an edit cannot
// kill an attempt mid-download or mid-extraction; restart dev after changing
// job code. All workers are single processes on purpose: each must keep
// concurrency one.
const definitions = [
  { name: "api", args: ["watch", "src/index.ts"] },
  { name: "dispatcher", args: ["src/dispatcher.ts"] },
  { name: "worker", args: ["src/worker.ts"] },
  { name: "transcription-worker", args: ["src/transcription-worker.ts"] },
  { name: "curation-worker", args: ["src/curation-worker.ts"] },
];

const children = new Map();
let stopping = false;
let exitCode = 0;

function shutdown(code) {
  exitCode = Math.max(exitCode, code);
  if (stopping) return;
  stopping = true;
  if (children.size === 0) {
    process.exit(exitCode);
    return;
  }
  // Children are not detached, so Turbo's interrupt also reaches them. The
  // extra SIGTERM makes a direct `node scripts/dev.mjs` stop the same way.
  for (const [name, child] of children) {
    console.info(`[dev] stopping ${name}`);
    child.kill("SIGTERM");
  }
  const force = setTimeout(() => {
    for (const child of children.values()) child.kill("SIGKILL");
  }, 10_000);
  force.unref();
}

for (const { name, args } of definitions) {
  console.info(`[dev] starting ${name}`);
  const child = spawn(tsx, args, {
    cwd: packageDir,
    env: childEnv,
    stdio: "inherit",
  });
  children.set(name, child);

  child.once("error", (error) => {
    children.delete(name);
    console.error(`[dev] could not start ${name}: ${error.message}`);
    shutdown(1);
  });

  child.once("exit", (code, signal) => {
    children.delete(name);
    if (stopping) {
      if (children.size === 0) process.exit(exitCode);
      return;
    }
    const reason = signal ? `signal ${signal}` : `code ${code}`;
    console.error(`[dev] ${name} exited with ${reason}; stopping the rest`);
    shutdown(code !== null && code > 0 ? code : 1);
  });
}

process.once("SIGINT", () => shutdown(130));
process.once("SIGTERM", () => shutdown(143));
