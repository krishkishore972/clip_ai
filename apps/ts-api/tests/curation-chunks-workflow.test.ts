import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Express } from "express";
import { withHttpApp } from "./helpers/http.js";
import { CurationProcessor } from "../src/curation/processor.js";
import {
  createCurationClient,
  createRankingClient,
} from "../src/curation/client.js";
import type { CurationRequest, Candidate } from "../src/curation/contracts.js";
import type { RankRequest } from "../src/curation/ranking.js";
import type { CurationClaim, CurationOutcome } from "../src/curation/store.js";

for (const mode of [
  "success",
  "chunk-failure",
  "rank-failure",
  "dense",
] as const) {
  test(`long transcript ${mode}: actual LLM routes, global indexes and atomic outcome`, async () => {
    const assetId = "a".repeat(32);
    const words = Array.from({ length: 13001 }, (_, index) => ({
      word: `word${index}`,
      startMs: mode === "dense" ? 0 : index * 100,
      endMs: mode === "dense" ? 50 : index * 100 + 50,
    }));
    const bytes = Buffer.from(
      JSON.stringify({
        schemaVersion: 1,
        assetId,
        sourceDurationMs: 2_000_000,
        audioStartMs: -17,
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
      sourceDurationMs: 2_000_000,
      token: "b".repeat(32),
      attempt: 1,
      constraints: { candidateCount: 2, minDurationMs: 1, maxDurationMs: 2000 },
    };
    const moduleUrl = new URL("../../llm/src/http/app.ts", import.meta.url)
      .href;
    const llm = (await import(moduleUrl)) as {
      createApp(service: {
        token: string;
        curate(
          input: CurationRequest,
          signal: AbortSignal,
        ): Promise<{ candidates: Omit<Candidate, "startMs" | "endMs">[] }>;
        rank(
          input: RankRequest,
          signal: AbortSignal,
        ): Promise<{ candidateIds: string[] }>;
      }): Express;
    };
    let maps = 0;
    let rankings = 0;
    let cleaned = 0;
    const outcomes: CurationOutcome[] = [];
    const token = "t".repeat(32);
    const app = llm.createApp({
      token,
      curate: async (input) => {
        maps++;
        assert.equal(outcomes.length, 0);
        assert.ok(input.words.length <= 6000);
        assert.equal(input.words[0]?.index, 0);
        const end =
          mode === "chunk-failure" && maps === 2 ? 999999 : input.words.length;
        return {
          candidates: [
            {
              startWordIndex: end - 1,
              endWordIndexExclusive: end,
              title: "Title",
              hook: "Hook",
              reason: "Reason",
            },
          ],
        };
      },
      rank: async (input) => {
        rankings++;
        assert.equal(outcomes.length, 0);
        return {
          candidateIds:
            mode === "rank-failure"
              ? ["unknown"]
              : input.candidates
                  .slice(-input.candidateCount)
                  .map((candidate) => candidate.id),
        };
      },
    });
    const root = await mkdtemp("/tmp/opencode/chunk-workflow-");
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
        }).process({ assetId });
      });
      assert.equal(cleaned, 1);
      assert.equal(outcomes.length, 1);
      const result = outcomes[0]!;
      if (mode === "success") {
        assert.ok(maps > 1);
        assert.ok(rankings > 0);
        assert.equal(result.kind, "ready");
        if (result.kind !== "ready") return;
        assert.equal(
          result.candidates.length,
          claim.constraints.candidateCount,
        );
        assert.equal(result.candidates.at(-1)?.endWordIndexExclusive, 13001);
        assert.equal(result.candidates.at(-1)?.startMs, 1_300_000);
      } else {
        assert.equal(result.kind, "failed");
        if (result.kind !== "failed") return;
        assert.equal(result.retryable, false);
        if (mode === "dense") assert.equal(maps, 0);
        if (mode === "chunk-failure") {
          assert.equal(maps, 2);
          assert.equal(rankings, 0);
        }
        if (mode === "rank-failure")
          assert.equal(result.code, "CURATION_RESPONSE_INVALID");
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}
