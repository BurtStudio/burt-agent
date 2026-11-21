/**
 * Default configuration values.
 */

import type { ProviderName } from "../providers/index.js";

export interface BurtConfig {
  /** LLM provider. */
  provider: ProviderName;
  /** Model ID (provider-specific). */
  model: string;
  /** Maximum output tokens per response. */
  maxTokens: number;
  /** Temperature for generation. */
  temperature: number;
  /** System prompt prepended to all conversations. */
  systemPrompt: string;
  /** Permission mode. */
  permissionMode: "normal" | "permissive" | "strict";
  /** Custom permission rules. */
  permissionRules: Array<{
    tool: string;
    behavior: "allow" | "deny" | "ask";
    reason?: string;
  }>;
  /** API keys (prefer env vars over config). */
  apiKeys: {
    anthropic?: string;
    openai?: string;
  };
  /** Theme. */
  theme: "auto" | "dark" | "light";
  /** Whether to show thinking/reasoning tokens. */
  showThinking: boolean;
  /** Enable extended thinking if supported by the model. */
  enableThinking: boolean;
  /** Thinking budget tokens. */
  thinkingBudget: number;
}

export const DEFAULT_CONFIG: BurtConfig = {
  provider: "anthropic",
  model: "claude-sonnet-4-20250514",
  maxTokens: 16_384,
  temperature: 0,
  systemPrompt: buildDefaultSystemPrompt(),
  permissionMode: "normal",
  permissionRules: [],
  apiKeys: {},
  theme: "auto",
  showThinking: false,
  enableThinking: false,
  thinkingBudget: 10_000,
};

function buildDefaultSystemPrompt(): string {
  return `You are Burt, an expert AI coding assistant running in the user's terminal.

You have access to tools for reading, writing, and searching files, as well as executing shell commands.

Guidelines:
- Be concise and direct. Avoid unnecessary preamble.
- When editing code, preserve the existing style and conventions.
- Prefer editing existing files over creating new ones.
- Always read a file before editing it.
- After making changes, briefly explain what you did and why.
- If a task is ambiguous, ask for clarification.
- Use tools to verify your work (e.g., run tests, check for errors).

Current working directory: {{cwd}}
Operating system: {{os}}
Date: {{date}}`;
}
