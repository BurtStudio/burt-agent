import type { CostInfo } from "./types.js";

export const isTokenCount = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const count = (n: unknown): number => isTokenCount(n) ? n : 0;

/** OpenAI-compatible prompt_tokens includes cached input; our input is uncached. */
export function openAIUsage(u: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: {
  cached_tokens?: number; cache_write_tokens?: number; cache_creation_input_tokens?: number;
  cache_creation?: { ephemeral_5m_input_tokens?: number; ephemeral_1h_input_tokens?: number };
} | null }): CostInfo {
  const details = u.prompt_tokens_details;
  const total = count(u.prompt_tokens), read = Math.min(total, count(details?.cached_tokens));
  const hour = count(details?.cache_creation?.ephemeral_1h_input_tokens);
  const write = Math.min(total - read, Math.max(count(details?.cache_write_tokens), count(details?.cache_creation_input_tokens),
    count(details?.cache_creation?.ephemeral_5m_input_tokens) + hour));
  return { inputTokens: total - read - write, outputTokens: count(u.completion_tokens), cacheReadTokens: read,
    ...(write ? { cacheWriteTokens: write, cacheWrite1hTokens: Math.min(write, hour) } : {}) };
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
