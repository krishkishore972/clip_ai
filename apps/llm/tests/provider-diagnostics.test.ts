import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  createCurator,
  CurationError,
  safeProviderStatus,
  type Complete,
} from "../src/tasks/curate.js";
import { createRanker } from "../src/tasks/rank-curation.js";

test("provider status extraction rejects raw content and non-HTTP status values", () => {
  assert.equal(safeProviderStatus({ status: 429, message: "private" }), 429);
  for (const value of [
    undefined,
    { status: "401" },
    { status: 999 },
    { status: NaN },
    { message: "private" },
  ])
    assert.equal(safeProviderStatus(value), undefined);
});

for (const task of ["curate", "rank"] as const) {
  test(`${task} retains only provider HTTP status on failure`, async () => {
    const complete: Complete = async () => {
      throw {
        status: 401,
        message: "private transcript",
        headers: { authorization: "secret" },
      };
    };
    const operation =
      task === "curate"
        ? await createCurator(
            {
              promptPath: fileURLToPath(
                new URL("../src/prompts/curate/v2.md", import.meta.url),
              ),
            },
            complete,
          )
        : await createRanker(
            fileURLToPath(
              new URL("../src/prompts/rank/v1.md", import.meta.url),
            ),
            complete,
          );
    const input =
      task === "curate"
        ? {
            transcriptHash: `sha256:${"a".repeat(64)}`,
            words: [{ index: 0, text: "example", startMs: 0, endMs: 1000 }],
            constraints: {
              candidateCount: 1,
              minDurationMs: 1,
              maxDurationMs: 1000,
            },
          }
        : {
            transcriptHash: `sha256:${"a".repeat(64)}`,
            candidateCount: 1,
            candidates: [
              {
                id: "r0-1",
                title: "Title",
                hook: "Hook",
                excerpt: "Example",
                startMs: 0,
                endMs: 1000,
              },
            ],
          };
    await assert.rejects(operation(input), (error: unknown) => {
      assert.ok(error instanceof CurationError);
      assert.equal(error.code, "PROVIDER_FAILED");
      assert.equal(error.providerStatus, 401);
      assert.doesNotMatch(
        JSON.stringify(error),
        /private|transcript|headers|authorization|secret/,
      );
      return true;
    });
  });
}
