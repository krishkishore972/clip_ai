import { z } from "zod";

export const transcriptInputSchema = z.object({
  assetId: z.string().regex(/^[a-f0-9]{32}$/),
  bucket: z.string().min(1),
  key: z.string().min(1).max(1024),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  sizeBytes: z.number().int().positive().max(240_000_000),
  audioStartMs: z.number().int().min(-86_400_000).max(86_400_000),
  sourceDurationMs: z.number().int().positive().max(7_200_000),
});
export type TranscriptInput = z.infer<typeof transcriptInputSchema>;

export const TRANSCRIPT_END_TOLERANCE_MS = 2000;

const wordSchema = z.object({
  word: z.string().min(1).max(4096),
  punctuated_word: z.string().max(4096).optional(),
  start: z.number().finite().nonnegative(),
  end: z.number().finite().nonnegative(),
  confidence: z.number().min(0).max(1),
});
const responseSchema = z.object({
  metadata: z.object({
    duration: z.number().positive().max(86_400),
    channels: z.literal(1),
  }),
  results: z.object({
    channels: z
      .array(
        z.object({
          alternatives: z
            .array(
              z.object({
                transcript: z.string().max(8_000_000),
                words: z.array(wordSchema).max(200_000),
              }),
            )
            .min(1),
        }),
      )
      .length(1),
  }),
});

// Explicit allowlist: no provider text, storage identity or raw error fields.
export const timingDiagnosticSchema = z.object({
  reason: z.enum([
    "WORD_REVERSED",
    "WORD_AFTER_AUDIO",
    "WORD_BEFORE_SOURCE",
    "WORD_COLLAPSED",
    "WORD_AFTER_SOURCE",
    "WORDS_OUT_OF_ORDER",
  ]),
  wordIndex: z.number().int().nonnegative(),
  providerStartMs: z.number().finite(),
  providerEndMs: z.number().finite(),
  audioOffsetMs: z.number().int().safe(),
  sourceStartMs: z.number().int().safe(),
  sourceEndMs: z.number().int().safe(),
  sourceDurationMs: z.number().int().positive().safe(),
  audioDurationMs: z.number().int().positive().safe(),
  previousSourceStartMs: z.number().int().safe(),
});
export type TimingDiagnostic = z.infer<typeof timingDiagnosticSchema>;

export class TranscriptionFailure extends Error {
  constructor(
    readonly code: string,
    readonly retryable = false,
    readonly timing?: TimingDiagnostic,
  ) {
    super(code);
  }
}

export function normalizeTranscript(raw: unknown, input: TranscriptInput) {
  const parsed = responseSchema.safeParse(raw);
  if (!parsed.success)
    throw new TranscriptionFailure("TRANSCRIPT_RESPONSE_INVALID");
  const data = parsed.data;
  const alternative = data.results.channels[0]!.alternatives[0]!;
  if (
    Math.round(data.metadata.duration * 1000) < 1 ||
    (alternative.words.length === 0 && alternative.transcript.trim() !== "")
  )
    throw new TranscriptionFailure("TRANSCRIPT_RESPONSE_INVALID");
  let previousStart = -1;
  const words = alternative.words.map((word, wordIndex) => {
    const startMs = Math.round(word.start * 1000) + input.audioStartMs;
    const endMs = Math.round(word.end * 1000) + input.audioStartMs;
    const boundedEndMs = Math.min(
      endMs,
      Math.round(data.metadata.duration * 1000) + input.audioStartMs,
      input.sourceDurationMs,
    );
    // Correct only short end overruns. Starts are never moved: every word
    // must begin inside both media intervals and retain positive duration.
    let reason: TimingDiagnostic["reason"] | undefined;
    if (word.end <= word.start) reason = "WORD_REVERSED";
    else if (
      word.start >= data.metadata.duration ||
      word.end > data.metadata.duration + TRANSCRIPT_END_TOLERANCE_MS / 1000
    )
      reason = "WORD_AFTER_AUDIO";
    else if (startMs < 0) reason = "WORD_BEFORE_SOURCE";
    else if (
      startMs >= input.sourceDurationMs ||
      word.end * 1000 + input.audioStartMs >
        input.sourceDurationMs + TRANSCRIPT_END_TOLERANCE_MS
    )
      reason = "WORD_AFTER_SOURCE";
    else if (boundedEndMs <= startMs) reason = "WORD_COLLAPSED";
    else if (startMs < previousStart) reason = "WORDS_OUT_OF_ORDER";
    if (reason) {
      const diagnostic = timingDiagnosticSchema.safeParse({
        reason,
        wordIndex,
        providerStartMs: word.start * 1000,
        providerEndMs: word.end * 1000,
        audioOffsetMs: input.audioStartMs,
        sourceStartMs: startMs,
        sourceEndMs: endMs,
        sourceDurationMs: input.sourceDurationMs,
        audioDurationMs: Math.round(data.metadata.duration * 1000),
        previousSourceStartMs: previousStart,
      });
      throw new TranscriptionFailure(
        "TRANSCRIPT_TIMING_INVALID",
        false,
        diagnostic.success ? diagnostic.data : undefined,
      );
    }
    previousStart = startMs;
    return {
      word: word.word,
      ...(word.punctuated_word ? { punctuatedWord: word.punctuated_word } : {}),
      startMs,
      endMs: boundedEndMs,
      confidence: word.confidence,
    };
  });
  const document = {
    schemaVersion: 1,
    assetId: input.assetId,
    provider: "deepgram",
    model: "nova-3",
    requestedLanguage: "multi",
    audioStartMs: input.audioStartMs,
    audioDurationMs: Math.round(data.metadata.duration * 1000),
    sourceDurationMs: input.sourceDurationMs,
    transcript: alternative.transcript,
    words,
  };
  const bytes = Buffer.from(JSON.stringify(document));
  if (bytes.length > 16_777_216)
    throw new TranscriptionFailure("TRANSCRIPT_SIZE_LIMIT");
  return { document, bytes };
}
