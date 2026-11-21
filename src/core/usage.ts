import type { CostInfo } from "./types.js";

const count = (n: unknown): number => typeof n === "number" && Number.isFinite(n) && n > 0 ? n : 0;

/** OpenAI-compatible prompt_tokens includes cached input; our input is uncached. */
export function openAIUsage(u: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } | null }): CostInfo {
  const total = count(u.prompt_tokens), read = Math.min(total, count(u.prompt_tokens_details?.cached_tokens));
  return { inputTokens: total - read, outputTokens: count(u.completion_tokens), cacheReadTokens: read };
}

/** Anthropic's ordinary input, cache reads and cache writes are disjoint. */
export function anthropicUsage(u: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number; cache_creation?: { ephemeral_5m_input_tokens?: number; ephemeral_1h_input_tokens?: number } | null }): CostInfo {
  const oneHour = count(u.cache_creation?.ephemeral_1h_input_tokens);
  const written = Math.max(count(u.cache_creation_input_tokens), count(u.cache_creation?.ephemeral_5m_input_tokens) + oneHour);
  return { inputTokens: count(u.input_tokens), outputTokens: count(u.output_tokens), cacheReadTokens: count(u.cache_read_input_tokens), cacheWriteTokens: written, cacheWrite1hTokens: oneHour };
}

export const totalInputTokens = (u: CostInfo): number => u.inputTokens + (u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0);

export function usageData(model: string, u: CostInfo): Record<string, unknown> {
  return { model, input: u.inputTokens, output: u.outputTokens, cacheRead: u.cacheReadTokens ?? 0, cacheWrite: u.cacheWriteTokens ?? 0, cacheWrite1h: u.cacheWrite1hTokens ?? 0 };
}
