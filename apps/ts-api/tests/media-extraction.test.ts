import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import {
  extractLocalAudio,
  AUDIO_OUTPUT,
  ExtractionFailure,
} from "../src/media/extract-audio.js";
import { probeLocalMedia } from "../src/media/probe.js";
import { validateInspectedMedia } from "../src/media/validation-policy.js";

const run = promisify(execFile);

test(
  "real local extraction implements approved WAV policy and track selection",
  { timeout: 60_000 },
  async (t) => {
    const dir = await mkdtemp("/tmp/opencode/ts-extract-real-");
    const source = join(dir, "source.mov");
    async function generate(args: string[]) {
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
          "color=s=320x240:r=30:d=1",
          ...args,
          "-c:v",
          "libx264",
          "-threads",
          "1",
          "-c:a",
          "pcm_s16le",
          source,
        ],
        { timeout: 15_000, maxBuffer: 1024 * 1024 },
      );
    }
    async function checkOutput(path: string) {
      const result = await run(
        "ffprobe",
        [
          "-v",
          "error",
          "-show_entries",
          "stream=codec_name,sample_rate,channels,bits_per_sample:format=format_name,duration",
          "-of",
          "json",
          path,
        ],
        { timeout: 5000 },
      );
      const { z } = await import("zod");
      const output = z
        .object({
          streams: z
            .array(
              z.object({
                codec_name: z.literal("pcm_s16le"),
                sample_rate: z.literal("16000"),
                channels: z.literal(1),
                bits_per_sample: z.literal(16),
              }),
            )
            .length(1),
          format: z.object({
            format_name: z.literal("wav"),
            duration: z.string(),
          }),
        })
        .parse(JSON.parse(result.stdout) as unknown);
      return Number(output.format.duration);
    }
    try {
      await t.test(
        "default track wins over the first track, without truncating to video",
        async () => {
          await generate([
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:sample_rate=48000:duration=0.4",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=880:sample_rate=48000:duration=1.2",
            "-map",
            "0:v",
            "-map",
            "1:a",
            "-map",
            "2:a",
            "-disposition:a:0",
            "0",
            "-disposition:a:1",
            "default",
          ]);
          const before = await readFile(source);
          const inspected = await probeLocalMedia(source);
          assert.equal(inspected.audioStreams[1]!.isDefault, true);
          const extracted = await extractLocalAudio(source, inspected);
          try {
            assert.equal(extracted.selectedStreamIndex, 2);
            assert.equal(extracted.contentType, "audio/wav");
            assert.equal(extracted.audioStartMs, 0);
            assert.equal(extracted.durationMs, 1200);
            assert.equal(await checkOutput(extracted.path), 1.2);
            assert.equal((await stat(extracted.path)).mode & 0o777, 0o400);
            assert.deepEqual(await readFile(source), before);
          } finally {
            await extracted.cleanup();
            await extracted.cleanup();
          }
          assert.deepEqual(await readdir(dir), ["source.mov"]);
        },
      );
      await t.test("no default selects the first audio stream", async () => {
        await generate([
          "-f",
          "lavfi",
          "-i",
          "sine=frequency=440:sample_rate=48000:duration=0.4",
          "-f",
          "lavfi",
          "-i",
          "sine=frequency=880:sample_rate=48000:duration=0.8",
          "-map",
          "0:v",
          "-map",
          "1:a",
          "-map",
          "2:a",
          "-disposition:a:0",
          "0",
          "-disposition:a:1",
          "0",
        ]);
        // MOV forces a default track even when flags are cleared. WebM can
        // represent the actual no-default case without fabricating metadata.
        const noDefault = join(dir, "no-default.webm");
        await run(
          "ffmpeg",
          [
            "-v",
            "error",
            "-nostdin",
            "-i",
            source,
            "-map",
            "0",
            "-c:v",
            "libvpx",
            "-deadline",
            "realtime",
            "-threads",
            "1",
            "-c:a",
            "libopus",
            "-disposition:a:0",
            "0",
            "-disposition:a:1",
            "0",
            noDefault,
          ],
          { timeout: 15_000 },
        );
        const inspected = await probeLocalMedia(noDefault);
        assert.ok(inspected.audioStreams.every((stream) => !stream.isDefault));
        const extracted = await extractLocalAudio(noDefault, inspected);
        try {
          assert.equal(extracted.selectedStreamIndex, 1);
          assert.equal(extracted.durationMs, 400);
          assert.equal(await checkOutput(extracted.path), 0.4);
        } finally {
          await extracted.cleanup();
        }
      });
      await t.test(
        "delayed audio is extracted in full with its source-video offset retained",
        async () => {
          await generate([
            "-itsoffset",
            "0.3",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:sample_rate=48000:duration=0.5",
            "-map",
            "0:v",
            "-map",
            "1:a",
          ]);
          const inspected = await probeLocalMedia(source);
          const extracted = await extractLocalAudio(source, inspected);
          try {
            assert.equal(extracted.audioStartMs, 300);
            assert.equal(extracted.durationMs, 500);
            assert.equal(await checkOutput(extracted.path), 0.5);
          } finally {
            await extracted.cleanup();
          }
        },
      );
      await t.test(
        "stereo silence stays silence while resampling/downmixing to mono",
        async () => {
          await generate([
            "-f",
            "lavfi",
            "-i",
            "anullsrc=r=48000:cl=stereo:d=0.6",
            "-map",
            "0:v",
            "-map",
            "1:a",
          ]);
          const extracted = await extractLocalAudio(
            source,
            await probeLocalMedia(source),
          );
          try {
            assert.equal(extracted.durationMs, 600);
            await checkOutput(extracted.path);
            // Decode via an independent tool instead of duplicating the WAV parser.
            const pcm = await run(
              "ffmpeg",
              ["-v", "error", "-i", extracted.path, "-f", "s16le", "pipe:1"],
              { encoding: "buffer", timeout: 5000 },
            );
            assert.equal(pcm.stdout.length, 19200);
            assert.ok(pcm.stdout.every((byte) => byte === 0));
          } finally {
            await extracted.cleanup();
          }
        },
      );
      await t.test(
        "timestamp gaps do not shorten the extracted track",
        async () => {
          const gapped = join(dir, "gapped.webm");
          await run(
            "ffmpeg",
            [
              "-v",
              "error",
              "-nostdin",
              "-f",
              "lavfi",
              "-i",
              "color=s=320x240:r=30:d=1",
              "-f",
              "lavfi",
              "-i",
              "sine=frequency=440:sample_rate=48000:duration=1",
              "-af",
              "aselect=not(between(t\\,0.2\\,0.4))",
              "-c:v",
              "libvpx",
              "-deadline",
              "realtime",
              "-threads",
              "1",
              "-c:a",
              "libopus",
              gapped,
            ],
            { timeout: 15_000 },
          );
          const extracted = await extractLocalAudio(
            gapped,
            await probeLocalMedia(gapped),
          );
          try {
            assert.ok(Math.abs(extracted.durationMs - 1000) <= 10);
            const pcm = await run(
              "ffmpeg",
              ["-v", "error", "-i", extracted.path, "-f", "s16le", "pipe:1"],
              { encoding: "buffer", timeout: 5000 },
            );
            // The lossy decoder may conceal missing packets; assert timeline
            // coverage here. Exact encoded silence is tested separately above.
            assert.ok(Math.abs(pcm.stdout.length / 32 - 1000) <= 10);
            assert.ok(pcm.stdout.subarray(0, 3200).some((byte) => byte !== 0));
            assert.ok(pcm.stdout.subarray(-3200).some((byte) => byte !== 0));
          } finally {
            await extracted.cleanup();
          }
        },
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test(
  "extraction errors remain separate from video validation and clean only derived files",
  { timeout: 20_000 },
  async (t) => {
    const dir = await mkdtemp("/tmp/opencode/ts-extract-errors-");
    const source = join(dir, "source.mp4");
    await writeFile(source, "test");
    const inspected = validateInspectedMedia({
      sizeBytes: 4,
      container: "mp4",
      durationSeconds: 1,
      formatStartTimeSeconds: 0,
      videoStreams: [
        {
          index: 0,
          codec: "h264",
          width: 320,
          height: 240,
          frameRate: { num: 30, den: 1 },
          rotationDegrees: 0,
          attachedPicture: false,
          startTimeSeconds: 0,
        },
      ],
      audioStreams: [
        { index: 1, codec: "aac", isDefault: true, startTimeSeconds: 0 },
      ],
    });
    async function binary(code: string) {
      const path = join(dir, "fake-ffmpeg");
      await writeFile(path, `#!${process.execPath}\n${code}\n`, {
        mode: 0o700,
      });
      return path;
    }
    async function unchanged() {
      assert.equal(await readFile(source, "utf8"), "test");
      assert.ok(
        (await readdir(dir)).every(
          (name) => !name.startsWith("audio-extract-"),
        ),
      );
    }
    try {
      await t.test(
        "rejects unavailable binary and unknown process failures safely",
        async () => {
          await assert.rejects(
            extractLocalAudio(source, inspected, {
              binary: join(dir, "missing"),
            }),
            { code: "EXTRACTION_UNAVAILABLE" },
          );
          const executable = await binary(
            'process.stderr.write("private error details"); process.exit(1);',
          );
          await assert.rejects(
            extractLocalAudio(source, inspected, { binary: executable }),
            (error: unknown) => {
              assert.ok(error instanceof ExtractionFailure);
              assert.equal(error.message, "EXTRACTION_FAILED");
              assert.ok(
                !JSON.stringify(error).includes("private error details"),
              );
              return true;
            },
          );
          await unchanged();
        },
      );
      await t.test(
        "deadline, cancellation and output floods stop the process before cleanup",
        async () => {
          const executable = await binary("setInterval(() => {}, 1000);");
          await assert.rejects(
            extractLocalAudio(source, inspected, {
              binary: executable,
              timeoutMs: 100,
            }),
            { code: "EXTRACTION_TIMEOUT" },
          );
          await assert.rejects(
            extractLocalAudio(source, inspected, {
              binary: executable,
              signal: AbortSignal.timeout(100),
            }),
            { code: "EXTRACTION_CANCELED" },
          );
          await binary('process.stderr.write("x".repeat(10000));');
          await assert.rejects(
            extractLocalAudio(source, inspected, {
              binary: executable,
              maxOutputBytes: 100,
            }),
            { code: "EXTRACTION_OUTPUT_LIMIT" },
          );
          await unchanged();
        },
      );
      await t.test(
        "successful exit does not accept malformed or size-limited output",
        async () => {
          const executable = await binary(
            'require("node:fs").writeFileSync(process.argv.at(-1), "not a WAV");',
          );
          await assert.rejects(
            extractLocalAudio(source, inspected, { binary: executable }),
            { code: "EXTRACTION_INVALID_OUTPUT" },
          );
          await binary(
            `const fs = require("node:fs"); const path = process.argv.at(-1); fs.writeFileSync(path, ""); fs.truncateSync(path, ${AUDIO_OUTPUT.maxFileBytes});`,
          );
          await assert.rejects(
            extractLocalAudio(source, inspected, { binary: executable }),
            { code: "EXTRACTION_OUTPUT_LIMIT" },
          );
          await unchanged();
        },
      );
      await t.test(
        "unknown track timing fails closed without guessing zero",
        async () => {
          await assert.rejects(
            extractLocalAudio(source, {
              ...inspected,
              audioStreams: [{ index: 1, codec: "aac" }],
            }),
            { code: "EXTRACTION_TIMING" },
          );
          await unchanged();
        },
      );
      await t.test(
        "invalid options, stale size and symlink source never extract",
        async () => {
          await assert.rejects(
            extractLocalAudio(source, inspected, { timeoutMs: 0 }),
            { code: "EXTRACTION_CONFIG" },
          );
          await assert.rejects(
            extractLocalAudio(source, inspected, {
              signal: AbortSignal.abort(),
            }),
            { code: "EXTRACTION_CANCELED" },
          );
          await assert.rejects(
            extractLocalAudio(source, { ...inspected, sizeBytes: 5 }),
            { code: "EXTRACTION_LOCAL_FILE" },
          );
          const link = join(dir, "linked");
          await symlink(source, link);
          await assert.rejects(extractLocalAudio(link, inspected), {
            code: "EXTRACTION_LOCAL_FILE",
          });
          await unchanged();
        },
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);
