import { readFile } from "node:fs/promises";
import type { LocalSource, DownloadSource } from "../media/download.js";
import { hashLocalFile } from "../media/audio-upload.js";
import { mediaJobSchema } from "../lib/bullmq.js";
import {
  buildCurationRequest,
  CurationFailure,
  type CurationRequest,
  type Candidate,
} from "./contracts.js";
import {
  curationCallBudget,
  planCurationChunks,
  mapChunkCandidates,
  deduplicateCandidates,
  splitCurationChunk,
  CHUNK_BUDGETS,
} from "./chunks.js";
import { rankCandidates, type Rank } from "./ranking.js";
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
  rank?: Rank;
  report(event: string, assetId: string, code?: string): void;
}

export class CurationProcessor {
  constructor(private readonly deps: CurationDependencies) {}

  async process(payload: unknown, shutdown?: AbortSignal): Promise<void> {
    shutdown?.throwIfAborted();
    const { assetId } = mediaJobSchema.parse(payload);
    const claim = await this.deps.store.claim(assetId);
    if (!claim) return;
    const deadline = AbortSignal.timeout(2 * 60 * 60_000);
    const signal = shutdown ? AbortSignal.any([deadline, shutdown]) : deadline;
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
      const chunks = planCurationChunks(request);
      const beforeCall = curationCallBudget();
      const proposals: Candidate[] = [];
      for (let index = 0; index < chunks.length; index++) {
        const chunk = chunks[index]!;
        beforeCall(signal);
        try {
          proposals.push(
            ...mapChunkCandidates(
              await this.deps.curate(chunk.request, signal),
              chunk,
              request,
            ),
          );
        } catch (error) {
          if (
            !(error instanceof CurationFailure) ||
            error.code !== "CURATION_REQUEST_TOO_LARGE"
          )
            throw error;
          signal.throwIfAborted();
          const children = splitCurationChunk(chunk);
          if (chunks.length - 1 + children.length > CHUNK_BUDGETS.maxChunks)
            throw new CurationFailure("CURATION_CHUNK_LIMIT");
          chunks.splice(index, 1, ...children);
          index--;
        }
      }
      const candidates = await rankCandidates(
        deduplicateCandidates(proposals),
        request,
        async (input, rankSignal) => {
          if (!this.deps.rank)
            throw new CurationFailure("CURATION_RANK_UNAVAILABLE");
          beforeCall(rankSignal);
          return this.deps.rank(input, rankSignal);
        },
        signal,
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
