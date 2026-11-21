/**
 * LLM Provider interface.
 *
 * Abstracts away the differences between Anthropic, OpenAI, and future APIs.
 * Each provider translates burt's internal message format to/from the native API format.
 */

import type { Message, ToolSchema, CostInfo } from "../core/types.js";

// ---------------------------------------------------------------------------
// Provider stream events (provider-agnostic)
// ---------------------------------------------------------------------------

export interface ProviderTextDelta {
  type: "text_delta";
  text: string;
}

export interface ProviderThinkingDelta {
  type: "thinking_delta";
  thinking: string;
}

export interface ProviderToolUseStart {
  type: "tool_use_start";
  id: string;
  name: string;
}

export interface ProviderToolInputDelta {
  type: "tool_input_delta";
  id: string;
  partialJson: string;
}

export interface ProviderToolUseEnd {
  type: "tool_use_end";
  id: string;
}

export interface ProviderMessageStart {
  type: "message_start";
  messageId: string;
}

export interface ProviderMessageDelta {
  type: "message_delta";
  stopReason: string | null;
}

export interface ProviderMessageComplete {
  type: "message_complete";
  cost: CostInfo;
}

export interface ProviderError {
  type: "error";
  error: Error;
}

export type ProviderStreamEvent =
  | ProviderTextDelta
  | ProviderThinkingDelta
  | ProviderToolUseStart
  | ProviderToolInputDelta
  | ProviderToolUseEnd
  | ProviderMessageStart
  | ProviderMessageDelta
  | ProviderMessageComplete
  | ProviderError;

// ---------------------------------------------------------------------------
// Message params
// ---------------------------------------------------------------------------

export interface MessageCreateParams {
  model: string;
  messages: Message[];
  systemPrompt?: string;
  tools?: ToolSchema[];
  maxTokens: number;
  temperature?: number;
  stopSequences?: string[];
  /** Cancels the actual provider HTTP stream when the caller stops the turn. */
  abortSignal?: AbortSignal;
  /** Whether to request extended thinking. */
  thinking?: {
    enabled: boolean;
    budgetTokens?: number;
  };
}

// ---------------------------------------------------------------------------
// Model info
// ---------------------------------------------------------------------------

export interface ModelInfo {
  id: string;
  name: string;
  contextWindow: number;
  maxOutputTokens: number;
  supportsTools: boolean;
  supportsThinking: boolean;
  inputPricePerMToken?: number;
  outputPricePerMToken?: number;
}

// ---------------------------------------------------------------------------
// Provider interface
// ---------------------------------------------------------------------------

export interface Provider {
  /** Unique provider identifier, e.g. "anthropic", "openai". */
  readonly name: string;

  /** Default model ID for this provider. */
  readonly defaultModel: string;

  /**
   * Create a streaming message.
   * Returns an async generator of provider-agnostic stream events.
   */
  createMessage(
    params: MessageCreateParams,
  ): AsyncGenerator<ProviderStreamEvent, void, undefined>;

  /** List available models. */
  listModels(): Promise<ModelInfo[]>;

  /** Validate that the provider is configured (API key present, etc.). */
  validateConfig(): Promise<{ valid: boolean; message?: string }>;
}
