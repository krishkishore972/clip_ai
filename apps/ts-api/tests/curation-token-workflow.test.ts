import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Express } from "express";
import { withHttpApp } from "./helpers/http.js";
import {
  createCurationClient,
  createRankingClient,
} from "../src/curation/client.js";
import { CurationProcessor } from "../src/curation/processor.js";
import type { CurationClaim, CurationOutcome } from "../src/curation/store.js";

// Dynamic URLs keep the other service's sources out of the API compiler.
const taskUrl = new URL("../../llm/src/tasks/curate.ts", import.meta.url).href;
const httpUrl = new URL("../../llm/src/http/app.ts", import.meta.url).href;
const budgetUrl = new URL("../../llm/src/lib/token-budget.ts", import.meta.url)
  .href;

for (const mode of [
  "token-limit",
  "provider-413",
  "irreducible-overlap",
  "leaf-cap",
  "call-cap",
  "cancelled",
  "unavailable",
] as const) {
  test(`tokenizer workflow ${mode}: real service checks, bounded subdivision and atomic finish`, async (t) => {
    t.mock.method(console, "info", () => {});
    const task = (await import(taskUrl)) as {
      createCurator(
        options: { promptPath: string; maxInputTokens?: number },
        complete: (request: {
          messages: { role: "system" | "user"; content: string }[];
        }) => Promise<unknown>,
      ): Promise<(input: unknown, signal?: AbortSignal) => Promise<unknown>>;
      CurationError: new (code: "PROVIDER_FAILED", status: number) => Error;
    };
    const http = (await import(httpUrl)) as {
      createApp(service: {
        token: string;
        curate(input: unknown, signal: AbortSignal): Promise<unknown>;
        rank(input: unknown, signal: AbortSignal): Promise<unknown>;
      }): Express;
    };
    const budget = (await import(budgetUrl)) as {
      promptInputTokens(
        messages: { role: "system" | "user"; content: string }[],
      ): number;
    };
    const size = mode === "irreducible-overlap" ? 3 : 400;
    const assetId = "a".repeat(32);
    const words = Array.from(
      { length: mode === "leaf-cap" || mode === "call-cap" ? 128 : size },
      (_, index) => ({
        word: `word${index}`,
        startMs: index * 100,
        endMs: index * 100 + 50,
      }),
    );
    const bytes = Buffer.from(
      JSON.stringify({
        schemaVersion: 1,
        assetId,
        sourceDurationMs: 100_000,
        words,
      }),
    );
    const claim: CurationClaim = {
      assetId,
      bucket: "bucket",
      key: "transcript.json",
      sha256: createHash("sha256").update(bytes).digest("hex"),
      sizeBytes: bytes.length,
      wordCount: words.length,
      sourceDurationMs: 100_000,
      token: "b".repeat(32),
      attempt: 1,
      constraints: {
        candidateCount: 2,
        minDurationMs: 1,
        maxDurationMs:
          mode === "leaf-cap" ? 6300 : mode === "call-cap" ? 1 : 1000,
      },
    };
    const promptPath = fileURLToPath(
      new URL("../../llm/src/prompts/curate/v2.md", import.meta.url),
    );
    const maxInputTokens = budget.promptInputTokens([
      { role: "system", content: await readFile(promptPath, "utf8") },
      {
        role: "user",
        content: JSON.stringify({
          transcriptHash: `sha256:${claim.sha256}`,
          words: words.slice(0, 80).map((word) => word.word),
          startsMs: words.slice(0, 80).map((word) => word.startMs),
          endsMs: words.slice(0, 80).map((word) => word.endMs),
          constraints: claim.constraints,
        }),
      },
    ]);
    const controller = new AbortController();
    const completed = new Set<string>();
    let providerCalls = 0;
    let httpCalls = 0;
    let cleaned = 0;
    const outcomes: CurationOutcome[] = [];
    const curate = await task.createCurator(
      {
        promptPath,
        ...(mode === "token-limit" ? { maxInputTokens } : {}),
      },
      async (request) => {
        providerCalls++;
        const input = JSON.parse(String(request.messages[1]!.content)) as {
          words: string[];
        };
        if (mode === "cancelled") {
          controller.abort();
          throw new task.CurationError("PROVIDER_FAILED", 413);
        }
        if (mode === "unavailable") throw { status: 503 };
        if (
          mode === "irreducible-overlap" ||
          mode === "leaf-cap" ||
          (mode === "call-cap" && input.words.length > 1) ||
          (mode === "provider-413" && input.words.length > 80)
        )
          throw { status: 413 };
        if (mode === "token-limit")
          assert.ok(
            budget.promptInputTokens(request.messages) <= maxInputTokens,
          );
        const key = `${input.words[0]}:${input.words.length}`;
        assert.equal(
          completed.has(key),
          false,
          "completed chunks must not replay",
        );
        completed.add(key);
        assert.equal(outcomes.length, 0);
        const end = input.words.length;
        return {
          choices: [
            {
              finish_reason: "stop",
              message: {
                content: JSON.stringify({
                  candidates:
                    mode === "call-cap"
                      ? []
                      : [
                          {
                            startWordIndex: end - 1,
                            endWordIndexExclusive: end,
                            title: "Title",
                            hook: "Hook",
                            reason: "Reason",
                          },
                        ],
                }),
              },
            },
          ],
        };
      },
    );
    const token = "t".repeat(32);
    const app = http.createApp({
      token,
      curate: async (input, signal) => {
        httpCalls++;
        return curate(input, signal);
      },
      rank: async (raw) => {
        const input = raw as {
          candidateCount: number;
          candidates: { id: string }[];
        };
        return {
          candidateIds: input.candidates
            .slice(-input.candidateCount)
            .map((item) => item.id),
        };
      },
    });
    const root = await mkdtemp("/tmp/opencode/token-workflow-");
    const path = join(root, "transcript.json");
    await writeFile(path, bytes);
    try {
      await withHttpApp(app, async (url) => {
        const config = {
          CURATION_SERVICE_URL: `${url}/internal/curate`,
          CURATION_SERVICE_TOKEN: token,
        };
        await new CurationProcessor({
          store: {
            claim: async () => claim,
            finish: async (_claim, outcome) => {
              outcomes.push(outcome);
            },
          },
          downloader: {
            download: async () => ({
              path,
              directory: root,
              sizeBytes: bytes.length,
              cleanup: async () => {
                cleaned++;
              },
            }),
          },
          curate: createCurationClient(config),
          rank: createRankingClient(config),
          report: () => {},
        }).process({ assetId }, controller.signal);
      });
      assert.equal(cleaned, 1);
      assert.equal(outcomes.length, 1);
      const result = outcomes[0]!;
      if (mode === "token-limit" || mode === "provider-413") {
        assert.equal(result.kind, "ready");
        if (result.kind !== "ready") return;
        assert.ok(completed.size > 1);
        assert.ok(httpCalls > completed.size);
        if (mode === "token-limit") assert.equal(providerCalls, completed.size);
        else assert.ok(providerCalls > completed.size);
        assert.equal(
          result.candidates.at(-1)?.endWordIndexExclusive,
          words.length,
        );
        assert.equal(
          result.candidates.at(-1)?.startMs,
          (words.length - 1) * 100,
        );
      } else {
        assert.equal(result.kind, "failed");
        if (result.kind !== "failed") return;
        if (mode === "call-cap") {
          assert.equal(httpCalls, 96);
          assert.equal(result.code, "CURATION_CALL_LIMIT");
          assert.equal(result.retryable, false);
        } else {
          assert.equal(httpCalls, 1);
          if (mode === "leaf-cap") {
            assert.equal(result.code, "CURATION_CHUNK_LIMIT");
            assert.equal(result.retryable, false);
          }
          if (mode === "irreducible-overlap") {
            assert.equal(result.code, "CURATION_CHUNK_DENSE");
            assert.equal(result.retryable, false);
          }
          if (mode === "unavailable") {
            assert.equal(result.code, "CURATION_SERVICE_UNAVAILABLE");
            assert.equal(result.retryable, true);
          }
        }
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}
