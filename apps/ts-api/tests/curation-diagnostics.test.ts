import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createCurationClient,
  createRankingClient,
} from "../src/curation/client.js";
import {
  CurationFailure,
  type CurationRequest,
} from "../src/curation/contracts.js";

const config = {
  CURATION_SERVICE_URL: "http://127.0.0.1:8090/internal/curate",
  CURATION_SERVICE_TOKEN: "t".repeat(32),
};
const request: CurationRequest = {
  transcriptHash: `sha256:${"a".repeat(64)}`,
  words: [{ index: 0, text: "private transcript", startMs: 0, endMs: 1000 }],
  constraints: { candidateCount: 1, minDurationMs: 1, maxDurationMs: 1000 },
};

test("HTTP diagnostics retain only known status/code fields, without changing retry policy", async (t) => {
  const messages: string[] = [];
  t.mock.method(console, "info", (value: string) => {
    messages.push(value);
  });
  const client = createCurationClient(config, async () =>
    Response.json(
      {
        code: "PROVIDER_FAILED",
        providerStatus: 429,
        message: "private transcript and token",
        headers: { authorization: config.CURATION_SERVICE_TOKEN },
        url: "https://private.invalid",
      },
      { status: 502 },
    ),
  );
  await assert.rejects(
    client(request, new AbortController().signal),
    (error: unknown) => {
      assert.ok(error instanceof CurationFailure);
      assert.equal(error.code, "CURATION_SERVICE_UNAVAILABLE");
      assert.equal(error.retryable, true);
      return true;
    },
  );
  assert.deepEqual(
    messages.map((value) => JSON.parse(value)),
    [
      {
        component: "curation-client",
        event: "CURATION_HTTP_FAILED",
        operation: "curate",
        status: 502,
        serviceCode: "PROVIDER_FAILED",
        providerStatus: 429,
      },
    ],
  );
  assert.doesNotMatch(
    messages.join(""),
    /private|transcript|authorization|https|tttttt/,
  );
});

test("unknown service messages cannot enter ranking diagnostics", async (t) => {
  const messages: string[] = [];
  t.mock.method(console, "info", (value: string) => {
    messages.push(value);
  });
  const rank = createRankingClient(config, async () =>
    Response.json(
      {
        code: "private token",
        providerStatus: 999,
      },
      { status: 503 },
    ),
  );
  await assert.rejects(
    rank(
      {
        transcriptHash: request.transcriptHash,
        candidateCount: 1,
        candidates: [
          {
            id: "r0-1",
            title: "Title",
            hook: "Hook",
            excerpt: "private transcript",
            startMs: 0,
            endMs: 1000,
          },
        ],
      },
      new AbortController().signal,
    ),
    CurationFailure,
  );
  assert.deepEqual(JSON.parse(messages[0]!), {
    component: "curation-client",
    event: "CURATION_HTTP_FAILED",
    operation: "rank",
    status: 503,
    serviceCode: "UNKNOWN",
  });
  assert.doesNotMatch(messages.join(""), /private|token|999/);
});

test("malformed diagnostic fields never change permanent error classification", async (t) => {
  const messages: string[] = [];
  t.mock.method(console, "info", (value: string) => {
    messages.push(value);
  });
  const client = createCurationClient(config, async () =>
    Response.json(
      {
        code: "INVALID_RESPONSE",
        providerStatus: "private token",
      },
      { status: 502 },
    ),
  );
  await assert.rejects(
    client(request, new AbortController().signal),
    (error: unknown) => {
      assert.ok(error instanceof CurationFailure);
      assert.equal(error.code, "CURATION_RESPONSE_INVALID");
      assert.equal(error.retryable, false);
      return true;
    },
  );
  assert.deepEqual(JSON.parse(messages[0]!), {
    component: "curation-client",
    event: "CURATION_HTTP_FAILED",
    operation: "curate",
    status: 502,
    serviceCode: "INVALID_RESPONSE",
  });
});

for (const code of ["ECONNREFUSED", "private-host-secret"] as const) {
  test(`transport diagnostics allowlist ${code === "ECONNREFUSED" ? "known" : "unknown"} codes`, async (t) => {
    const messages: string[] = [];
    t.mock.method(console, "info", (value: string) => {
      messages.push(value);
    });
    const client = createCurationClient(config, async () => {
      throw new Error("private transcript", {
        cause: { code, url: "private" },
      });
    });
    await assert.rejects(
      client(request, new AbortController().signal),
      (error: unknown) => {
        assert.ok(error instanceof CurationFailure);
        assert.equal(error.retryable, true);
        return true;
      },
    );
    assert.deepEqual(JSON.parse(messages[0]!), {
      component: "curation-client",
      event: "CURATION_TRANSPORT_FAILED",
      operation: "curate",
      kind: "network",
      cancelled: false,
      ...(code === "ECONNREFUSED" ? { networkCode: code } : {}),
    });
    assert.doesNotMatch(messages.join(""), /private|transcript|url|secret/);
  });
}

for (const response of [
  { status: 413, code: "PROMPT_TOO_LARGE" },
  { status: 413, code: "BODY_TOO_LARGE" },
  { status: 502, code: "PROVIDER_FAILED", providerStatus: 413 },
]) {
  test(`oversized response ${JSON.stringify(response)} requests subdivision, not whole-job retry`, async (t) => {
    t.mock.method(console, "info", () => {});
    const client = createCurationClient(config, async () =>
      Response.json(response, { status: response.status }),
    );
    await assert.rejects(
      client(request, new AbortController().signal),
      (error: unknown) => {
        assert.ok(error instanceof CurationFailure);
        assert.equal(error.code, "CURATION_REQUEST_TOO_LARGE");
        assert.equal(error.retryable, false);
        return true;
      },
    );
  });
}
