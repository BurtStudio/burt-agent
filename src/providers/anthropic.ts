/**
 * Anthropic provider — Messages API with streaming.
 *
 * Uses @anthropic-ai/sdk for proper API integration.
 */

import Anthropic from "@anthropic-ai/sdk";
import { anthropicUsage, isTokenCount } from "../core/usage.js";
import type {
  Provider,
  MessageCreateParams,
  ProviderStreamEvent,
  ModelInfo,
} from "./provider.js";
import type { Message, ContentBlock, TextBlock, ToolUseBlock, ToolResultBlock } from "../core/types.js";
import { resolveEnv } from "../utils/resolveEnv.js";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const DEFAULT_MODEL = "claude-sonnet-4-20250514";

const MODELS: ModelInfo[] = [
  {
    id: "claude-sonnet-4-20250514",
    name: "Claude Sonnet 4",
    contextWindow: 200_000,
    maxOutputTokens: 16_384,
    supportsTools: true,
    supportsThinking: true,
    inputPricePerMToken: 3,
    outputPricePerMToken: 15,
  },
  {
    id: "claude-opus-4-20250514",
    name: "Claude Opus 4",
    contextWindow: 200_000,
    maxOutputTokens: 32_000,
    supportsTools: true,
    supportsThinking: true,
    inputPricePerMToken: 15,
    outputPricePerMToken: 75,
  },
  {
    id: "claude-3-5-haiku-20241022",
    name: "Claude 3.5 Haiku",
    contextWindow: 200_000,
    maxOutputTokens: 8_192,
    supportsTools: true,
    supportsThinking: false,
    inputPricePerMToken: 0.8,
    outputPricePerMToken: 4,
  },
];

// ---------------------------------------------------------------------------
// Message format translation
// ---------------------------------------------------------------------------

/**
 * Convert burt's internal message format to Anthropic's API format.
 */
function toAnthropicMessages(
  messages: Message[],
): Array<{ role: string; content: unknown }> {
  return messages.map((msg) => {
    if (typeof msg.content === "string") {
      return { role: msg.role, content: msg.content };
    }
    return {
      role: msg.role,
      content: (msg.content as ContentBlock[]).map(blockToAnthropicBlock),
    };
  });
}

function blockToAnthropicBlock(
  block: ContentBlock,
): Record<string, unknown> {
  switch (block.type) {
    case "text":
      return { type: "text", text: (block as TextBlock).text };
    case "tool_use":
      return {
        type: "tool_use",
        id: (block as ToolUseBlock).id,
        name: (block as ToolUseBlock).name,
        input: (block as ToolUseBlock).input,
      };
    case "tool_result":
      return {
        type: "tool_result",
        tool_use_id: (block as ToolResultBlock).tool_use_id,
        content: (block as ToolResultBlock).content,
        is_error: (block as ToolResultBlock).is_error,
      };
    case "thinking":
      return { type: "thinking", thinking: block.thinking };
    default:
      return { type: "text", text: "" };
  }
}

// ---------------------------------------------------------------------------
// Provider implementation
// ---------------------------------------------------------------------------

export interface AnthropicProviderOptions {
  apiKey?: string;
  baseUrl?: string;
}

export function createAnthropicProvider(
  options: AnthropicProviderOptions = {},
): Provider {
  const apiKey =
    options.apiKey ??
    resolveEnv("LLM_API_KEY") ??
    process.env.ANTHROPIC_API_KEY;
  const baseUrl =
    options.baseUrl ??
    resolveEnv("LLM_BASE_URL") ??
    process.env.ANTHROPIC_BASE_URL ??
    "https://api.anthropic.com";

  const client = apiKey
    ? new Anthropic({
        apiKey,
        baseURL: baseUrl,
      })
    : null;

  return {
    name: "anthropic",
    defaultModel: DEFAULT_MODEL,

    async *createMessage(
      params: MessageCreateParams,
    ): AsyncGenerator<ProviderStreamEvent, void, undefined> {
      if (!client) {
        yield {
          type: "error",
          error: new Error(
            "ANTHROPIC_API_KEY not set. Set it via environment variable or config.",
          ),
        };
        return;
      }

      try {
        const stream = client.beta.messages.stream({
          model: params.model,
          max_tokens: params.maxTokens,
          messages: toAnthropicMessages(params.messages) as any,
          ...(params.systemPrompt ? { system: [{ type: "text", text: params.systemPrompt, cache_control: { type: "ephemeral" } }] as any } : {}),
          ...(params.tools && params.tools.length > 0 ? { tools: params.tools.map((t, i) => i === params.tools!.length - 1 ? { ...t, cache_control: { type: "ephemeral" } } : t) as any } : {}),
          ...(params.temperature !== undefined ? { temperature: params.temperature } : {}),
          ...(params.thinking?.enabled ? {
            thinking: {
              type: "enabled" as const,
              budget_tokens: params.thinking.budgetTokens ?? 10000,
            },
          } : {}),
        }, { signal: params.abortSignal });

        // Handle stream events
        const handleEvent = createAnthropicEventHandler();
        for await (const event of stream) {
          yield* handleEvent(event);
        }

        // Wait for final message to get usage
        const message = await stream.finalMessage();
        if (message.usage && isTokenCount(message.usage.input_tokens) && isTokenCount(message.usage.output_tokens)) {
          yield {
            type: "message_complete",
            cost: anthropicUsage(message.usage as any),
          };
        }
      } catch (error) {
        yield {
          type: "error",
          error: error instanceof Error ? error : new Error(String(error)),
        };
      }
    },

    async listModels(): Promise<ModelInfo[]> {
      return MODELS;
    },

    async validateConfig() {
      if (!apiKey) {
        return {
          valid: false,
          message:
            "ANTHROPIC_API_KEY is not set. Set it via environment variable or ~/.config/burt/config.json",
        };
      }
      return { valid: true };
    },
  };
}

// ---------------------------------------------------------------------------
// SDK event handler
// ---------------------------------------------------------------------------

/**
 * Handle Anthropic SDK stream events.
 * The SDK provides typed events instead of raw SSE parsing.
 * Returns a per-invocation handler to avoid cross-request state leaks.
 */
function createAnthropicEventHandler() {
  let currentBlockId: string | null = null;
  return function* handleAnthropicSdkEvent(
    event: Anthropic.Beta.Messages.BetaRawMessageStreamEvent,
  ): Generator<ProviderStreamEvent> {
    switch (event.type) {
      case "message_start":
        yield {
          type: "message_start",
          messageId: event.message.id,
        };
        break;

      case "content_block_start":
        if (event.content_block.type === "tool_use") {
          currentBlockId = event.content_block.id;
          yield {
            type: "tool_use_start",
            id: event.content_block.id,
            name: event.content_block.name,
          };
        } else {
          currentBlockId = null;
        }
        break;

      case "content_block_delta":
        if (event.delta.type === "text_delta") {
          yield { type: "text_delta", text: event.delta.text };
        } else if (event.delta.type === "thinking_delta") {
          yield {
            type: "thinking_delta",
            thinking: event.delta.thinking,
          };
        } else if (event.delta.type === "input_json_delta") {
          yield {
            type: "tool_input_delta",
            id: currentBlockId ?? "",
            partialJson: event.delta.partial_json,
          };
        }
        break;

      case "content_block_stop":
        if (currentBlockId) {
          yield { type: "tool_use_end", id: currentBlockId };
          currentBlockId = null;
        }
        break;

      case "message_delta":
        yield {
          type: "message_delta",
          stopReason: event.delta.stop_reason ?? null,
        };
        break;

      case "message_stop":
        // Usage is handled in finalMessage
        break;
    }
  };
}
