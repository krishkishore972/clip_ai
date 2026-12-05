import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import {
  CHUNK_BUDGETS,
  planCurationChunks,
  compactRequestBytes,
  mapChunkCandidates,
  deduplicateCandidates,
  curationCallBudget,
  splitCurationChunk,
} from "../src/curation/chunks.js";
import {
  buildCurationRequest,
  CurationFailure,
  type CurationRequest,
  type Candidate,
} from "../src/curation/contracts.js";
import {
  rankCandidates,
  validateRanking,
  rankingItem,
  type RankRequest,
} from "../src/curation/ranking.js";

function full(count: number, text = "word"): CurationRequest {
  return {
    transcriptHash: `sha256:${"a".repeat(64)}`,
    words: Array.from({ length: count }, (_, index) => ({
      index,
      text,
      startMs: index * 100,
      endMs: index * 100 + 50,
    })),
    constraints: { candidateCount: 2, minDurationMs: 1, maxDurationMs: 2000 },
  };
}
const proposal = {
  startWordIndex: 0,
  endWordIndexExclusive: 1,
  title: "Title",
  hook: "Hook",
  reason: "Reason",
};

test("long transcript chunks are bounded, sequentially indexed and cover every word", () => {
  const input = full(13001, 'こんにちは"\\word');
  const before = structuredClone(input);
  const chunks = planCurationChunks(input);
  assert.ok(chunks.length > 1);
  const covered = new Set<number>();
  for (const chunk of chunks) {
    assert.ok(chunk.request.words.length <= CHUNK_BUDGETS.maxWords);
    assert.ok(
      compactRequestBytes(chunk.request) <= CHUNK_BUDGETS.maxCompactBytes,
    );
    assert.ok(
      Buffer.byteLength(JSON.stringify(chunk.request)) <=
        CHUNK_BUDGETS.maxWireBytes,
    );
    chunk.request.words.forEach((word, index) => {
      assert.equal(word.index, index);
      assert.equal(word.text, input.words[chunk.startIndex + index]!.text);
      covered.add(chunk.startIndex + index);
    });
  }
  assert.equal(covered.size, input.words.length);
  for (let index = 1; index < chunks.length; index++) {
    const previous = chunks[index - 1]!;
    const chunk = chunks[index]!;
    const boundary = previous.startIndex + previous.request.words.length;
    assert.ok(chunk.startIndex < boundary);
    assert.ok(
      input.words[chunk.startIndex]!.startMs <=
        input.words[boundary]!.startMs - input.constraints.maxDurationMs,
    );
  }
  const last = chunks.at(-1)!;
  const globalIndex = 13000;
  const mapped = mapChunkCandidates(
    {
      candidates: [
        {
          ...proposal,
          startWordIndex: globalIndex - last.startIndex,
          endWordIndexExclusive: globalIndex - last.startIndex + 1,
        },
      ],
    },
    last,
    input,
  );
  assert.equal(mapped[0]?.startWordIndex, globalIndex);
  assert.equal(mapped[0]?.startMs, input.words[globalIndex]!.startMs);
  assert.deepEqual(input, before);
});

test("overlap permits a clip crossing a chunk boundary without changing source time", () => {
  const input = full(100);
  input.constraints.maxDurationMs = 500;
  const chunks = planCurationChunks(input, { ...CHUNK_BUDGETS, maxWords: 20 });
  const second = chunks[1]!;
  const mapped = mapChunkCandidates(
    {
      candidates: [
        {
          ...proposal,
          startWordIndex: 19 - second.startIndex,
          endWordIndexExclusive: 21 - second.startIndex,
        },
      ],
    },
    second,
    input,
  );
  assert.equal(mapped[0]?.startWordIndex, 19);
  assert.equal(mapped[0]?.endWordIndexExclusive, 21);
  assert.equal(mapped[0]?.startMs, 1900);
  assert.equal(mapped[0]?.endMs, 2050);
});

test("compact budget is inclusive and accounts for Unicode and JSON escaping", () => {
  const input = full(3, '😀"\\\n');
  input.constraints.maxDurationMs = 1;
  const exact = compactRequestBytes(input);
  assert.equal(
    planCurationChunks(input, {
      ...CHUNK_BUDGETS,
      maxCompactBytes: exact,
    }).length,
    1,
  );
  const chunks = planCurationChunks(input, {
    ...CHUNK_BUDGETS,
    maxCompactBytes: exact - 1,
  });
  assert.ok(chunks.length > 1);
  assert.ok(
    chunks.every((chunk) => compactRequestBytes(chunk.request) < exact),
  );
});

test("planned chunks fit actual unchanged LLM projection and full prompt serialization", async () => {
  const moduleUrl = new URL(
    "../../llm/src/tasks/curation-input.ts",
    import.meta.url,
  ).href;
  const service = (await import(moduleUrl)) as {
    compactCurationInput(request: CurationRequest): unknown;
  };
  const prompt = await readFile(
    new URL("../../llm/src/prompts/curate/v2.md", import.meta.url),
    "utf8",
  );
  for (const chunk of planCurationChunks(full(1000, '😀"\\\n'.repeat(16)))) {
    const content = JSON.stringify(service.compactCurationInput(chunk.request));
    assert.equal(
      Buffer.byteLength(content),
      compactRequestBytes(chunk.request),
    );
    const messages = [
      { role: "system", content: prompt },
      { role: "user", content },
    ];
    assert.ok(Buffer.byteLength(JSON.stringify(messages)) <= 100_000);
  }
});

test("dense input, excessive chunks and individual over-budget words fail before calls", () => {
  const input = full(100);
  assert.throws(
    () => planCurationChunks(input, { ...CHUNK_BUDGETS, maxWords: 2 }),
    CurationFailure,
  );
  input.constraints.maxDurationMs = 1;
  assert.throws(
    () =>
      planCurationChunks(input, {
        ...CHUNK_BUDGETS,
        maxWords: 2,
        maxChunks: 1,
      }),
    CurationFailure,
  );
  assert.throws(
    () => planCurationChunks(input, { ...CHUNK_BUDGETS, maxWireBytes: 1 }),
    CurationFailure,
  );
});

test("full transcript parser accepts 200000 words and rejects anything beyond the ceiling", () => {
  const input = full(200000);
  // Two-hour source maximum: densely placed words exercise the full parser,
  // independently of the stricter overlap/call planner budgets.
  const raw = {
    schemaVersion: 1,
    assetId: "a".repeat(32),
    sourceDurationMs: 7_200_000,
    words: input.words.map((word, index) => ({
      word: word.text,
      startMs: index,
      endMs: index + 1,
    })),
  };
  assert.equal(
    buildCurationRequest(
      raw,
      {
        assetId: raw.assetId,
        sha256: "b".repeat(64),
        wordCount: 200000,
        sourceDurationMs: raw.sourceDurationMs,
      },
      input.constraints,
    ).words.length,
    200000,
  );
  assert.throws(
    () =>
      buildCurationRequest(
        { ...raw, words: [...raw.words, raw.words[0]!] },
        {
          assetId: raw.assetId,
          sha256: "b".repeat(64),
          wordCount: 200001,
          sourceDurationMs: raw.sourceDurationMs,
        },
        input.constraints,
      ),
    CurationFailure,
  );
});

test("merge removes only exact duplicate ranges, preserving distinct overlaps", () => {
  const candidate = { ...proposal, startMs: 0, endMs: 50 };
  assert.deepEqual(
    deduplicateCandidates([
      candidate,
      { ...candidate, title: "Duplicate" },
      { ...candidate, endWordIndexExclusive: 2, endMs: 150 },
    ]),
    [candidate, { ...candidate, endWordIndexExclusive: 2, endMs: 150 }],
  );
});

test("ranking reduces a multi-batch pool to the requested total and keeps original ranges", async () => {
  const input = full(100);
  const pool: Candidate[] = Array.from({ length: 40 }, (_, index) => ({
    ...proposal,
    startWordIndex: index,
    endWordIndexExclusive: index + 1,
    startMs: index * 100,
    endMs: index * 100 + 50,
  }));
  let active = 0;
  let calls = 0;
  const selected = await rankCandidates(
    pool,
    input,
    async (request) => {
      assert.equal(active++, 0);
      calls++;
      assert.ok(request.candidates.length <= 16);
      await Promise.resolve();
      active--;
      return {
        candidateIds: request.candidates
          .slice(-request.candidateCount)
          .map((candidate) => candidate.id),
      };
    },
    new AbortController().signal,
  );
  assert.equal(selected.length, 2);
  assert.ok(calls > 1);
  assert.deepEqual(selected, pool.slice(-2));
});

test("rank validation rejects unknown, duplicate and excessive IDs; fewer/zero are allowed", () => {
  const input = full(2);
  const request: RankRequest = {
    transcriptHash: input.transcriptHash,
    candidateCount: 1,
    candidates: [rankingItem({ ...proposal, startMs: 0, endMs: 50 }, input)],
  };
  for (const value of [
    { candidateIds: ["unknown"] },
    { candidateIds: ["r0-1", "r0-1"] },
    { candidateIds: ["r0-1"], candidates: [] },
  ])
    assert.throws(() => validateRanking(value, request), CurationFailure);
  assert.deepEqual(validateRanking({ candidateIds: [] }, request), []);
  assert.deepEqual(validateRanking({ candidateIds: ["r0-1"] }, request), [
    "r0-1",
  ]);
});

test("ranking summaries bound Unicode without altering persisted candidate metadata", () => {
  const input = full(1, "😀".repeat(200));
  const candidate = {
    ...proposal,
    title: "😀".repeat(500),
    startMs: 0,
    endMs: 50,
  };
  const item = rankingItem(candidate, input);
  assert.equal(Array.from(item.title).length, 128);
  assert.equal(Array.from(item.excerpt).length, 128);
  assert.equal(Array.from(candidate.title).length, 500);
});

test("combined HTTP call cap and cancellation fail before another provider invocation", () => {
  const next = curationCallBudget();
  const signal = new AbortController().signal;
  for (let index = 0; index < 96; index++) next(signal);
  assert.throws(() => next(signal), CurationFailure);
  assert.throws(() => curationCallBudget()(AbortSignal.abort()));
});

test("subdivision keeps every word, source timestamp, overlap and nested global offset", () => {
  const input = full(200);
  const parent = {
    startIndex: 12000,
    request: input,
  };
  const before = structuredClone(parent);
  const children = splitCurationChunk(parent);
  assert.ok(children.length > 1);
  const covered = new Set<number>();
  for (const child of children) {
    assert.ok(child.request.words.length <= 100);
    child.request.words.forEach((word, index) => {
      const sourceIndex = child.startIndex - parent.startIndex + index;
      assert.deepEqual(word, { ...input.words[sourceIndex], index });
      covered.add(sourceIndex);
    });
  }
  assert.equal(covered.size, 200);
  assert.ok(children[1]!.startIndex < 12100);
  const grandchildren = splitCurationChunk(children[1]!);
  assert.equal(grandchildren[0]!.startIndex, children[1]!.startIndex);
  assert.deepEqual(parent, before);
  assert.throws(
    () => splitCurationChunk({ startIndex: 0, request: full(1) }),
    CurationFailure,
  );
  assert.throws(
    () => splitCurationChunk({ startIndex: 0, request: full(2) }),
    (error: unknown) =>
      error instanceof CurationFailure && error.code === "CURATION_CHUNK_DENSE",
  );
});

test("ranking shrinks only rejected batches and preserves earlier successful work", async () => {
  const input = full(100);
  const pool = Array.from({ length: 40 }, (_, index) => ({
    ...proposal,
    startWordIndex: index,
    endWordIndexExclusive: index + 1,
    startMs: index * 100,
    endMs: index * 100 + 50,
  }));
  const successful: string[] = [];
  const rejected: number[] = [];
  let calls = 0;
  const result = await rankCandidates(
    pool,
    input,
    async (request) => {
      calls++;
      if (calls > 1 && request.candidates.length > 8) {
        rejected.push(request.candidates.length);
        throw new CurationFailure("CURATION_REQUEST_TOO_LARGE");
      }
      successful.push(request.candidates.map((item) => item.id).join(","));
      return {
        candidateIds: request.candidates
          .slice(-request.candidateCount)
          .map((item) => item.id),
      };
    },
    new AbortController().signal,
  );
  assert.deepEqual(rejected, [16]);
  assert.equal(new Set(successful).size, successful.length);
  assert.deepEqual(result, pool.slice(-2));
});

test("ranking fails permanently if oversized batches cannot reduce the pool", async () => {
  const input = full(4);
  const pool = Array.from({ length: 4 }, (_, index) => ({
    ...proposal,
    startWordIndex: index,
    endWordIndexExclusive: index + 1,
    startMs: index * 100,
    endMs: index * 100 + 50,
  }));
  let calls = 0;
  await assert.rejects(
    rankCandidates(
      pool,
      input,
      async () => {
        calls++;
        throw new CurationFailure("CURATION_REQUEST_TOO_LARGE");
      },
      new AbortController().signal,
    ),
    (error: unknown) =>
      error instanceof CurationFailure &&
      error.code === "CURATION_RANK_BUDGET" &&
      !error.retryable,
  );
  assert.equal(calls, 2);
});

test("ranking tries the smallest reducing batch rather than halving below requested count", async () => {
  const input = full(8);
  input.constraints.candidateCount = 5;
  const pool = Array.from({ length: 8 }, (_, index) => ({
    ...proposal,
    startWordIndex: index,
    endWordIndexExclusive: index + 1,
    startMs: index * 100,
    endMs: index * 100 + 50,
  }));
  const sizes: number[] = [];
  const result = await rankCandidates(
    pool,
    input,
    async (request) => {
      sizes.push(request.candidates.length);
      if (request.candidates.length > 6)
        throw new CurationFailure("CURATION_REQUEST_TOO_LARGE");
      return {
        candidateIds: request.candidates
          .slice(-request.candidateCount)
          .map((item) => item.id),
      };
    },
    new AbortController().signal,
  );
  assert.deepEqual(sizes, [8, 6, 6, 6]);
  assert.equal(result.length, 5);
});
