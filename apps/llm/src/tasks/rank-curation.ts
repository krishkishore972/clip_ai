import { readFile } from "node:fs/promises";
import { z } from "zod";
import { CURATION_BUDGETS } from "../config/curation.js";
import { promptFitsTokenBudget } from "../lib/token-budget.js";
import { CurationError, safeProviderStatus, type Complete } from "./curate.js";
import {
  rankingRequestSchema,
  rankingResponseSchema,
  validRanking,
  type RankingResponse,
} from "../schemas/ranking.js";

const completionSchema = z.object({
  choices: z
    .array(
      z.object({
        finish_reason: z.literal("stop"),
        message: z.object({ content: z.string() }),
      }),
    )
    .length(1),
});

export async function createRanker(
  promptPath: string,
  complete?: Complete,
  maxInputTokens: number = CURATION_BUDGETS.maxInputTokens,
) {
  if (
    !Number.isSafeInteger(maxInputTokens) ||
    maxInputTokens <= 0 ||
    maxInputTokens > CURATION_BUDGETS.maxInputTokens
  )
    throw new CurationError("CONFIGURATION");
  let prompt: string;
  try {
    prompt = await readFile(promptPath, "utf8");
  } catch {
    throw new CurationError("CONFIGURATION");
  }
  if (!prompt.trim()) throw new CurationError("CONFIGURATION");
  let send = complete;
  if (!send) {
    const { groq } = await import("../providers/groq.js");
    send = (request, options) => groq.chat.completions.create(request, options);
  }
  const invoke = send;
  return async (
    raw: unknown,
    signal?: AbortSignal,
  ): Promise<RankingResponse> => {
    const parsed = rankingRequestSchema.safeParse(raw);
    if (!parsed.success) throw new CurationError("INVALID_INPUT");
    if (signal?.aborted) throw new CurationError("CANCELLED");
    const messages = [
      { role: "system" as const, content: prompt },
      { role: "user" as const, content: JSON.stringify(parsed.data) },
    ];
    if (
      Buffer.byteLength(JSON.stringify(messages)) >
        CURATION_BUDGETS.maxPromptBytes ||
      !promptFitsTokenBudget(
        messages,
        CURATION_BUDGETS.maxOutputTokens,
        maxInputTokens,
      )
    )
      throw new CurationError("PROMPT_TOO_LARGE");
    const controller = new AbortController();
    const combined = signal
      ? AbortSignal.any([signal, controller.signal])
      : controller.signal;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const deadline = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new CurationError("TIMEOUT"));
        }, CURATION_BUDGETS.overallTimeoutMs);
      });
      let response: unknown;
      try {
        response = await Promise.race([
          invoke(
            {
              model: "openai/gpt-oss-120b",
              stream: false,
              response_format: { type: "json_object" },
              max_completion_tokens: CURATION_BUDGETS.maxOutputTokens,
              messages,
            },
            {
              timeout: CURATION_BUDGETS.timeoutMs,
              maxRetries: 1,
              signal: combined,
            },
          ),
          deadline,
        ]);
      } catch (error) {
        if (error instanceof CurationError) throw error;
        throw new CurationError(
          signal?.aborted ? "CANCELLED" : "PROVIDER_FAILED",
          safeProviderStatus(error),
        );
      }
      if (combined.aborted)
        throw new CurationError(signal?.aborted ? "CANCELLED" : "TIMEOUT");
      const completion = completionSchema.safeParse(response);
      const content = completion.success
        ? completion.data.choices[0]!.message.content
        : undefined;
      if (
        !content ||
        Buffer.byteLength(content) > CURATION_BUDGETS.maxResponseBytes
      )
        throw new CurationError("INVALID_RESPONSE");
      let json: unknown;
      try {
        json = JSON.parse(content);
      } catch {
        throw new CurationError("INVALID_RESPONSE");
      }
      const output = rankingResponseSchema.safeParse(json);
      if (!output.success || !validRanking(output.data, parsed.data))
        throw new CurationError("INVALID_RESPONSE");
      return output.data;
    } finally {
      clearTimeout(timer);
    }
  };
}
