// Initial configurable budgets, not measured model-quality guarantees.
export const CURATION_LIMITS = {
  maxCandidates: 5,
  maxClipDurationMs: 60_000,
  maxTranscriptWords: 12_000,
  maxWordBytes: 512,
  maxMetadataCharacters: 1_000,
} as const;

export const CURATION_BUDGETS = {
  timeoutMs: 30_000,
  overallTimeoutMs: 65_000,
  maxPromptBytes: 100_000,
  maxOutputTokens: 8_192,
  maxResponseBytes: 32 * 1024,
  contextTokens: 131_072,
  // Extra provider-side formatting is not visible in our chat messages.
  safetyTokens: 1_024,
  maxInputTokens: 131_072 - 8_192 - 1_024,
} as const;
