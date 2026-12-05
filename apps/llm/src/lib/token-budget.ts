import { countTokens } from "gpt-tokenizer/model/gpt-oss-120b";
import { CURATION_BUDGETS } from "../config/curation.js";

export interface PromptMessage {
  role: "system" | "user";
  content: string;
}

export function promptInputTokens(messages: PromptMessage[]): number {
  // The model-specific entry point adds Harmony delimiters and assistant prefix.
  // Literal markers in quoted transcript text must not become control tokens.
  return countTokens(messages, { disallowedSpecial: new Set() });
}

export function promptFitsTokenBudget(
  messages: PromptMessage[],
  maxOutputTokens: number,
  maxInputTokens: number,
): boolean {
  const inputTokens = promptInputTokens(messages);
  return (
    inputTokens <= maxInputTokens &&
    inputTokens + maxOutputTokens + CURATION_BUDGETS.safetyTokens <=
      CURATION_BUDGETS.contextTokens
  );
}
