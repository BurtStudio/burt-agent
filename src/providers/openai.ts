/**
 * OpenAI provider — Chat Completions API with streaming.
 *
 * Uses openai package for proper API integration.
 */

import OpenAI from "openai";
import { isTokenCount, openAIUsage } from "../core/usage.js";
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

const DEFAULT_MODEL = "gpt-4o";

const MODELS: ModelInfo[] = [
  {
    id: "gpt-4o",
    name: "GPT-4o",
    contextWindow: 128_000,
    maxOutputTokens: 16_384,
    supportsTools: true,
    supportsThinking: false,
    inputPricePerMToken: 2.5,
    outputPricePerMToken: 10,
  },
  {
    id: "gpt-4o-mini",
    name: "GPT-4o Mini",
    contextWindow: 128_000,
    maxOutputTokens: 16_384,
    supportsTools: true,
    supportsThinking: false,
    inputPricePerMToken: 0.15,
    outputPricePerMToken: 0.6,
  },
  {
    id: "o3",
    name: "O3",
    contextWindow: 200_000,
    maxOutputTokens: 100_000,
    supportsTools: true,
    supportsThinking: true,
    inputPricePerMToken: 2,
    outputPricePerMToken: 8,
  },
];

// ---------------------------------------------------------------------------
// Message format translation
// ---------------------------------------------------------------------------

/**
 * Convert burt messages to OpenAI Chat Completions format.
 */
function toOpenAIMessages(
  messages: Message[],
  systemPrompt?: string,
): Array<Record<string, unknown>> {
  const result: Array<Record<string, unknown>> = [];

  if (systemPrompt) {
    result.push({ role: "system", content: systemPrompt });
  }

  for (const msg of messages) {
    if (typeof msg.content === "string") {
      result.push({ role: msg.role, content: msg.content });
      continue;
    }

    // Handle structured content blocks
    const blocks = msg.content as ContentBlock[];

    if (msg.role === "assistant") {
      const textParts = blocks
        .filter((b): b is TextBlock => b.type === "text")
        .map((b) => b.text)
        .join("");

      const toolCalls = blocks
        .filter((b): b is ToolUseBlock => b.type === "tool_use")
        .map((b) => ({
          id: b.id,
          type: "function" as const,
          function: {
            name: b.name,
            arguments: JSON.stringify(b.input),
          },
        }));

      const entry: Record<string, unknown> = { role: "assistant" };
      if (textParts) entry.content = textParts;
      if (toolCalls.length > 0) entry.tool_calls = toolCalls;
      result.push(entry);
    } else if (msg.role === "user") {
      const toolResults = blocks.filter(
        (b): b is ToolResultBlock => b.type === "tool_result",
      );

      if (toolResults.length > 0) {
        for (const tr of toolResults) {
          result.push({
            role: "tool",
            tool_call_id: tr.tool_use_id,
            content:
              typeof tr.content === "string"
                ? tr.content
                : JSON.stringify(tr.content),
          });
        }
      } else {
        const textParts = blocks
          .filter((b): b is TextBlock => b.type === "text")
          .map((b) => b.text)
          .join("");
        result.push({ role: "user", content: textParts || "" });
      }
    }
  }

  return result;
}

/**
 * Convert burt ToolSchema to OpenAI function tool format.
 */
function toOpenAITools(
  tools?: Array<{ name: string; description: string; input_schema: Record<string, unknown> }>,
): Array<Record<string, unknown>> | undefined {
  if (!tools || tools.length === 0) return undefined;
  return tools.map((t) => ({
    type: "function",
    function: {
      name: t.name,
      description: t.description,
      parameters: t.input_schema,
    },
  }));
}

// ---------------------------------------------------------------------------
// Provider implementation
// ---------------------------------------------------------------------------

export interface OpenAIProviderOptions {
  apiKey?: string;
  baseUrl?: string;
  /** Organization ID. */
  organization?: string;
}

export function createOpenAIProvider(
  options: OpenAIProviderOptions = {},
): Provider {
  const apiKey =
    options.apiKey ??
    resolveEnv("LLM_API_KEY") ??
    process.env.OPENAI_API_KEY;
  const baseUrl =
    options.baseUrl ??
    resolveEnv("LLM_BASE_URL") ??
    process.env.OPENAI_BASE_URL ??
    "https://api.openai.com/v1";
  const organization = options.organization ?? process.env.OPENAI_ORG_ID;

  const client = apiKey
    ? new OpenAI({
        apiKey,
        baseURL: baseUrl,
        organization,
      })
    : null;

  return {
    name: "openai",
    defaultModel: DEFAULT_MODEL,

    async *createMessage(
      params: MessageCreateParams,
    ): AsyncGenerator<ProviderStreamEvent, void, undefined> {
      if (!client) {
        yield {
          type: "error",
          error: new Error(
            "LLM_API_KEY / OPENAI_API_KEY not set. Set it via environment variable or config.",
          ),
        };
        return;
      }

      try {
        const stream = await client.chat.completions.create({
          model: params.model,
          max_tokens: params.maxTokens,
          messages: toOpenAIMessages(params.messages, params.systemPrompt) as any,
          stream: true,
          stream_options: { include_usage: true } as any,
          tools: toOpenAITools(params.tools) as any,
          temperature: params.temperature,
        } as any, { signal: params.abortSignal }) as any as AsyncIterable<OpenAI.Chat.Completions.ChatCompletionChunk>;

        yield { type: "message_start", messageId: "" };

        const handleChunk = createOpenAIChunkHandler();
        let usage;
        for await (const chunk of stream) {
          if (chunk.usage && isTokenCount(chunk.usage.prompt_tokens) && isTokenCount(chunk.usage.completion_tokens)) usage = chunk.usage;
          yield* handleChunk(chunk);
        }
        if (usage) yield { type: "message_complete", cost: openAIUsage(usage) };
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
            "LLM_API_KEY / OPENAI_API_KEY is not set. Set it via environment variable or ~/.config/burt/config.json",
        };
      }
      return { valid: true };
    },
  };
}

// ---------------------------------------------------------------------------
// SDK chunk handler
// ---------------------------------------------------------------------------

/**
 * Handle OpenAI SDK stream chunks.
 * Tracks tool call indices so argument deltas are correlated to the correct id.
 * Returns a per-invocation handler to avoid cross-request state leaks.
 */
function createOpenAIChunkHandler() {
  const toolCallIds = new Map<number, string>();
  return function* handleOpenAIChunk(
    chunk: OpenAI.Chat.Completions.ChatCompletionChunk,
  ): Generator<ProviderStreamEvent> {
    const choice = chunk.choices?.[0];
    if (!choice) return;
    const delta = choice.delta ?? {};

    const finishReason = choice.finish_reason ?? null;

    if (typeof delta.content === "string" && delta.content) {
      yield { type: "text_delta", text: delta.content };
    }

    const toolCalls = delta.tool_calls;
    if (toolCalls) {
      for (const tc of toolCalls) {
        const index = tc.index ?? 0;
        const fn = tc.function;

        if (tc.id && fn?.name) {
          toolCallIds.set(index, tc.id);
          yield {
            type: "tool_use_start",
            id: tc.id,
            name: fn.name,
          };
        }

        if (fn?.arguments) {
          const id = tc.id ?? toolCallIds.get(index) ?? "";
          yield {
            type: "tool_input_delta",
            id,
            partialJson: fn.arguments,
          };
        }
      }
    }

    if (finishReason) {
      for (const id of toolCallIds.values()) {
        yield { type: "tool_use_end", id };
      }
      toolCallIds.clear();
      yield { type: "message_delta", stopReason: finishReason };
    }
  };
}
