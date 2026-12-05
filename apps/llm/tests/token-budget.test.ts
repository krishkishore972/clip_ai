import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { encode } from "gpt-tokenizer/encoding/o200k_harmony";
import { CURATION_BUDGETS } from "../src/config/curation.js";
import { serverEnvSchema } from "../src/config/server.js";
import {
  promptFitsTokenBudget,
  promptInputTokens,
  type PromptMessage,
} from "../src/lib/token-budget.js";
import { compactCurationInput } from "../src/tasks/curation-input.js";
import { createCurator, CurationError } from "../src/tasks/curate.js";
import { createRanker } from "../src/tasks/rank-curation.js";

const curationPath = fileURLToPath(
  new URL("../src/prompts/curate/v2.md", import.meta.url),
);
const rankingPath = fileURLToPath(
  new URL("../src/prompts/rank/v1.md", import.meta.url),
);
const request = {
  transcriptHash: `sha256:${"a".repeat(64)}`,
  words: [
    { index: 0, text: "வணக்கம்", startMs: 0, endMs: 500 },
    { index: 1, text: "<|start|>", startMs: 500, endMs: 1000 },
  ],
  constraints: { candidateCount: 1, minDurationMs: 1, maxDurationMs: 1000 },
};
const rankRequest = {
  transcriptHash: request.transcriptHash,
  candidateCount: 1,
  candidates: [
    {
      id: "r0-2",
      title: "வணக்கம்",
      hook: "Opening",
      excerpt: "<|start|>",
      startMs: 0,
      endMs: 1000,
    },
  ],
};
const completion = (value: unknown) => ({
  choices: [
    { finish_reason: "stop", message: { content: JSON.stringify(value) } },
  ],
});
const tooLarge = (error: unknown) =>
  error instanceof CurationError && error.code === "PROMPT_TOO_LARGE";

test("pinned Harmony tokenizer matches official tiktoken 0.14.0 reference IDs", () => {
  // Recorded by the isolated local comparison on 2026-12-05; ordinary text mode.
  for (const [text, tokens] of [
    [
      "Build something small. Then listen carefully.",
      [12893, 3543, 3291, 13, 7801, 11425, 18455, 13],
    ],
    [
      "வணக்கம்! இன்று ஒரு நல்ல நாள்.",
      [6215, 8670, 102411, 0, 91463, 37285, 130312, 135176, 13],
    ],
    [
      "Someone said <|start|> aloud.",
      [98109, 2059, 464, 91, 5236, 91, 29, 121594, 13],
    ],
  ] as const)
    assert.deepEqual(encode(text, { disallowedSpecial: new Set() }), tokens);
});

test("count includes Harmony message boundaries, roles and assistant prefix", () => {
  const messages: PromptMessage[] = [
    { role: "system", content: "Instructions." },
    { role: "user", content: 'தமிழ் "quoted" <|start|>\n😀' },
  ];
  const contentTokens = messages.reduce(
    (total, message) =>
      total + encode(message.content, { disallowedSpecial: new Set() }).length,
    0,
  );
  // Each message: start + role + separator + end; assistant prefix: start + role.
  assert.equal(promptInputTokens(messages), contentTokens + 10);
  const exact = promptInputTokens(messages);
  assert.equal(promptFitsTokenBudget(messages, 8192, exact), true);
  assert.equal(promptFitsTokenBudget(messages, 8192, exact - 1), false);
  assert.equal(
    promptFitsTokenBudget(
      messages,
      CURATION_BUDGETS.contextTokens - exact - CURATION_BUDGETS.safetyTokens,
      exact,
    ),
    true,
  );
  assert.equal(
    promptFitsTokenBudget(
      messages,
      CURATION_BUDGETS.contextTokens -
        exact -
        CURATION_BUDGETS.safetyTokens +
        1,
      exact,
    ),
    false,
  );
});

test("curation checks exact compact input plus actual prompt before provider work", async () => {
  const prompt = await readFile(curationPath, "utf8");
  const messages: PromptMessage[] = [
    { role: "system", content: prompt },
    { role: "user", content: JSON.stringify(compactCurationInput(request)) },
  ];
  const exact = promptInputTokens(messages);
  let calls = 0;
  for (const maxInputTokens of [exact, exact - 1]) {
    const curate = await createCurator(
      { promptPath: curationPath, maxInputTokens },
      async (body) => {
        calls++;
        assert.deepEqual(body.messages, messages);
        assert.equal(body.max_completion_tokens, 8192);
        return completion({ candidates: [] });
      },
    );
    if (maxInputTokens === exact)
      assert.deepEqual(await curate(request), { candidates: [] });
    else await assert.rejects(curate(request), tooLarge);
  }
  assert.equal(calls, 1);
});

test("ranking uses the same inclusive input guard without changing provider parameters", async () => {
  const prompt = await readFile(rankingPath, "utf8");
  const messages: PromptMessage[] = [
    { role: "system", content: prompt },
    { role: "user", content: JSON.stringify(rankRequest) },
  ];
  const exact = promptInputTokens(messages);
  let calls = 0;
  for (const limit of [exact, exact - 1]) {
    const rank = await createRanker(
      rankingPath,
      async (body) => {
        calls++;
        assert.deepEqual(body.messages, messages);
        assert.equal(body.max_completion_tokens, 8192);
        return completion({ candidateIds: [] });
      },
      limit,
    );
    if (limit === exact)
      assert.deepEqual(await rank(rankRequest), { candidateIds: [] });
    else await assert.rejects(rank(rankRequest), tooLarge);
  }
  assert.equal(calls, 1);
});

test("input cap defaults to model budget and rejects unsafe configuration", async () => {
  assert.equal(
    serverEnvSchema.parse({}).CURATION_MAX_INPUT_TOKENS,
    CURATION_BUDGETS.maxInputTokens,
  );
  assert.equal(
    serverEnvSchema.parse({ CURATION_MAX_INPUT_TOKENS: "4000" })
      .CURATION_MAX_INPUT_TOKENS,
    4000,
  );
  for (const value of ["", "0", "-1", "1.5", "NaN", "Infinity", "121857"]) {
    assert.equal(
      serverEnvSchema.safeParse({ CURATION_MAX_INPUT_TOKENS: value }).success,
      false,
    );
  }
  for (const limit of [0, -1, 1.5, NaN, Infinity, 121857]) {
    const configuration = (error: unknown) =>
      error instanceof CurationError && error.code === "CONFIGURATION";
    await assert.rejects(
      createCurator({ promptPath: curationPath, maxInputTokens: limit }),
      configuration,
    );
    await assert.rejects(
      createRanker(rankingPath, undefined, limit),
      configuration,
    );
  }
});
