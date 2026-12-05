import {
  CurationFailure,
  validateCandidates,
  type Candidate,
  type CurationRequest,
} from "./contracts.js";

export const CHUNK_BUDGETS = {
  maxWords: 6000,
  maxCompactBytes: 40_000,
  maxWireBytes: 256 * 1024,
  maxChunks: 64,
  maxCalls: 96,
} as const;
export interface CurationChunk {
  startIndex: number;
  request: CurationRequest;
}

export function curationCallBudget(maximum = CHUNK_BUDGETS.maxCalls) {
  let calls = 0;
  return (signal: AbortSignal) => {
    signal.throwIfAborted();
    if (++calls > maximum) throw new CurationFailure("CURATION_CALL_LIMIT");
  };
}

function compact(request: CurationRequest) {
  return {
    transcriptHash: request.transcriptHash,
    words: request.words.map((word) => word.text),
    startsMs: request.words.map((word) => word.startMs),
    endsMs: request.words.map((word) => word.endMs),
    constraints: request.constraints,
  };
}
export function compactRequestBytes(request: CurationRequest): number {
  return Buffer.byteLength(JSON.stringify(compact(request)));
}

export function planCurationChunks(
  full: CurationRequest,
  budgets: {
    maxWords: number;
    maxCompactBytes: number;
    maxWireBytes: number;
    maxChunks: number;
  } = CHUNK_BUDGETS,
): CurationChunk[] {
  if (
    !Object.values(budgets).every(
      (value) => Number.isSafeInteger(value) && value > 0,
    )
  )
    throw new CurationFailure("CURATION_CHUNK_CONFIG");
  const empty = { ...full, words: [] };
  const compactBase = compactRequestBytes(empty);
  const wireBase = Buffer.byteLength(JSON.stringify(empty));
  const chunks: CurationChunk[] = [];
  let start = 0;
  while (start < full.words.length) {
    if (chunks.length >= budgets.maxChunks)
      throw new CurationFailure("CURATION_CHUNK_LIMIT");
    let end = start;
    let compactBytes = compactBase;
    let wireBytes = wireBase;
    while (end < full.words.length && end - start < budgets.maxWords) {
      const word = full.words[end]!;
      const compactCost =
        Buffer.byteLength(JSON.stringify(word.text)) +
        String(word.startMs).length +
        String(word.endMs).length +
        (end > start ? 3 : 0);
      const wireCost =
        Buffer.byteLength(JSON.stringify({ ...word, index: end - start })) +
        (end > start ? 1 : 0);
      if (
        compactBytes + compactCost > budgets.maxCompactBytes ||
        wireBytes + wireCost > budgets.maxWireBytes
      )
        break;
      compactBytes += compactCost;
      wireBytes += wireCost;
      end++;
    }
    if (end === start) throw new CurationFailure("CURATION_CHUNK_TOO_LARGE");
    chunks.push({
      startIndex: start,
      request: {
        ...full,
        words: full.words
          .slice(start, end)
          .map((word, index) => ({ ...word, index })),
      },
    });
    if (end === full.words.length) break;
    const threshold = full.words[end]!.startMs - full.constraints.maxDurationMs;
    let next = end;
    while (next > start && full.words[next - 1]!.startMs >= threshold) next--;
    if (next <= start) throw new CurationFailure("CURATION_CHUNK_DENSE");
    start = next;
  }
  return chunks;
}

export function mapChunkCandidates(
  raw: unknown,
  chunk: CurationChunk,
  full: CurationRequest,
): Candidate[] {
  const mapped = validateCandidates(raw, chunk.request).map((candidate) => ({
    startWordIndex: candidate.startWordIndex + chunk.startIndex,
    endWordIndexExclusive: candidate.endWordIndexExclusive + chunk.startIndex,
    title: candidate.title,
    hook: candidate.hook,
    reason: candidate.reason,
  }));
  return validateCandidates({ candidates: mapped }, full);
}

export function splitCurationChunk(chunk: CurationChunk): CurationChunk[] {
  const size = chunk.request.words.length;
  if (size <= 1) throw new CurationFailure("CURATION_CHUNK_TOO_LARGE");
  // Existing planning preserves max-duration overlap and fails on no progress.
  // Each child is strictly smaller; retain source times and global offsets.
  return planCurationChunks(chunk.request, {
    ...CHUNK_BUDGETS,
    maxWords: Math.ceil(size / 2),
  }).map((child) => ({
    ...child,
    startIndex: chunk.startIndex + child.startIndex,
  }));
}

export function deduplicateCandidates(candidates: Candidate[]): Candidate[] {
  const seen = new Set<string>();
  return candidates.filter((candidate) => {
    const key = `${candidate.startWordIndex}:${candidate.endWordIndexExclusive}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
