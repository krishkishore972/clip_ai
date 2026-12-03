import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  mkdtemp,
  writeFile,
  copyFile,
  readFile,
  rm,
  symlink,
  stat,
  truncate,
} from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { probeLocalMedia, ProbeFailure } from "../src/media/probe.js";
import { validateProbeMetadata } from "../src/media/probe-metadata.js";
import { MediaPolicyRejection } from "../src/media/validation-policy.js";

const run = promisify(execFile);
const mp4Header = Buffer.from(
  "000000186674797069736f6d0000020069736f6d69736f32",
  "hex",
);

function metadata() {
  return {
    format: {
      format_name: "mov,mp4,m4a,3gp,3g2,mj2",
      duration: "1.000000",
      tags: { major_brand: "isom" },
    },
    streams: [
      {
        index: 0,
        codec_type: "video",
        codec_name: "h264",
        width: 320,
        height: 240,
        avg_frame_rate: "30000/1001",
        r_frame_rate: "30/1",
        disposition: { attached_pic: 0 },
        side_data_list: [{ rotation: -90 }],
      },
      { index: 1, codec_type: "audio", codec_name: "aac" },
    ],
  };
}

test("probe normalization preserves rotation/rational rates and rejects invalid metadata", () => {
  const normalized = validateProbeMetadata(metadata(), 1000, mp4Header);
  assert.equal(normalized.container, "mp4");
  assert.equal(normalized.durationMs, 1000);
  assert.equal(normalized.videoStreams[0]!.rotationDegrees, -90);
  assert.deepEqual(normalized.videoStreams[0]!.frameRate, {
    num: 30000,
    den: 1001,
  });
  assert.throws(
    () => validateProbeMetadata({}, 1000, mp4Header),
    MediaPolicyRejection,
  );
  const fallback = metadata();
  fallback.streams[0]!.avg_frame_rate = "0/0";
  assert.deepEqual(
    validateProbeMetadata(fallback, 1000, mp4Header).videoStreams[0]!.frameRate,
    { num: 30, den: 1 },
  );
  fallback.streams[0]!.r_frame_rate = "NaN";
  assert.throws(() => validateProbeMetadata(fallback, 1000, mp4Header), {
    code: "INVALID_MEDIA_METADATA",
  });
});

test("container normalization checks brand and EBML DocType, not file extension", () => {
  const spoof = Buffer.from(mp4Header);
  spoof.write("3gp4", 8, "ascii");
  const raw = metadata();
  raw.format.tags.major_brand = "3gp4";
  assert.throws(() => validateProbeMetadata(raw, 1000, spoof), {
    code: "UNSUPPORTED_MEDIA",
  });
  assert.throws(() => validateProbeMetadata(metadata(), 1000, spoof), {
    code: "INVALID_MEDIA_METADATA",
  });
  const webm = metadata();
  webm.format.format_name = "matroska,webm";
  const webmHeader = Buffer.from("1a45dfa3874282847765626d", "hex");
  assert.equal(validateProbeMetadata(webm, 1000, webmHeader).container, "webm");
  // Arbitrary text elsewhere in an EBML header must not be accepted as DocType.
  assert.throws(
    () => validateProbeMetadata(webm, 1000, Buffer.from("webm")),
    MediaPolicyRejection,
  );
  const matroska = Buffer.from("1a45dfa38b4282886d6174726f736b61", "hex");
  assert.throws(() => validateProbeMetadata(webm, 1000, matroska), {
    code: "UNSUPPORTED_MEDIA",
  });
});

test("missing audio is rejected before parsing video timing", () => {
  const raw = metadata();
  raw.streams.pop();
  raw.streams[0]!.avg_frame_rate = "invalid";
  raw.streams[0]!.r_frame_rate = "invalid";
  assert.throws(() => validateProbeMetadata(raw, 1000, mp4Header), {
    code: "AUDIO_REQUIRED",
  });
});

test(
  "probe bounds, cancellation and infrastructure failures are safe",
  { timeout: 20_000 },
  async (t) => {
    const dir = await mkdtemp("/tmp/opencode/ts-probe-bounds-");
    const path = join(dir, "private-source.mp4");
    await writeFile(path, mp4Header);
    async function binary(body: string) {
      const path = join(dir, "fake-ffprobe");
      await writeFile(path, `#!${process.execPath}\n${body}\n`, {
        mode: 0o700,
      });
      return path;
    }
    try {
      await t.test("invalid configuration never launches a probe", async () => {
        await assert.rejects(probeLocalMedia(path, { timeoutMs: 0 }), {
          code: "PROBE_CONFIG",
        });
        await assert.rejects(
          probeLocalMedia(path, { maxOutputBytes: 10_000_000 }),
          { code: "PROBE_CONFIG" },
        );
      });
      await t.test("pre-canceled calls and aborts kill work", async () => {
        await assert.rejects(
          probeLocalMedia(path, { signal: AbortSignal.abort() }),
          { code: "PROBE_CANCELED" },
        );
        const executable = await binary("setInterval(() => {}, 1000);");
        await assert.rejects(
          probeLocalMedia(path, {
            binary: executable,
            signal: AbortSignal.timeout(100),
          }),
          { code: "PROBE_CANCELED" },
        );
      });
      await t.test(
        "timeout and output bounds terminate a stalled/noisy process",
        async () => {
          const executable = await binary("setInterval(() => {}, 1000);");
          await assert.rejects(
            probeLocalMedia(path, { binary: executable, timeoutMs: 100 }),
            { code: "PROBE_TIMEOUT" },
          );
          await binary('process.stdout.write("x".repeat(10000));');
          await assert.rejects(
            probeLocalMedia(path, { binary: executable, maxOutputBytes: 100 }),
            { code: "PROBE_OUTPUT_LIMIT" },
          );
        },
      );
      await t.test(
        "missing executable and unknown crashes are not invalid-media rejections",
        async () => {
          await assert.rejects(
            probeLocalMedia(path, { binary: join(dir, "missing") }),
            { code: "PROBE_UNAVAILABLE" },
          );
          const executable = await binary(
            'process.stderr.write("private-provider-details"); process.exit(2);',
          );
          await assert.rejects(
            probeLocalMedia(path, { binary: executable }),
            (error: unknown) => {
              assert.ok(error instanceof ProbeFailure);
              assert.equal(error.message, "PROBE_FAILED");
              assert.ok(
                !JSON.stringify(error).includes("private-provider-details"),
              );
              return true;
            },
          );
          await binary('process.stdout.write("not-json");');
          await assert.rejects(probeLocalMedia(path, { binary: executable }), {
            code: "PROBE_FAILED",
          });
        },
      );
      await t.test(
        "regular local files only; no symlinks, URLs, directories or empty files",
        async () => {
          await assert.rejects(probeLocalMedia(dir), {
            code: "PROBE_LOCAL_FILE",
          });
          await assert.rejects(
            probeLocalMedia("https://example.invalid/video.mp4"),
            { code: "PROBE_LOCAL_FILE" },
          );
          const linked = join(dir, "link.mp4");
          await symlink(path, linked);
          await assert.rejects(probeLocalMedia(linked), {
            code: "PROBE_LOCAL_FILE",
          });
          const empty = join(dir, "empty");
          await writeFile(empty, "");
          await assert.rejects(probeLocalMedia(empty), {
            code: "INVALID_MEDIA_METADATA",
          });
        },
      );
      await t.test(
        "actual file byte size and unchanged source are preserved",
        async () => {
          const before = await readFile(path);
          const executable = await binary(
            `process.stdout.write(${JSON.stringify(JSON.stringify(metadata()))});`,
          );
          const result = await probeLocalMedia(path, { binary: executable });
          assert.equal(result.sizeBytes, before.length);
          assert.deepEqual(await readFile(path), before);
        },
      );
      await t.test(
        "oversized local file rejects before process execution",
        async () => {
          const oversized = join(dir, "oversized.mp4");
          await writeFile(oversized, "");
          // Sparse local fixture, not a two-gigabyte media allocation/download.
          await truncate(oversized, 2_000_000_001);
          await assert.rejects(
            probeLocalMedia(oversized, { binary: join(dir, "missing") }),
            { code: "FILE_SIZE_LIMIT" },
          );
        },
      );
      await t.test(
        "changed source files are rejected, not assigned stale metadata",
        async () => {
          const executable = await binary(
            `require("node:fs").appendFileSync(${JSON.stringify(path)}, "changed");\n` +
              `process.stdout.write(${JSON.stringify(JSON.stringify(metadata()))});`,
          );
          await assert.rejects(probeLocalMedia(path, { binary: executable }), {
            code: "PROBE_LOCAL_FILE",
          });
        },
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test(
  "real FFprobe identifies generated media and applies policy",
  { timeout: 60_000 },
  async (t) => {
    // This suite intentionally requires installed ffmpeg/ffprobe; do not silently
    // skip content inspection when media tooling is absent.
    const dir = await mkdtemp("/tmp/opencode/ts-probe-media-");
    async function generate(name: string, args: string[]) {
      const path = join(dir, name);
      await run(
        "ffmpeg",
        [
          "-v",
          "error",
          "-nostdin",
          "-y",
          "-f",
          "lavfi",
          "-i",
          "color=c=black:s=320x240:r=30:d=0.5",
          ...args,
          "-threads",
          "1",
          path,
        ],
        { timeout: 15_000, maxBuffer: 1024 * 1024 },
      );
      return path;
    }
    const audio = [
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:sample_rate=48000:duration=0.5",
      "-shortest",
    ];
    try {
      const mp4 = await generate("source.mp4", [
        ...audio,
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
      ]);
      await t.test(
        "MP4 H264/AAC, real byte count and extension-independent identification",
        async () => {
          const renamed = join(dir, "source.txt");
          await copyFile(mp4, renamed);
          const result = await probeLocalMedia(renamed);
          assert.equal(result.container, "mp4");
          assert.equal(result.sizeBytes, (await stat(mp4)).size);
          assert.equal(result.videoStreams[0]!.codec, "h264");
          assert.equal(result.audioStreams[0]!.codec, "aac");
          assert.equal(result.videoStreams[0]!.width, 320);
        },
      );
      await t.test("MOV H264/PCM", async () => {
        const path = await generate("source.mov", [
          ...audio,
          "-c:v",
          "libx264",
          "-c:a",
          "pcm_s16le",
        ]);
        const result = await probeLocalMedia(path);
        assert.equal(result.container, "mov");
        assert.equal(result.audioStreams[0]!.codec, "pcm_s16le");
      });
      await t.test("WebM VP8/Opus versus generic Matroska", async () => {
        const path = await generate("source.webm", [
          ...audio,
          "-c:v",
          "libvpx",
          "-deadline",
          "realtime",
          "-c:a",
          "libopus",
        ]);
        assert.equal((await probeLocalMedia(path)).container, "webm");
        const mkv = join(dir, "matroska.mp4");
        await run(
          "ffmpeg",
          [
            "-v",
            "error",
            "-nostdin",
            "-i",
            path,
            "-c",
            "copy",
            "-f",
            "matroska",
            mkv,
          ],
          { timeout: 15_000 },
        );
        await assert.rejects(probeLocalMedia(mkv), {
          code: "UNSUPPORTED_MEDIA",
        });
      });
      await t.test("no-audio video rejects before extraction", async () => {
        const path = await generate("silent.mp4", ["-c:v", "libx264", "-an"]);
        await assert.rejects(probeLocalMedia(path), { code: "AUDIO_REQUIRED" });
      });
      await t.test(
        "real rotation metadata survives normalization",
        async () => {
          const rotated = join(dir, "rotated.mp4");
          await run(
            "ffmpeg",
            [
              "-v",
              "error",
              "-nostdin",
              "-display_rotation",
              "90",
              "-i",
              mp4,
              "-c",
              "copy",
              rotated,
            ],
            { timeout: 15_000 },
          );
          assert.equal(
            Math.abs(
              (await probeLocalMedia(rotated)).videoStreams[0]!.rotationDegrees,
            ),
            90,
          );
        },
      );
      await t.test(
        "renamed text is a permanent media rejection, not a usable video",
        async () => {
          const path = join(dir, "fake.mp4");
          await writeFile(path, "This is not media");
          await assert.rejects(probeLocalMedia(path), MediaPolicyRejection);
        },
      );
      await t.test(
        "3GP brands are rejected despite the shared MP4 demuxer",
        async () => {
          const path = join(dir, "three-gp.mp4");
          await run(
            "ffmpeg",
            [
              "-v",
              "error",
              "-nostdin",
              "-i",
              mp4,
              "-c",
              "copy",
              "-brand",
              "3gp4",
              path,
            ],
            { timeout: 15_000 },
          );
          await assert.rejects(probeLocalMedia(path), {
            code: "UNSUPPORTED_MEDIA",
          });
        },
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);
