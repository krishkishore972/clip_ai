import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import { S3Client } from "@aws-sdk/client-s3";
import { loadUploadConfig } from "../src/config/upload.js";
import { createS3Client } from "../src/lib/s3.js";
import {
  S3UploadStorage,
  UploadStorageError,
} from "../src/upload/s3-storage.js";

const signal = () => new AbortController().signal;
const object = { key: "uploads/source.mp4", s3UploadId: "multipart-id" };
type Reply = {
  body?: string;
  statusCode?: number;
  headers?: Record<string, string>;
};

function fixture(replies: Reply[] = [], timeoutMs = 30_000) {
  const requests: {
    method: string;
    path: string;
    query: Record<string, unknown>;
    body: unknown;
    headers: Record<string, string>;
  }[] = [];
  const client = new S3Client({
    region: "us-east-1",
    credentials: { accessKeyId: "offline", secretAccessKey: "offline" },
    maxAttempts: 1,
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
    requestHandler: {
      async handle(request: {
        method: string;
        path: string;
        query: Record<string, unknown>;
        body?: unknown;
        headers: Record<string, string>;
      }) {
        requests.push({
          method: request.method,
          path: request.path,
          query: request.query,
          body: request.body,
          headers: request.headers,
        });
        const reply = replies.shift();
        assert.ok(reply, "Unexpected storage request");
        return {
          response: {
            statusCode: reply.statusCode ?? 200,
            headers: reply.headers ?? { "content-type": "application/xml" },
            body: Readable.from([reply.body ?? ""]),
          },
        };
      },
    },
  });
  return {
    client,
    requests,
    storage: new S3UploadStorage(client, "test-bucket", timeoutMs),
  };
}

function storageError(code: UploadStorageError["code"]) {
  return (error: unknown) => {
    assert.ok(error instanceof UploadStorageError);
    assert.equal(error.code, code);
    assert.equal(error.cause, undefined);
    return true;
  };
}

test("upload configuration fails safely without bucket/region and needs no upload token", () => {
  assert.throws(() => loadUploadConfig({}), /S3_BUCKET, AWS_REGION/);
  assert.throws(
    () => loadUploadConfig({ S3_BUCKET: " ", AWS_REGION: " " }),
    /S3_BUCKET, AWS_REGION/,
  );
  const config = loadUploadConfig({
    S3_BUCKET: "test-bucket",
    AWS_REGION: "us-east-1",
  });
  assert.equal(config.PART_SIZE_BYTES, 16_777_216);
  assert.equal(config.UPLOAD_SESSION_TTL_SECONDS, 86_400);
  const client = createS3Client(config);
  client.destroy(); // Construction is lazy and must not resolve credentials.
  assert.throws(
    () =>
      loadUploadConfig({
        S3_BUCKET: "test-bucket",
        AWS_REGION: "",
        S3_ENDPOINT: "private-invalid-endpoint",
      }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message.includes("private-invalid-endpoint"), false);
      return true;
    },
  );
  for (const overrides of [
    { PART_SIZE_BYTES: "5242879" },
    { PART_SIZE_BYTES: "16777217" },
    { MAX_UPLOAD_BYTES: "2000000001" },
  ]) {
    assert.throws(() =>
      loadUploadConfig({
        S3_BUCKET: "test-bucket",
        AWS_REGION: "us-east-1",
        ...overrides,
      }),
    );
  }
});

test("begin creates private multipart intent with the declared type", async () => {
  const { storage, requests, client } = fixture([
    {
      body: "<InitiateMultipartUploadResult><UploadId>multipart-id</UploadId></InitiateMultipartUploadResult>",
    },
  ]);
  try {
    assert.equal(
      await storage.begin(object.key, "video/mp4", signal()),
      "multipart-id",
    );
    assert.equal(requests.length, 1);
    assert.equal(requests[0].method, "POST");
    assert.equal(requests[0].path, "/uploads/source.mp4");
    assert.equal(requests[0].headers["content-type"], "video/mp4");
    assert.ok("uploads" in requests[0].query);
  } finally {
    client.destroy();
  }
});

test("part presigning is offline and targets UploadPart without an extra checksum", async () => {
  const { storage, requests, client } = fixture();
  try {
    const url = new URL(await storage.signPart(object, 2, 900, signal()));
    assert.equal(url.protocol, "https:");
    assert.equal(url.hostname, "test-bucket.s3.us-east-1.amazonaws.com");
    assert.equal(url.searchParams.get("uploadId"), object.s3UploadId);
    assert.equal(url.searchParams.get("partNumber"), "2");
    assert.equal(url.searchParams.get("X-Amz-Expires"), "900");
    assert.equal(url.searchParams.get("X-Amz-SignedHeaders"), "host");
    assert.equal(
      [...url.searchParams.keys()].some((key) => /checksum/i.test(key)),
      false,
    );
    assert.equal(requests.length, 0);
    assert.throws(
      () => storage.signPart(object, 0, 900, signal()),
      storageError("invalid"),
    );
  } finally {
    client.destroy();
  }
});

test("listParts reads every page and preserves exact ETags", async () => {
  const { storage, requests, client } = fixture([
    {
      body: "<ListPartsResult><IsTruncated>true</IsTruncated><NextPartNumberMarker>1</NextPartNumberMarker><Part><PartNumber>1</PartNumber><ETag>&quot;first&quot;</ETag><Size>16777216</Size></Part></ListPartsResult>",
    },
    {
      body: "<ListPartsResult><IsTruncated>false</IsTruncated><NextPartNumberMarker>2</NextPartNumberMarker><Part><PartNumber>2</PartNumber><ETag>&quot;last&quot;</ETag><Size>100</Size></Part></ListPartsResult>",
    },
  ]);
  try {
    assert.deepEqual(await storage.listParts(object, signal()), [
      { partNumber: 1, eTag: '"first"', sizeBytes: 16_777_216 },
      { partNumber: 2, eTag: '"last"', sizeBytes: 100 },
    ]);
    assert.equal(requests[1].query["part-number-marker"], "1");
  } finally {
    client.destroy();
  }
});

test("terminal part page stops despite a nonempty continuation marker", async () => {
  const { storage, requests, client } = fixture([
    {
      body: "<ListPartsResult><IsTruncated>false</IsTruncated><PartNumberMarker>0</PartNumberMarker><NextPartNumberMarker>1</NextPartNumberMarker><Part><PartNumber>1</PartNumber><ETag>&quot;part&quot;</ETag><Size>7900432</Size></Part></ListPartsResult>",
    },
  ]);
  try {
    assert.deepEqual(await storage.listParts(object, signal()), [
      { partNumber: 1, eTag: '"part"', sizeBytes: 7_900_432 },
    ]);
    assert.equal(requests.length, 1);
  } finally {
    client.destroy();
  }
});

test("empty terminal page stops despite a zero continuation marker", async () => {
  const { storage, requests, client } = fixture([
    {
      body: "<ListPartsResult><IsTruncated>false</IsTruncated><NextPartNumberMarker>0</NextPartNumberMarker></ListPartsResult>",
    },
  ]);
  try {
    assert.deepEqual(await storage.listParts(object, signal()), []);
    assert.equal(requests.length, 1);
  } finally {
    client.destroy();
  }
});

test("malformed or nonadvancing part pages do not return partial success", async () => {
  for (const body of [
    "<ListPartsResult><IsTruncated>true</IsTruncated></ListPartsResult>",
    "<ListPartsResult><Part><PartNumber>1</PartNumber></Part></ListPartsResult>",
    "<ListPartsResult><Part><PartNumber>1</PartNumber><ETag>&quot;part&quot;</ETag><Size>100</Size></Part></ListPartsResult>",
  ]) {
    const { storage, client } = fixture([{ body }]);
    try {
      await assert.rejects(
        storage.listParts(object, signal()),
        storageError("unavailable"),
      );
    } finally {
      client.destroy();
    }
  }
  const { storage, client } = fixture([
    {
      body: "<ListPartsResult><IsTruncated>true</IsTruncated><NextPartNumberMarker>1</NextPartNumberMarker></ListPartsResult>",
    },
    {
      body: "<ListPartsResult><IsTruncated>true</IsTruncated><NextPartNumberMarker>1</NextPartNumberMarker></ListPartsResult>",
    },
  ]);
  try {
    await assert.rejects(
      storage.listParts(object, signal()),
      storageError("unavailable"),
    );
  } finally {
    client.destroy();
  }
});

test("complete serializes ordered part numbers and exact ETags", async () => {
  const { storage, requests, client } = fixture([
    {
      body: "<CompleteMultipartUploadResult><ETag>&quot;final&quot;</ETag></CompleteMultipartUploadResult>",
    },
  ]);
  try {
    await storage.complete(
      object,
      [{ partNumber: 1, eTag: '"first"' }],
      signal(),
    );
    assert.equal(requests[0].method, "POST");
    assert.match(String(requests[0].body), /<PartNumber>1<\/PartNumber>/);
    assert.equal(requests[0].headers["if-none-match"], "*");
    assert.match(String(requests[0].body), /first/);
    assert.throws(
      () =>
        storage.complete(
          object,
          [
            { partNumber: 2, eTag: '"second"' },
            { partNumber: 1, eTag: '"first"' },
          ],
          signal(),
        ),
      storageError("invalid"),
    );
  } finally {
    client.destroy();
  }
});

test("complete does not mistake HTTP 200 with an embedded S3 error for success", async () => {
  const { storage, client } = fixture([
    {
      body: "<Error><Code>InvalidPart</Code><Message>private provider details</Message></Error>",
    },
  ]);
  try {
    await assert.rejects(
      storage.complete(object, [{ partNumber: 1, eTag: '"first"' }], signal()),
      storageError("unavailable"),
    );
  } finally {
    client.destroy();
  }
});

test("missing multipart abort is idempotent; other failures are not", async () => {
  for (const code of ["NoSuchUpload", "AccessDenied"]) {
    const { storage, client } = fixture([
      {
        statusCode: code === "NoSuchUpload" ? 404 : 403,
        body: `<Error><Code>${code}</Code><Message>private</Message></Error>`,
      },
    ]);
    try {
      if (code === "NoSuchUpload") await storage.abort(object, signal());
      else
        await assert.rejects(
          storage.abort(object, signal()),
          storageError("unavailable"),
        );
    } finally {
      client.destroy();
    }
  }
});

test("head returns metadata; forbidden is not treated as a missing object", async () => {
  const { storage, client } = fixture([
    { headers: { "content-length": "100", "content-type": "video/mp4" } },
    { statusCode: 403 },
    { statusCode: 404 },
  ]);
  try {
    assert.deepEqual(await storage.head(object.key, signal()), {
      sizeBytes: 100,
      contentType: "video/mp4",
    });
    await assert.rejects(
      storage.head(object.key, signal()),
      storageError("unavailable"),
    );
    await assert.rejects(
      storage.head(object.key, signal()),
      storageError("object_missing"),
    );
  } finally {
    client.destroy();
  }
});

test("already cancelled calls never reach the transport", async () => {
  const { storage, requests, client } = fixture();
  const controller = new AbortController();
  controller.abort();
  try {
    await assert.rejects(
      storage.begin(object.key, "video/mp4", controller.signal),
      storageError("unavailable"),
    );
    assert.equal(requests.length, 0);
  } finally {
    client.destroy();
  }
});

test("operation deadline bounds even a stalled transport", async () => {
  const client = new S3Client({
    region: "us-east-1",
    credentials: { accessKeyId: "offline", secretAccessKey: "offline" },
    maxAttempts: 1,
    requestHandler: { handle: () => new Promise<never>(() => {}) },
  });
  try {
    const storage = new S3UploadStorage(client, "test-bucket", 20);
    await assert.rejects(
      storage.begin(object.key, "video/mp4", signal()),
      storageError("unavailable"),
    );
  } finally {
    client.destroy();
  }
});

test("malformed create and head responses are not accepted", async () => {
  const { storage, client } = fixture([
    { body: "<InitiateMultipartUploadResult/>" },
    { headers: { "content-type": "video/mp4" } },
  ]);
  try {
    await assert.rejects(
      storage.begin(object.key, "video/mp4", signal()),
      storageError("unavailable"),
    );
    await assert.rejects(
      storage.head(object.key, signal()),
      storageError("unavailable"),
    );
  } finally {
    client.destroy();
  }
});

test("listing a missing multipart upload remains distinct from other failures", async () => {
  const { storage, client } = fixture([
    { statusCode: 404, body: "<Error><Code>NoSuchUpload</Code></Error>" },
  ]);
  try {
    await assert.rejects(
      storage.listParts(object, signal()),
      storageError("upload_missing"),
    );
  } finally {
    client.destroy();
  }
});

test("presigning has a caller deadline even if credential resolution stalls", async () => {
  const client = new S3Client({
    region: "us-east-1",
    credentials: () => new Promise<never>(() => {}),
    maxAttempts: 1,
  });
  try {
    const storage = new S3UploadStorage(client, "test-bucket", 20);
    await assert.rejects(
      storage.signPart(object, 1, 900, signal()),
      storageError("unavailable"),
    );
  } finally {
    client.destroy();
  }
});

test("conditional completion conflicts are not silently retried", async () => {
  const { storage, requests, client } = fixture([
    { statusCode: 412, body: "<Error><Code>PreconditionFailed</Code></Error>" },
  ]);
  try {
    await assert.rejects(
      storage.complete(object, [{ partNumber: 1, eTag: '"part"' }], signal()),
      storageError("conflict"),
    );
    assert.equal(requests.length, 1);
  } finally {
    client.destroy();
  }
});
