import { z } from "zod";

const id = z.string().regex(/^r[0-9]{1,6}-[0-9]{1,6}$/);
export const rankingRequestSchema = z
  .strictObject({
    transcriptHash: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    candidateCount: z.number().int().min(1).max(5),
    candidates: z
      .array(
        z
          .strictObject({
            id,
            title: z.string().max(256),
            hook: z.string().max(256),
            excerpt: z.string().max(256),
            startMs: z.number().int().min(0).max(7_199_999),
            endMs: z.number().int().min(1).max(7_200_000),
          })
          .refine((candidate) => candidate.endMs > candidate.startMs),
      )
      .min(1)
      .max(16),
  })
  .refine(
    (request) =>
      new Set(request.candidates.map((candidate) => candidate.id)).size ===
      request.candidates.length,
  );
export const rankingResponseSchema = z.strictObject({
  candidateIds: z.array(id).max(5),
});
export type RankingRequest = z.infer<typeof rankingRequestSchema>;
export type RankingResponse = z.infer<typeof rankingResponseSchema>;

export function validRanking(output: RankingResponse, request: RankingRequest) {
  const allowed = new Set(request.candidates.map((candidate) => candidate.id));
  return (
    output.candidateIds.length <= request.candidateCount &&
    new Set(output.candidateIds).size === output.candidateIds.length &&
    output.candidateIds.every((candidate) => allowed.has(candidate))
  );
}
