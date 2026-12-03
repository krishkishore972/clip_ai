import { randomBytes } from "node:crypto";
import { mediaJobSchema } from "../lib/bullmq.js";
import {
  AudioArtifactFailure,
  createAudioDerivativeKey,
  hashLocalFile,
  type UploadedAudioArtifact,
} from "../media/audio-upload.js";
import {
  DownloadFailure,
  type DownloadSource,
  type LocalSource,
} from "../media/download.js";
import {
  ExtractionFailure,
  type ExtractedAudio,
} from "../media/extract-audio.js";
import { ProbeFailure, type probeLocalMedia } from "../media/probe.js";
import {
  MediaPolicyRejection,
  type ValidatedMedia,
} from "../media/validation-policy.js";
import type {
  ClaimedMedia,
  MediaClaimResult,
  MediaClaimStore,
  MediaFinishOutcome,
} from "./media-claims.js";

const SAFE_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
const AUDIO_START_LIMIT_MS = 86_400_000;
// Damaged or incompatible output will not improve by downloading again.
const PERMANENT_EXTRACTION = new Set([
  "EXTRACTION_CONFIG",
  "EXTRACTION_METADATA",
  "EXTRACTION_TIMING",
  "EXTRACTION_INVALID_OUTPUT",
  "EXTRACTION_OUTPUT_LIMIT",
]);
const PERMANENT_ARTIFACT = new Set([
  "AUDIO_ARTIFACT_INVALID",
  "AUDIO_ARTIFACT_VERIFY",
]);

export interface MediaProcessorOptions {
  taskTimeoutMs: number;
  probeTimeoutMs: number;
  extractionTimeoutMs: number;
}

export interface MediaProcessorDependencies {
  store: Pick<MediaClaimStore, "claim" | "finish">;
  downloader: {
    download(input: DownloadSource, signal?: AbortSignal): Promise<LocalSource>;
  };
  uploader: {
    upload(
      path: string,
      input: { sizeBytes: number; sha256: string; key: string },
      signal?: AbortSignal,
    ): Promise<UploadedAudioArtifact>;
  };
  probe: typeof probeLocalMedia;
  extract: (
    path: string,
    inspected: ValidatedMedia,
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ) => Promise<ExtractedAudio>;
  report?: (
    event:
      | "MEDIA_CLAIMED"
      | "MEDIA_BUSY"
      | "MEDIA_SKIPPED"
      | "MEDIA_READY"
      | "MEDIA_REJECTED"
      | "MEDIA_PREP_FAILED"
      | "MEDIA_RETRY"
      | "MEDIA_CLEANUP_FAILED",
    fields: { assetId: string; attempt?: number; code?: string },
  ) => void;
}

export class MediaProcessor {
  constructor(
    private readonly dependencies: MediaProcessorDependencies,
    private readonly options: MediaProcessorOptions,
  ) {
    for (const [value, maximum] of [
      [options.taskTimeoutMs, 20 * 60_000],
      [options.probeTimeoutMs, 60_000],
      [options.extractionTimeoutMs, 15 * 60_000],
    ] as const) {
      if (!Number.isInteger(value) || value < 1 || value > maximum) {
        throw new Error("Invalid media processor configuration");
      }
    }
  }

  async process(
    input: unknown,
    signal?: AbortSignal,
  ): Promise<"processed" | "skipped"> {
    const parsed = mediaJobSchema.safeParse(input);
    if (!parsed.success) return "skipped";
    const { assetId } = parsed.data;
    const token = randomBytes(16).toString("hex");
    const claimed = await this.dependencies.store.claim(assetId, token);
    if (claimed.kind === "busy") {
      this.report("MEDIA_BUSY", { assetId });
      return "skipped";
    }
    if (claimed.kind === "skip") {
      this.report("MEDIA_SKIPPED", { assetId });
      return "skipped";
    }
    return this.runClaim(claimed.media, signal);
  }

  private async runClaim(
    claimed: ClaimedMedia,
    outerSignal?: AbortSignal,
  ): Promise<"processed"> {
    this.report("MEDIA_CLAIMED", {
      assetId: claimed.assetId,
      attempt: claimed.attempt,
    });
    const controller = new AbortController();
    const bounded = outerSignal
      ? AbortSignal.any([outerSignal, controller.signal])
      : controller.signal;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.options.taskTimeoutMs);
    let source: LocalSource | undefined;
    let audio: ExtractedAudio | undefined;
    try {
      let outcome: MediaFinishOutcome;
      try {
        const finished = await this.inspectAndPrepare(
          claimed,
          bounded,
          () => timedOut,
          (local, derived) => {
            source = local;
            audio = derived;
          },
        );
        outcome = finished;
      } catch {
        outcome = {
          kind: "retry",
          code: timedOut ? "TASK_TIMEOUT" : "PROCESS_FAILED",
        };
      }
      await this.dependencies.store.finish(claimed, outcome);
      this.reportOutcome(claimed, outcome);
      return "processed";
    } finally {
      clearTimeout(timer);
      let cleanupFailed = false;
      try {
        await audio?.cleanup();
      } catch {
        cleanupFailed = true;
      }
      try {
        await source?.cleanup();
      } catch {
        cleanupFailed = true;
      }
      if (cleanupFailed) {
        this.report("MEDIA_CLEANUP_FAILED", {
          assetId: claimed.assetId,
          attempt: claimed.attempt,
        });
      }
    }
  }

  private async inspectAndPrepare(
    claimed: ClaimedMedia,
    signal: AbortSignal,
    timedOut: () => boolean,
    remember: (source: LocalSource, audio?: ExtractedAudio) => void,
  ): Promise<MediaFinishOutcome> {
    let source: LocalSource;
    try {
      source = await this.dependencies.downloader.download(
        {
          bucket: claimed.bucket,
          key: claimed.key,
          sizeBytes: claimed.sizeBytes,
        },
        signal,
      );
      remember(source);
    } catch (error) {
      return this.retry(
        undefined,
        stageCode(error, "DOWNLOAD_FAILED", timedOut(), DownloadFailure),
      );
    }

    let inspected: ValidatedMedia;
    try {
      inspected = await this.dependencies.probe(source.path, {
        signal,
        timeoutMs: this.options.probeTimeoutMs,
      });
    } catch (error) {
      if (error instanceof MediaPolicyRejection) {
        return { kind: "rejected", code: error.code };
      }
      return this.retry(
        undefined,
        stageCode(error, "PROBE_FAILED", timedOut(), ProbeFailure),
      );
    }

    let sourceSha256: string;
    try {
      sourceSha256 = await hashLocalFile(source.path, source.sizeBytes, signal);
    } catch (error) {
      return this.retry(
        inspected,
        stageCode(
          error,
          "SOURCE_HASH_FAILED",
          timedOut(),
          AudioArtifactFailure,
        ),
      );
    }

    let audio: ExtractedAudio;
    try {
      audio = await this.dependencies.extract(source.path, inspected, {
        signal,
        timeoutMs: this.options.extractionTimeoutMs,
      });
      remember(source, audio);
    } catch (error) {
      if (
        error instanceof ExtractionFailure &&
        PERMANENT_EXTRACTION.has(error.code)
      ) {
        return {
          kind: "prep_failed",
          metadata: inspected,
          code: error.code,
        };
      }
      return this.retry(
        inspected,
        stageCode(error, "EXTRACTION_FAILED", timedOut(), ExtractionFailure),
      );
    }

    if (Math.abs(audio.audioStartMs) > AUDIO_START_LIMIT_MS) {
      return {
        kind: "prep_failed",
        metadata: inspected,
        code: "PREPARATION_TIMING_OUT_OF_RANGE",
      };
    }

    let audioSha256: string;
    try {
      audioSha256 = await hashLocalFile(audio.path, audio.sizeBytes, signal);
    } catch (error) {
      return this.retry(
        inspected,
        stageCode(error, "AUDIO_HASH_FAILED", timedOut(), AudioArtifactFailure),
      );
    }

    let uploaded: UploadedAudioArtifact;
    try {
      uploaded = await this.dependencies.uploader.upload(
        audio.path,
        {
          sizeBytes: audio.sizeBytes,
          sha256: audioSha256,
          key: createAudioDerivativeKey(claimed.assetId, claimed.outputId),
        },
        signal,
      );
    } catch (error) {
      if (
        error instanceof AudioArtifactFailure &&
        PERMANENT_ARTIFACT.has(error.code)
      ) {
        return {
          kind: "prep_failed",
          metadata: inspected,
          code: error.code,
        };
      }
      return this.retry(
        inspected,
        stageCode(
          error,
          "AUDIO_UPLOAD_FAILED",
          timedOut(),
          AudioArtifactFailure,
        ),
      );
    }

    return {
      kind: "ready",
      metadata: inspected,
      artifact: {
        bucket: uploaded.bucket,
        key: uploaded.key,
        sha256: uploaded.sha256,
        sizeBytes: uploaded.sizeBytes,
        audioStartMs: audio.audioStartMs,
        sourceSha256,
      },
    };
  }

  private retry(
    metadata: ValidatedMedia | undefined,
    code: string,
  ): MediaFinishOutcome {
    return { kind: "retry", code, metadata };
  }

  private reportOutcome(
    claimed: ClaimedMedia,
    outcome: MediaFinishOutcome,
  ): void {
    if (outcome.kind === "ready") {
      this.report("MEDIA_READY", {
        assetId: claimed.assetId,
        attempt: claimed.attempt,
      });
      return;
    }
    if (outcome.kind === "rejected") {
      this.report("MEDIA_REJECTED", {
        assetId: claimed.assetId,
        attempt: claimed.attempt,
        code: outcome.code,
      });
      return;
    }
    if (outcome.kind === "prep_failed") {
      this.report("MEDIA_PREP_FAILED", {
        assetId: claimed.assetId,
        attempt: claimed.attempt,
        code: outcome.code,
      });
      return;
    }
    this.report("MEDIA_RETRY", {
      assetId: claimed.assetId,
      attempt: claimed.attempt,
      code: outcome.code,
    });
  }

  private report(
    event: Parameters<NonNullable<MediaProcessorDependencies["report"]>>[0],
    fields: { assetId: string; attempt?: number; code?: string },
  ): void {
    try {
      this.dependencies.report?.(event, fields);
    } catch {
      // Logging must never change processing outcomes.
    }
  }
}

function stageCode(
  error: unknown,
  fallback: string,
  timedOut: boolean,
  expected: new (...args: never[]) => Error,
): string {
  if (timedOut) return "TASK_TIMEOUT";
  if (
    error instanceof expected &&
    "code" in error &&
    typeof error.code === "string" &&
    SAFE_CODE.test(error.code)
  ) {
    return error.code;
  }
  return fallback;
}
