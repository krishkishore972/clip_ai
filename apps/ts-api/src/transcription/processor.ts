import { createHash } from "node:crypto";
import { mediaJobSchema } from "../lib/bullmq.js";
import { hashLocalFile } from "../media/audio-upload.js";
import type { LocalSource, DownloadSource } from "../media/download.js";
import {
  normalizeTranscript,
  timingDiagnosticSchema,
  TranscriptionFailure,
  type TimingDiagnostic,
} from "./contracts.js";
import type { TranscriptClaim, TranscriptArtifact } from "./store.js";

export interface TranscriptDependencies {
  store: {
    claim(assetId: string): Promise<TranscriptClaim | null>;
    finish(
      claim: TranscriptClaim,
      outcome:
        | { kind: "ready"; artifact: TranscriptArtifact }
        | { kind: "failed"; code: string; retryable: boolean },
    ): Promise<void>;
  };
  downloader: {
    download(source: DownloadSource, signal: AbortSignal): Promise<LocalSource>;
  };
  transcribe(path: string, signal: AbortSignal): Promise<unknown>;
  upload(
    key: string,
    bytes: Buffer,
    sha256: string,
    signal: AbortSignal,
  ): Promise<void>;
  report(event: string, assetId: string, timing?: TimingDiagnostic): void;
}

export class TranscriptProcessor {
  constructor(private readonly deps: TranscriptDependencies) {}

  async process(payload: unknown): Promise<void> {
    const { assetId } = mediaJobSchema.parse(payload);
    const claim = await this.deps.store.claim(assetId);
    if (!claim) return;
    const signal = AbortSignal.timeout(20 * 60_000);
    let local: LocalSource | undefined;
    let outcome: Parameters<TranscriptDependencies["store"]["finish"]>[1];
    try {
      local = await this.deps.downloader.download(
        {
          bucket: claim.bucket,
          key: claim.key,
          sizeBytes: claim.sizeBytes,
        },
        signal,
      );
      if (
        (await hashLocalFile(local.path, claim.sizeBytes, signal)) !==
        claim.sha256
      )
        throw new TranscriptionFailure("TRANSCRIPT_AUDIO_HASH");
      const raw = await this.deps.transcribe(local.path, signal);
      const { document, bytes } = normalizeTranscript(raw, claim);
      const key = `uploads/${assetId}/derived/v1/${claim.outputId}/transcript.json`;
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      await this.deps.upload(key, bytes, sha256, signal);
      outcome = {
        kind: "ready",
        artifact: {
          key,
          sha256,
          sizeBytes: bytes.length,
          wordCount: document.words.length,
          durationMs: document.audioDurationMs,
        },
      };
    } catch (error) {
      if (error instanceof TranscriptionFailure) {
        const timing = timingDiagnosticSchema.safeParse(error.timing);
        if (timing.success)
          this.deps.report("TRANSCRIPT_TIMING_REJECTED", assetId, timing.data);
      }
      outcome = {
        kind: "failed",
        code:
          error instanceof TranscriptionFailure
            ? error.code
            : "TRANSCRIPT_IO_UNAVAILABLE",
        retryable:
          error instanceof TranscriptionFailure ? error.retryable : true,
      };
    } finally {
      try {
        await local?.cleanup();
      } catch {
        this.deps.report("TRANSCRIPT_CLEANUP_FAILED", assetId);
      }
    }
    // A failed commit is not reclassified as a provider failure. Recovery will
    // replace the lease; an uploaded but uncommitted JSON may remain orphaned.
    await this.deps.store.finish(claim, outcome);
    this.deps.report(
      outcome.kind === "ready"
        ? "TRANSCRIPT_READY"
        : "TRANSCRIPT_ATTEMPT_FAILED",
      assetId,
    );
  }
}
