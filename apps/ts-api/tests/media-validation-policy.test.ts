import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MEDIA_CONTAINERS,
  VIDEO_CODECS,
  AUDIO_CODECS,
  MediaPolicyRejection,
  validateInspectedMedia,
  type InspectedMedia,
  type MediaRejectionCode,
} from "../src/media/validation-policy.js";

function fixture(): InspectedMedia {
  return {
    sizeBytes: 1_000_000,
    container: "mp4",
    durationSeconds: 60,
    videoStreams: [
      {
        index: 0,
        codec: "h264",
        width: 1920,
        height: 1080,
        frameRate: { num: 30000, den: 1001 },
        rotationDegrees: 0,
        attachedPicture: false,
      },
    ],
    audioStreams: [{ index: 1, codec: "aac" }],
  };
}

function rejects(input: unknown, code: MediaRejectionCode) {
  assert.throws(
    () => validateInspectedMedia(input),
    (error: unknown) => {
      assert.ok(error instanceof MediaPolicyRejection);
      assert.equal(error.code, code);
      assert.equal(error.message, code);
      return true;
    },
  );
}

test("accepts approved container and codec names as inspection policy, not decoding proof", () => {
  for (const container of MEDIA_CONTAINERS) {
    assert.equal(
      validateInspectedMedia({ ...fixture(), container }).container,
      container,
    );
  }
  for (const codec of VIDEO_CODECS) {
    const media = fixture();
    media.videoStreams[0]!.codec = codec;
    validateInspectedMedia(media);
  }
  for (const codec of [
    ...AUDIO_CODECS,
    "pcm_s16le",
    "pcm_s24be",
    "pcm_f32le",
  ]) {
    const media = fixture();
    media.audioStreams[0]!.codec = codec;
    validateInspectedMedia(media);
  }
});

test("accepts inclusive byte/duration/resolution/FPS limits in both orientations", () => {
  for (const [width, height] of [
    [4096, 2160],
    [2160, 4096],
  ]) {
    const media = fixture();
    media.sizeBytes = 2_000_000_000;
    media.durationSeconds = 7200;
    Object.assign(media.videoStreams[0]!, {
      width,
      height,
      frameRate: { num: 120, den: 1 },
    });
    assert.equal(validateInspectedMedia(media).durationMs, 7_200_000);
  }
});

test("rejects each exceeded policy limit", () => {
  rejects({ ...fixture(), sizeBytes: 2_000_000_001 }, "FILE_SIZE_LIMIT");
  rejects({ ...fixture(), durationSeconds: 7200.001 }, "DURATION_LIMIT");
  for (const [width, height] of [
    [4097, 2160],
    [4096, 2161],
    [2161, 4096],
  ]) {
    const media = fixture();
    Object.assign(media.videoStreams[0]!, { width, height });
    rejects(media, "RESOLUTION_LIMIT");
  }
  const media = fixture();
  media.videoStreams[0]!.frameRate = { num: 120001, den: 1000 };
  rejects(media, "FRAME_RATE_LIMIT");
});

test("preserves rotation and rational average rates without enforcing constant FPS", () => {
  const media = fixture();
  media.durationSeconds = 1.234;
  media.videoStreams[0]!.rotationDegrees = -90;
  media.videoStreams[0]!.frameRate = { num: 120000, den: 1001 };
  const result = validateInspectedMedia(media);
  assert.equal(result.durationMs, 1234);
  assert.equal(result.videoStreams[0]!.rotationDegrees, -90);
  assert.deepEqual(result.videoStreams[0]!.frameRate, {
    num: 120000,
    den: 1001,
  });
  assert.deepEqual(media.videoStreams[0]!.frameRate, {
    num: 120000,
    den: 1001,
  });
});

test("requires playable video and audio; cover art does not count as video", () => {
  rejects({ ...fixture(), videoStreams: [] }, "VIDEO_REQUIRED");
  rejects({ ...fixture(), audioStreams: [] }, "AUDIO_REQUIRED");
  const media = fixture();
  media.videoStreams[0]!.attachedPicture = true;
  rejects(media, "VIDEO_REQUIRED");
});

test("checks secondary video and audio streams, not just the first", () => {
  const media = fixture();
  media.videoStreams.push({
    ...media.videoStreams[0]!,
    index: 2,
    codec: "mpeg2video",
  });
  rejects(media, "UNSUPPORTED_MEDIA");
  media.videoStreams[1]!.codec = "h264";
  media.videoStreams[1]!.width = 5000;
  rejects(media, "RESOLUTION_LIMIT");
  media.videoStreams.pop();
  media.audioStreams.push({ index: 2, codec: "ac3" });
  rejects(media, "UNSUPPORTED_MEDIA");
});

test("rejects unsupported formats and codecs", () => {
  for (const container of ["matroska", "avi", "3gp", "mp4.exe"]) {
    rejects({ ...fixture(), container }, "UNSUPPORTED_MEDIA");
  }
  const media = fixture();
  media.videoStreams[0]!.codec = "prores";
  rejects(media, "UNSUPPORTED_MEDIA");
  media.videoStreams[0]!.codec = "h264";
  media.audioStreams[0]!.codec = "pcm";
  rejects(media, "UNSUPPORTED_MEDIA");
});

test("invalid metadata is rejected safely at the runtime boundary", () => {
  for (const input of [
    null,
    {},
    { ...fixture(), sizeBytes: 0 },
    { ...fixture(), sizeBytes: 1.5 },
    { ...fixture(), durationSeconds: Number.NaN },
    { ...fixture(), durationSeconds: Infinity },
    { ...fixture(), durationSeconds: 0 },
    { ...fixture(), durationSeconds: 0.0001 },
    { ...fixture(), filename: "untrusted.mp4" },
  ]) {
    rejects(input, "INVALID_MEDIA_METADATA");
  }
  for (const frameRate of [
    { num: 0, den: 1 },
    { num: 30, den: 0 },
    { num: 29.97, den: 1 },
  ]) {
    const media = fixture();
    media.videoStreams[0]!.frameRate = frameRate;
    rejects(media, "INVALID_MEDIA_METADATA");
  }
});
