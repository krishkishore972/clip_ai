import assert from "node:assert/strict";
import { test } from "node:test";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { createApp } from "../src/http/app.js";
import { createRanker } from "../src/tasks/rank-curation.js";
import { CurationError, createCurator } from "../src/tasks/curate.js";
import {
  rankingRequestSchema,
  rankingResponseSchema,
} from "../src/schemas/ranking.js";

const promptPath = fileURLToPath(
  new URL("../src/prompts/rank/v1.md", import.meta.url),
);
const input = {
  transcriptHash: `sha256:${"a".repeat(64)}`,
  candidateCount: 1,
  candidates: [
    {
      id: "r0-2",
      title: "Title",
      hook: "Hook",
      excerpt: "Example",
      startMs: 0,
      endMs: 1000,
    },
    {
      id: "r2-4",
      title: "Other",
      hook: "Hook",
      excerpt: "Other example",
      startMs: 1000,
      endMs: 2000,
    },
  ],
};
const completion = (value: unknown) => ({
  choices: [
    { finish_reason: "stop", message: { content: JSON.stringify(value) } },
  ],
});

test("rank adapter reuses the selected model, bounded provider options and known IDs", async () => {
  let calls = 0;
  const rank = await createRanker(promptPath, async (request, options) => {
    calls++;
    assert.equal(request.model, "openai/gpt-oss-120b");
    assert.equal(request.max_completion_tokens, 8192);
    assert.equal(options.timeout, 30_000);
    assert.equal(options.maxRetries, 1);
    assert.ok(options.signal);
    assert.ok(Buffer.byteLength(JSON.stringify(request.messages)) < 100_000);
    return completion({ candidateIds: ["r2-4"] });
  });
  assert.deepEqual(await rank(input), { candidateIds: ["r2-4"] });
  assert.equal(calls, 1);
});

for (const output of [
  { candidateIds: ["unknown"] },
  { candidateIds: ["r0-2", "r0-2"] },
  { candidateIds: ["r0-2", "r2-4"] },
  { candidateIds: ["r0-2"], unexpected: true },
]) {
  test(`rank rejects invalid selection ${JSON.stringify(output)}`, async () => {
    let calls = 0;
    const rank = await createRanker(promptPath, async () => {
      calls++;
      return completion(output);
    });
    await assert.rejects(rank(input), (error: unknown) => {
      assert.ok(error instanceof CurationError);
      assert.equal(error.code, "INVALID_RESPONSE");
      return true;
    });
    assert.equal(calls, 1);
  });
}

test("ranking permits zero selections, validates input and sanitizes failures", async () => {
  let calls = 0;
  const rank = await createRanker(promptPath, async () => {
    calls++;
    return completion({ candidateIds: [] });
  });
  assert.deepEqual(await rank(input), { candidateIds: [] });
  await assert.rejects(
    rank({ ...input, candidates: [...input.candidates, input.candidates[0]] }),
    CurationError,
  );
  await assert.rejects(rank(input, AbortSignal.abort()), CurationError);
  assert.equal(calls, 1);
  const failed = await createRanker(promptPath, async () => {
    throw new Error("secret transcript");
  });
  await assert.rejects(failed(input), (error: unknown) => {
    assert.ok(error instanceof CurationError);
    assert.doesNotMatch(error.message, /secret|transcript/);
    return true;
  });
});

test("ranking HTTP shares authentication and process capacity with curation", async () => {
  let release: (() => void) | undefined;
  let entered: (() => void) | undefined;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const token = "t".repeat(32);
  const app = createApp({
    token,
    curate: async () => ({ candidates: [] }),
    rank: async () => {
      entered!();
      await pending;
      return { candidateIds: ["r0-2"] };
    },
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}`;
  const headers = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  };
  try {
    const unauth = await fetch(`${url}/internal/curate/rank`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "invalid JSON",
    });
    assert.equal(unauth.status, 401);
    const operation = fetch(`${url}/internal/curate/rank`, {
      method: "POST",
      headers,
      body: JSON.stringify(input),
    });
    await started;
    const busy = await fetch(`${url}/internal/curate`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        transcriptHash: input.transcriptHash,
        words: [{ index: 0, text: "hello", startMs: 0, endMs: 1000 }],
        constraints: {
          candidateCount: 1,
          minDurationMs: 1,
          maxDurationMs: 1000,
        },
      }),
    });
    assert.equal(busy.status, 503);
    release!();
    const response = await operation;
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), { candidateIds: ["r0-2"] });
  } finally {
    release!();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("generated rank contract matches runtime Zod schemas", async () => {
  const spec = JSON.parse(
    await readFile(new URL("../openapi/ranking.json", import.meta.url), "utf8"),
  );
  assert.deepEqual(
    spec.components.schemas.RankingRequest,
    z.toJSONSchema(rankingRequestSchema),
  );
  assert.deepEqual(
    spec.components.schemas.RankingResponse,
    z.toJSONSchema(rankingResponseSchema),
  );
  assert.deepEqual(spec.security, [{ serviceToken: [] }]);
});

test("default curator accepts a byte-bounded chunk with escaped multilingual text", async () => {
  // Exercise the unchanged actual prompt/projection, not a guessed token count.
  const words = Array.from({ length: 300 }, (_, index) => ({
    index,
    text: '😀"\\\n'.repeat(10),
    startMs: index * 100,
    endMs: index * 100 + 50,
  }));
  const curate = await createCurator(
    {
      promptPath: fileURLToPath(
        new URL("../src/prompts/curate/v2.md", import.meta.url),
      ),
    },
    async (request) => {
      assert.ok(Buffer.byteLength(JSON.stringify(request.messages)) <= 100_000);
      return completion({ candidates: [] });
    },
  );
  await curate({
    transcriptHash: input.transcriptHash,
    words,
    constraints: { candidateCount: 1, minDurationMs: 1, maxDurationMs: 1000 },
  });
});
