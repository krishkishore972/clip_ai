import assert from "node:assert/strict";
import { once } from "node:events";
import {
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { Readable, PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { S3Client } from "@aws-sdk/client-s3";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { probeLocalMedia } from "../src/media/probe.js";
import { extractLocalAudio } from "../src/media/extract-audio.js";
import {
  DownloadFailure,
  S3SourceDownloader,
  type DownloadFailureCode,
} from "../src/media/download.js";

type Reply = {
  response: {
    statusCode: number;
    headers: Record<string, string>;
    body: Readable;
  };
};
const source = {
  bucket: "test-bucket",
  key: "uploads/source.mp4",
  sizeBytes: 6,
};
function reply(
  body: Readable = Readable.from([Buffer.from("abcdef")]),
  headers: Record<string, string> = { "content-length": "6" },
): Reply {
  return { response: { statusCode: 200, headers, body } };
}

async function fixture(
  t: TestContext,
  respond: () => Promise<Reply> | Reply = () => reply(),
  timeoutMs = 1000,
) {
  const root = await mkdtemp("/tmp/opencode/ts-download-");
  const requests: {
    method: string;
    path: string;
    headers: Record<string, string>;
  }[] = [];
  const client = new S3Client({
    region: "us-east-1",
    credentials: { accessKeyId: "offline", secretAccessKey: "offline" },
    maxAttempts: 1,
    responseChecksumValidation: "WHEN_REQUIRED",
    requestHandler: {
      async handle(request: {
        method: string;
        path: string;
        headers: Record<string, string>;
      }) {
        requests.push(request);
        return respond();
      },
    },
  });
  t.after(async () => {
    client.destroy();
    await rm(root, { recursive: true, force: true });
  });
  return {
    root,
    requests,
    client,
    downloader: new S3SourceDownloader(client, {
      bucket: source.bucket,
      tempRoot: root,
      timeoutMs,
    }),
  };
}

function fails(code: DownloadFailureCode) {
  return (error: unknown) => {
    assert.ok(error instanceof DownloadFailure);
    assert.equal(error.code, code);
    assert.equal(error.message, code);
    assert.equal(error.cause, undefined);
    return true;
  };
}

test("downloads once into a private read-only local file, reusable until explicit cleanup", async (t) => {
  const f = await fixture(t, () =>
    reply(
      Readable.from([Buffer.from("ab"), Buffer.from("cd"), Buffer.from("ef")]),
    ),
  );
  const sibling = join(f.root, "unrelated");
  await writeFile(sibling, "preserve");
  const local = await f.downloader.download(source);
  assert.equal(local.sizeBytes, 6);
  assert.equal((await stat(local.directory)).mode & 0o777, 0o700);
  assert.equal((await stat(local.path)).mode & 0o777, 0o400);
  assert.equal(await readFile(local.path, "utf8"), "abcdef");
  assert.equal(await readFile(local.path, "utf8"), "abcdef");
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0]!.method, "GET");
  assert.equal(f.requests[0]!.headers.range, undefined);
  await local.cleanup();
  await local.cleanup();
  assert.deepEqual(await readdir(f.root), ["unrelated"]);
  assert.equal(await readFile(sibling, "utf8"), "preserve");
});

test("invalid plans and canceled calls create no directory and make no GET", async (t) => {
  const f = await fixture(t);
  for (const input of [
    {},
    { ...source, bucket: "other-bucket" },
    { ...source, sizeBytes: 0 },
    { ...source, sizeBytes: 2_000_000_001 },
    { ...source, sizeBytes: 1.5 },
    { ...source, key: "" },
    { ...source, key: "x".repeat(1025) },
    { ...source, url: "https://example.invalid" },
  ]) {
    await assert.rejects(
      f.downloader.download(input),
      fails("DOWNLOAD_INVALID_SOURCE"),
    );
  }
  await assert.rejects(
    f.downloader.download(source, AbortSignal.abort()),
    fails("DOWNLOAD_CANCELED"),
  );
  assert.equal(f.requests.length, 0);
  assert.deepEqual(await readdir(f.root), []);
  assert.throws(
    () => new S3SourceDownloader(f.client, { bucket: "", tempRoot: f.root }),
    fails("DOWNLOAD_CONFIG"),
  );
  assert.throws(
    () =>
      new S3SourceDownloader(f.client, {
        bucket: source.bucket,
        tempRoot: "relative",
      }),
    fails("DOWNLOAD_CONFIG"),
  );
  assert.throws(
    () =>
      new S3SourceDownloader(f.client, {
        bucket: source.bucket,
        tempRoot: f.root,
        timeoutMs: 900001,
      }),
    fails("DOWNLOAD_CONFIG"),
  );
});

test("rejects mismatched/missing length and partial responses, discarding their bodies", async (t) => {
  const invalidHeaders: Record<string, string>[] = [
    {},
    { "content-length": "7" },
    { "content-length": "6", "content-range": "bytes 0-5/12" },
  ];
  for (const headers of invalidHeaders) {
    const body = new PassThrough();
    const f = await fixture(t, () => reply(body, headers));
    await assert.rejects(
      f.downloader.download(source),
      fails("DOWNLOAD_SIZE_MISMATCH"),
    );
    assert.equal(body.destroyed, true);
    assert.deepEqual(await readdir(f.root), []);
  }
});

test("enforces actual streamed bytes even when Content-Length claims the expected size", async (t) => {
  for (const bytes of ["abc", "abcdefg"]) {
    const body = Readable.from([Buffer.from(bytes)]);
    const f = await fixture(t, () => reply(body));
    await assert.rejects(
      f.downloader.download(source),
      fails("DOWNLOAD_SIZE_MISMATCH"),
    );
    assert.equal(body.destroyed, true);
    assert.deepEqual(await readdir(f.root), []);
  }
});

test("network stream failures stay unavailable, not invalid media or local disk errors", async (t) => {
  const body = Readable.from(
    (async function* () {
      yield Buffer.from("abc");
      throw new Error("private provider details");
    })(),
  );
  const f = await fixture(t, () => reply(body));
  await assert.rejects(
    f.downloader.download(source),
    fails("DOWNLOAD_UNAVAILABLE"),
  );
  assert.equal(body.destroyed, true);
  assert.deepEqual(await readdir(f.root), []);
});

test("known missing source is distinct from access denied; no automatic retry", async (t) => {
  for (const [statusCode, code, expected] of [
    [404, "NoSuchKey", "DOWNLOAD_SOURCE_MISSING"],
    [403, "AccessDenied", "DOWNLOAD_UNAVAILABLE"],
    [503, "SlowDown", "DOWNLOAD_UNAVAILABLE"],
  ] as const) {
    const f = await fixture(t, () => ({
      response: {
        statusCode,
        headers: { "content-type": "application/xml" },
        body: Readable.from([
          `<Error><Code>${code}</Code><Message>private details</Message></Error>`,
        ]),
      },
    }));
    await assert.rejects(f.downloader.download(source), fails(expected));
    assert.equal(f.requests.length, 1);
    assert.deepEqual(await readdir(f.root), []);
  }
});

test(
  "stalled response headers time out; a late response is destroyed without creating a file",
  { timeout: 5000 },
  async (t) => {
    let deliver!: (value: Reply) => void;
    const response = new Promise<Reply>((resolve) => {
      deliver = resolve;
    });
    const f = await fixture(t, () => response, 100);
    await assert.rejects(
      f.downloader.download(source),
      fails("DOWNLOAD_TIMEOUT"),
    );
    assert.deepEqual(await readdir(f.root), []);
    const late = new PassThrough();
    const closed = once(late, "close");
    deliver(reply(late));
    await closed;
    assert.equal(late.destroyed, true);
    assert.deepEqual(await readdir(f.root), []);
  },
);

test(
  "timeout covers body transfer, not just S3 response headers",
  { timeout: 5000 },
  async (t) => {
    const body = new PassThrough();
    body.write("abc");
    const f = await fixture(t, () => reply(body), 100);
    await assert.rejects(
      f.downloader.download(source),
      fails("DOWNLOAD_TIMEOUT"),
    );
    assert.equal(body.destroyed, true);
    assert.deepEqual(await readdir(f.root), []);
  },
);

test("canceling an active transfer removes the partial file and destroys the stream", async (t) => {
  const controller = new AbortController();
  let sent = false;
  const body = new Readable({
    read() {
      if (sent) return;
      sent = true;
      this.push(Buffer.from("abc"));
      setImmediate(() => controller.abort());
    },
  });
  const f = await fixture(t, () => reply(body));
  await assert.rejects(
    f.downloader.download(source, controller.signal),
    fails("DOWNLOAD_CANCELED"),
  );
  assert.equal(body.destroyed, true);
  assert.deepEqual(await readdir(f.root), []);
});

test("local filesystem setup failure never sends S3 requests", async (t) => {
  const f = await fixture(t);
  const path = join(f.root, "not-a-directory");
  await writeFile(path, "preserve");
  const downloader = new S3SourceDownloader(f.client, {
    bucket: source.bucket,
    tempRoot: path,
  });
  await assert.rejects(
    downloader.download(source),
    fails("DOWNLOAD_DESTINATION"),
  );
  assert.equal(f.requests.length, 0);
  assert.equal(await readFile(path, "utf8"), "preserve");
});

test("S3 keys cannot become local filesystem paths", async (t) => {
  const f = await fixture(t);
  const local = await f.downloader.download({
    ...source,
    key: "../../outside.mp4",
  });
  assert.equal(local.path, join(local.directory, "source"));
  assert.ok(local.directory.startsWith(join(f.root, "media-source-")));
  assert.equal(await readFile(local.path, "utf8"), "abcdef");
  await local.cleanup();
});

test("destination write failures are sanitized and the attempt directory is cleaned", async (t) => {
  const f = await fixture(t, async () => {
    const [attempt] = await readdir(f.root);
    assert.ok(attempt?.startsWith("media-source-"));
    await rm(join(f.root, attempt), { recursive: true });
    return reply();
  });
  await assert.rejects(
    f.downloader.download(source),
    fails("DOWNLOAD_DESTINATION"),
  );
  assert.deepEqual(await readdir(f.root), []);
});

test(
  "offline S3 download supplies validation and extraction without fetching twice",
  { timeout: 15_000 },
  async (t) => {
    let media: Buffer = Buffer.alloc(0);
    const f = await fixture(t, () =>
      reply(Readable.from([media]), {
        "content-length": String(media.length),
      }),
    );
    const original = join(f.root, "fixture.mp4");
    await promisify(execFile)(
      "ffmpeg",
      [
        "-v",
        "error",
        "-nostdin",
        "-f",
        "lavfi",
        "-i",
        "color=s=320x240:r=30:d=0.5",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:duration=0.5",
        "-shortest",
        "-c:v",
        "libx264",
        "-threads",
        "1",
        "-c:a",
        "aac",
        original,
      ],
      { timeout: 10_000, maxBuffer: 1024 * 1024 },
    );
    media = await readFile(original);
    const local = await f.downloader.download({
      ...source,
      sizeBytes: media.length,
    });
    try {
      const inspected = await probeLocalMedia(local.path);
      assert.equal(inspected.container, "mp4");
      assert.equal(inspected.audioStreams[0]!.codec, "aac");
      assert.equal(inspected.sizeBytes, media.length);
      const audio = await extractLocalAudio(local.path, inspected);
      try {
        assert.equal(audio.codec, "pcm_s16le");
        assert.equal(audio.sampleRate, 16000);
        assert.equal(audio.channels, 1);
        assert.ok(audio.durationMs >= 500);
      } finally {
        await audio.cleanup();
      }
      assert.deepEqual(await readFile(local.path), media);
      assert.equal(f.requests.length, 1);
    } finally {
      await local.cleanup();
    }
    assert.deepEqual(await readdir(f.root), ["fixture.mp4"]);
  },
);
