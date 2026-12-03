import { z } from "zod";

export const CURATION_TRANSCRIPT_MAX_WORDS = 200_000;

export class CurationFailure extends Error {
  constructor(
    readonly code: string,
    readonly retryable = false,
  ) {
    super(code);
  }
}

export const constraintsSchema = z
  .object({
    candidateCount: z.number().int().min(1).max(5),
    minDurationMs: z.number().int().min(1).max(60_000),
    maxDurationMs: z.number().int().min(1).max(60_000),
  })
  .refine((value) => value.minDurationMs <= value.maxDurationMs);
export type Constraints = z.infer<typeof constraintsSchema>;

const transcriptSchema = z.object({
  schemaVersion: z.literal(1),
  assetId: z.string().regex(/^[a-f0-9]{32}$/),
  sourceDurationMs: z.number().int().positive().max(7_200_000),
  words: z
    .array(
      z.object({
        word: z.string().refine((text) => text.trim().length > 0),
        punctuatedWord: z.string().optional(),
        startMs: z.number().int().nonnegative(),
        endMs: z.number().int().positive(),
      }),
    )
    .max(CURATION_TRANSCRIPT_MAX_WORDS),
});
export const requestSchema = z.strictObject({
  transcriptHash: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  words: z
    .array(
      z.strictObject({
        index: z.number().int().nonnegative(),
        text: z
          .string()
          .refine(
            (text) => text.trim().length > 0 && Buffer.byteLength(text) <= 512,
          ),
        startMs: z.number().int().nonnegative(),
        endMs: z.number().int().positive(),
      }),
    )
    .max(CURATION_TRANSCRIPT_MAX_WORDS),
  constraints: constraintsSchema,
});
export type CurationRequest = z.infer<typeof requestSchema>;

const metadataText = z
  .string()
  .max(1000)
  .refine((text) => text.trim().length > 0 && !text.includes("\0"));
const proposalSchema = z.strictObject({
  startWordIndex: z.number().int().nonnegative(),
  endWordIndexExclusive: z.number().int().positive(),
  title: metadataText,
  hook: metadataText,
  reason: metadataText,
});
const responseSchema = z.strictObject({
  candidates: z.array(proposalSchema).max(5),
});
export type Candidate = z.infer<typeof proposalSchema> & {
  startMs: number;
  endMs: number;
};

export function buildCurationRequest(
  raw: unknown,
  snapshot: {
    assetId: string;
    sha256: string;
    wordCount: number;
    sourceDurationMs: number;
  },
  constraints: Constraints,
): CurationRequest {
  const parsed = transcriptSchema.safeParse(raw);
  if (!parsed.success) throw new CurationFailure("CURATION_TRANSCRIPT_INVALID");
  const doc = parsed.data;
  if (
    doc.assetId !== snapshot.assetId ||
    doc.sourceDurationMs !== snapshot.sourceDurationMs ||
    doc.words.length !== snapshot.wordCount
  )
    throw new CurationFailure("CURATION_TRANSCRIPT_MISMATCH");
  const words = doc.words.map((word, index) => {
    const text = word.punctuatedWord || word.word;
    if (
      word.endMs <= word.startMs ||
      word.endMs > snapshot.sourceDurationMs ||
      (index > 0 && word.startMs < doc.words[index - 1]!.startMs) ||
      text.includes("\0")
    )
      throw new CurationFailure("CURATION_TRANSCRIPT_INVALID");
    return { index, text, startMs: word.startMs, endMs: word.endMs };
  });
  const request = requestSchema.safeParse({
    transcriptHash: `sha256:${snapshot.sha256}`,
    words,
    constraints,
  });
  if (!request.success) throw new CurationFailure("CURATION_INPUT_INVALID");
  return request.data;
}

export function validateCandidates(
  raw: unknown,
  request: CurationRequest,
): Candidate[] {
  const parsed = responseSchema.safeParse(raw);
  if (
    !parsed.success ||
    parsed.data.candidates.length > request.constraints.candidateCount
  )
    throw new CurationFailure("CURATION_RESPONSE_INVALID");
  const ranges = new Set<string>();
  return parsed.data.candidates.map((candidate) => {
    const { startWordIndex: start, endWordIndexExclusive: end } = candidate;
    const range = `${start}:${end}`;
    if (end <= start || end > request.words.length || ranges.has(range))
      throw new CurationFailure("CURATION_RESPONSE_INVALID");
    ranges.add(range);
    const startMs = request.words[start]!.startMs;
    let endMs = startMs;
    for (let index = start; index < end; index++)
      endMs = Math.max(endMs, request.words[index]!.endMs);
    const duration = endMs - startMs;
    if (
      duration < request.constraints.minDurationMs ||
      duration > request.constraints.maxDurationMs
    )
      throw new CurationFailure("CURATION_RESPONSE_INVALID");
    return { ...candidate, startMs, endMs };
  });
}
