/**
 * Provider factory.
 *
 * Usage:
 *   const provider = createProvider("anthropic", { apiKey: "..." });
 */

import type { Provider } from "./provider.js";
import { createAnthropicProvider } from "./anthropic.js";
import type { AnthropicProviderOptions } from "./anthropic.js";
import { createOpenAIProvider } from "./openai.js";
import type { OpenAIProviderOptions } from "./openai.js";

export type { Provider, MessageCreateParams, ProviderStreamEvent, ModelInfo } from "./provider.js";

export type ProviderName = "anthropic" | "openai";

export type ProviderOptions = AnthropicProviderOptions | OpenAIProviderOptions;

const PROVIDER_FACTORIES: Record<
  ProviderName,
  (options: ProviderOptions) => Provider
> = {
  anthropic: (opts) => createAnthropicProvider(opts as AnthropicProviderOptions),
  openai: (opts) => createOpenAIProvider(opts as OpenAIProviderOptions),
};

/**
 * Create an LLM provider by name.
 */
export function createProvider(
  name: ProviderName,
  options: ProviderOptions = {},
): Provider {
  const factory = PROVIDER_FACTORIES[name];
  if (!factory) {
    throw new Error(
      `Unknown provider: ${name}. Available: ${Object.keys(PROVIDER_FACTORIES).join(", ")}`,
    );
  }
  return factory(options);
}

/**
 * List all available provider names.
 */
export function getAvailableProviders(): ProviderName[] {
  return Object.keys(PROVIDER_FACTORIES) as ProviderName[];
}
