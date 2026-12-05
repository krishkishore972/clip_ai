import { z } from "zod";
import {
  CurationFailure,
  type Candidate,
  type CurationRequest,
} from "./contracts.js";

export const rankRequestSchema = z.strictObject({
  transcriptHash: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  candidateCount: z.number().int().min(1).max(5),
  candidates: z
    .array(
      z.strictObject({
        id: z.string().regex(/^r[0-9]{1,6}-[0-9]{1,6}$/),
        title: z.string().max(256),
        hook: z.string().max(256),
        excerpt: z.string().max(256),
        startMs: z.number().int().nonnegative(),
        endMs: z.number().int().positive(),
      }),
    )
    .min(1)
    .max(16),
});
export type RankRequest = z.infer<typeof rankRequestSchema>;
export type Rank = (
  request: RankRequest,
  signal: AbortSignal,
) => Promise<unknown>;
const responseSchema = z.strictObject({
  candidateIds: z.array(z.string()).max(5),
});
export const candidateId = (candidate: Candidate) =>
  `r${candidate.startWordIndex}-${candidate.endWordIndexExclusive}`;

// Summaries are bounded only for ranking; original candidate metadata and
// transcript words remain unchanged in storage.
function summary(text: string): string {
  return Array.from(text).slice(0, 128).join("");
}
export function rankingItem(
  candidate: Candidate,
  full: CurationRequest,
): RankRequest["candidates"][number] {
  let excerpt = "";
  for (
    let index = candidate.startWordIndex;
    index < candidate.endWordIndexExclusive;
    index++
  ) {
    excerpt = summary(
      `${excerpt}${excerpt ? " " : ""}${full.words[index]!.text}`,
    );
    if (Array.from(excerpt).length >= 128) break;
  }
  return {
    id: candidateId(candidate),
    title: summary(candidate.title),
    hook: summary(candidate.hook),
    excerpt,
    startMs: candidate.startMs,
    endMs: candidate.endMs,
  };
}

export function validateRanking(raw: unknown, request: RankRequest): string[] {
  const parsed = responseSchema.safeParse(raw);
  const allowed = new Set(request.candidates.map((candidate) => candidate.id));
  if (
    !parsed.success ||
    parsed.data.candidateIds.length > request.candidateCount ||
    new Set(parsed.data.candidateIds).size !==
      parsed.data.candidateIds.length ||
    parsed.data.candidateIds.some((id) => !allowed.has(id))
  )
    throw new CurationFailure("CURATION_RANK_INVALID");
  return parsed.data.candidateIds;
}

export async function rankCandidates(
  pool: Candidate[],
  full: CurationRequest,
  rank: Rank,
  signal: AbortSignal,
): Promise<Candidate[]> {
  const count = full.constraints.candidateCount;
  let remaining = pool;
  let maxBatchSize = 16;
  while (remaining.length > count) {
    const next: Candidate[] = [];
    let start = 0;
    while (start < remaining.length) {
      const request: RankRequest = {
        transcriptHash: full.transcriptHash,
        candidateCount: count,
        candidates: [],
      };
      let end = start;
      while (
        end < remaining.length &&
        request.candidates.length < maxBatchSize
      ) {
        const item = rankingItem(remaining[end]!, full);
        const trial = { ...request, candidates: [...request.candidates, item] };
        // Bound the actual double-serialized user message, with space for the
        // small ranking system prompt below the service's 100,000-byte ceiling.
        if (
          Buffer.byteLength(
            JSON.stringify([{ role: "user", content: JSON.stringify(trial) }]),
          ) > 40_000
        )
          break;
        request.candidates.push(item);
        end++;
      }
      if (end === start || (end - start <= count && end < remaining.length))
        throw new CurationFailure("CURATION_RANK_BUDGET");
      const batch = remaining.slice(start, end);
      if (batch.length <= count) next.push(...batch);
      else {
        signal.throwIfAborted();
        let raw: unknown;
        try {
          raw = await rank(rankRequestSchema.parse(request), signal);
        } catch (error) {
          if (
            !(error instanceof CurationFailure) ||
            error.code !== "CURATION_REQUEST_TOO_LARGE"
          )
            throw error;
          signal.throwIfAborted();
          maxBatchSize = Math.max(
            count + 1,
            Math.floor(request.candidates.length / 2),
          );
          if (maxBatchSize >= request.candidates.length)
            throw new CurationFailure("CURATION_RANK_BUDGET");
          // Keep earlier successful batches; only rebuild the rejected batch.
          continue;
        }
        const selected = validateRanking(raw, request);
        const byId = new Map(
          batch.map((candidate) => [candidateId(candidate), candidate]),
        );
        next.push(...selected.map((id) => byId.get(id)!));
      }
      start = end;
    }
    if (next.length >= remaining.length)
      throw new CurationFailure("CURATION_RANK_BUDGET");
    remaining = next;
  }
  return remaining;
}
