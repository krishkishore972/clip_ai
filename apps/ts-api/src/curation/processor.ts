import { readFile } from "node:fs/promises";
import type { LocalSource, DownloadSource } from "../media/download.js";
import { hashLocalFile } from "../media/audio-upload.js";
import { mediaJobSchema } from "../lib/bullmq.js";
import {
  buildCurationRequest,
  validateCandidates,
  CurationFailure,
  type CurationRequest,
} from "./contracts.js";
import type { CurationClaim, CurationOutcome } from "./store.js";

export interface CurationDependencies {
  store: {
    claim(assetId: string): Promise<CurationClaim | null>;
    finish(claim: CurationClaim, outcome: CurationOutcome): Promise<void>;
  };
  downloader: {
    download(source: DownloadSource, signal: AbortSignal): Promise<LocalSource>;
  };
  curate(request: CurationRequest, signal: AbortSignal): Promise<unknown>;
  report(event: string, assetId: string, code?: string): void;
}

export class CurationProcessor {
  constructor(private readonly deps: CurationDependencies) {}

  async process(payload: unknown): Promise<void> {
    const { assetId } = mediaJobSchema.parse(payload);
    const claim = await this.deps.store.claim(assetId);
    if (!claim) return;
    const signal = AbortSignal.timeout(3 * 60_000);
    let local: LocalSource | undefined;
    let outcome: CurationOutcome;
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
        throw new CurationFailure("CURATION_TRANSCRIPT_HASH");
      const bytes = await readFile(local.path, { signal });
      let raw: unknown;
      try {
        raw = JSON.parse(bytes.toString("utf8"));
      } catch {
        throw new CurationFailure("CURATION_TRANSCRIPT_INVALID");
      }
      const request = buildCurationRequest(raw, claim, claim.constraints);
      const candidates =
        request.words.length === 0
          ? []
          : validateCandidates(
              await this.deps.curate(request, signal),
              request,
            );
      outcome = { kind: "ready", candidates };
    } catch (error) {
      outcome = {
        kind: "failed",
        code:
          error instanceof CurationFailure
            ? error.code
            : "CURATION_IO_UNAVAILABLE",
        retryable: error instanceof CurationFailure ? error.retryable : true,
      };
    } finally {
      try {
        await local?.cleanup();
      } catch {
        this.deps.report("CURATION_CLEANUP_FAILED", assetId);
      }
    }
    await this.deps.store.finish(claim, outcome);
    this.deps.report(
      outcome.kind === "ready" ? "CURATION_READY" : "CURATION_ATTEMPT_FAILED",
      assetId,
      outcome.kind === "failed" ? outcome.code : undefined,
    );
  }
}
