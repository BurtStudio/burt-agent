/**
 * Agentic query loop — the heart of burt.
 *
 * This async generator drives multi-turn conversations:
 *
 *   for await (const event of queryLoop(params)) {
 *     // handle stream_start, text_delta, tool_result, turn_complete, etc.
 *   }
 *
 * The loop continues until:
 *  - The model stops without making tool calls
 *  - Max turns reached
 *  - An unrecoverable error occurs
 *  - The abort signal fires
 */

import type { Tool, ToolUseContext } from "./tool.js";
import type {
  Message,
  AssistantMessage,
  ContentBlock,
  TextBlock,
  ToolUseBlock,
  ToolResultBlock,
  QueryEvent,
  CostInfo,
} from "./types.js";
import type {
  Provider,
  ProviderStreamEvent,
  MessageCreateParams,
} from "../providers/provider.js";
import { runTools } from "./tool-executor.js";
import type { ExecutorOptions } from "./tool-executor.js";
import { toolsToAPISchemas } from "./tool-registry.js";
import { withChatReferences } from "./chat-references.js";

// ---------------------------------------------------------------------------
// Query params
// ---------------------------------------------------------------------------

export interface CompletionState { turn: number; maxTurns: number; exhausted: boolean }
export interface CompletionDecision {
  /** Ordinary user feedback appended to this same conversation and turn budget. */
  continueWith?: string;
  /** Terminal completion failure, for example a blocked mandatory check. */
  error?: string;
}
export class MaximumTurnsError extends Error {
  constructor(maxTurns: number) { super(`Maximum turns (${maxTurns}) reached`); this.name = "MaximumTurnsError"; }
}

export interface QueryParams {
  /** The LLM provider to use. */
  provider: Provider;
  /** Model ID. */
  model: string;
  /** Conversation messages (mutated in-place as the loop progresses). */
  messages: Message[];
  /** Turn-specific reference text, sent with the user message and kept out of saved history. */
  userContext?: { message: Message; text: string };
  /** System prompt. */
  systemPrompt: string;
  /** Available tools. */
  tools: Tool[];
  /** Maximum output tokens per API call. */
  maxTokens: number;
  /** Temperature. */
  temperature?: number;
  /** Working directory for tools. Default: process.cwd() */
  cwd?: string;
  /** Maximum agentic turns before stopping. Default: 20 */
  maxTurns?: number;
  /** Abort signal. */
  abortSignal?: AbortSignal;
  /** Tool executor options (concurrency, permission handler). */
  executorOptions?: ExecutorOptions;
  /** Runs before normal completion and after the last allowed tool batch. */
  beforeComplete?: (context: ToolUseContext, state: CompletionState) => Promise<CompletionDecision | void>;
  /** Extended thinking configuration. */
  thinking?: {
    enabled: boolean;
    budgetTokens?: number;
  };
}

// ---------------------------------------------------------------------------
// Query loop
// ---------------------------------------------------------------------------

/** Runtime facts take precedence over model identity guesses in earlier replies. */
export function modelSystemPrompt(prompt: string, model: string): string {
  return prompt + `\n\n## Runtime model identity\nYou are Burt. The configured model ID for this request is ${JSON.stringify(model)}. When asked which model is in use, state this configured ID; do not claim to be another model or vendor based on examples or earlier replies. The service may route model aliases, so do not claim to have verified its private internals. Answer identity questions directly; they do not require reading files or running tools.`;
}

/**
 * Run the agentic query loop.
 *
 * Yields QueryEvent objects that the UI consumes for rendering.
 */
export async function* queryLoop(
  params: QueryParams,
): AsyncGenerator<QueryEvent, void, undefined> {
  const {
    provider,
    model,
    messages,
    systemPrompt,
    tools,
    maxTokens,
    temperature,
    maxTurns = 20,
    abortSignal,
    executorOptions = {},
    thinking,
    beforeComplete,
  } = params;

  const toolSchemas = toolsToAPISchemas(tools);

  const toolUseContext: ToolUseContext = {
    cwd: params.cwd ?? process.cwd(),
    abortSignal: abortSignal ?? new AbortController().signal,
    getTools: () => tools,
    getMessages: () => messages,
    sessionData: new Map([["sessionId", crypto.randomUUID()]]),
  };

  let turn = 0;

  while (turn < maxTurns) {
    turn++;

    // Check abort
    if (abortSignal?.aborted) {
      return;
    }

    yield { type: "stream_start" };

    // Build API request
    const apiParams: MessageCreateParams = {
      model,
      messages: messages.map(message => {
        const original = withChatReferences(message);
        const context = params.userContext;
        if (!context || context.message !== message) return original;
        return { ...original, content: typeof original.content === "string"
          ? original.content + context.text : [...original.content, { type: "text", text: context.text }] };
      }),
      systemPrompt: modelSystemPrompt(systemPrompt, model),
      tools: toolSchemas.length > 0 ? toolSchemas : undefined,
      maxTokens,
      temperature,
      thinking,
      abortSignal,
    };

    // Stream from the provider
    const contentBlocks: ContentBlock[] = [];
    // Track input JSON for each tool call by id (supports parallel tool calls)
    const toolInputBuffers = new Map<string, string>();
    let hasToolUse = false;
    let usage: CostInfo | undefined;
    let providerStarted = false;
    function* reportInterruptedUsage(): Generator<QueryEvent> {
      if (providerStarted || usage) yield { type: "usage_report", usage };
    }
    function* keepInterruptedText(): Generator<QueryEvent> {
      const partial = contentBlocks.filter((block): block is Extract<ContentBlock, { type: "text" }> => block.type === "text" && Boolean(block.text));
      if (!partial.length) return;
      // A partial tool call is never persisted or executed. Visible text can be resumed safely.
      const message: AssistantMessage = { role: "assistant", content: partial, model };
      messages.push(message);
      yield { type: "message_complete", message };
    }

    try {
      for await (const event of provider.createMessage(apiParams)) {
        if (event.type === "message_start") providerStarted = true;
        if (event.type === "message_complete") usage = event.cost;
        if (abortSignal?.aborted) { yield* reportInterruptedUsage(); yield* keepInterruptedText(); return; }
        // Adapters report HTTP/stream failures as events. They are terminal for
        // this request; never fabricate an empty successful assistant turn.
        if (event.type === "error") {
          yield* reportInterruptedUsage();
          yield { type: "error", error: event.error, recoverable: false };
          return;
        }

        yield* translateProviderEvent(event, contentBlocks, {
          toolInputBuffers,
          setHasToolUse: (val) => { hasToolUse = val; },
        });
      }
    } catch (error) {
      yield* reportInterruptedUsage();
      if (abortSignal?.aborted) { yield* keepInterruptedText(); return; }
      yield {
        type: "error",
        error: error instanceof Error ? error : new Error(String(error)),
        recoverable: false,
      };
      return;
    }

    if (abortSignal?.aborted) { yield* reportInterruptedUsage(); yield* keepInterruptedText(); return; }

    // Build the assistant message
    const assistantMessage: AssistantMessage = {
      role: "assistant",
      content: contentBlocks,
      model,
    };
    messages.push(assistantMessage);

    yield { type: "message_complete", message: assistantMessage, usage };
    yield { type: "usage_report", usage };

    // The consumer may abort on message usage (budget/cancellation) before tools.
    if (abortSignal?.aborted) {
      const cancelled = contentBlocks.filter((block): block is ToolUseBlock => block.type === "tool_use");
      if (cancelled.length) {
        messages.push({ role: "user", content: cancelled.map(block => ({
          type: "tool_result" as const, tool_use_id: block.id, content: "Tool execution cancelled", is_error: true,
        })) });
        for (const block of cancelled) yield { type: "tool_result", toolUseId: block.id, toolName: block.name, result: "Tool execution cancelled", isError: true };
      }
      return;
    }

    // A mandatory completion check may continue this same conversation. It does
    // not reset the turn cap, executor permissions, context or token accounting.
    if (!hasToolUse) {
      let decision: CompletionDecision | void;
      try { decision = await beforeComplete?.(toolUseContext, { turn, maxTurns, exhausted: turn >= maxTurns }); }
      catch (error) { decision = { error: error instanceof Error ? error.message : String(error) }; }
      if (abortSignal?.aborted) return;
      if (decision?.error) {
        yield { type: "error", error: new Error(decision.error), recoverable: false };
        return;
      }
      if (decision?.continueWith) {
        if (turn >= maxTurns) {
          yield { type: "error", error: new MaximumTurnsError(maxTurns), recoverable: false };
          return;
        }
        messages.push({ role: "user", content: decision.continueWith });
        continue;
      }
      yield { type: "turn_complete", messages: [...messages] };
      return;
    }

    // Extract tool_use blocks
    const toolUseBlocks = contentBlocks.filter(
      (b): b is ToolUseBlock => b.type === "tool_use",
    );

    // Execute tools
    const results = await runTools(
      toolUseBlocks,
      tools,
      toolUseContext,
      executorOptions,
    );

    // Build tool result message
    const toolResultBlocks: ToolResultBlock[] = results.map((r) => ({
      type: "tool_result" as const,
      tool_use_id: r.toolUseId,
      content: r.content,
      is_error: r.isError,
    }));

    // Yield tool results for UI
    for (const r of results) {
      yield {
        type: "tool_result",
        toolUseId: r.toolUseId,
        toolName: r.toolName,
        result: r.content,
        isError: r.isError,
      };
    }

    // Add tool results as a user message
    const userToolResultMessage: Message = {
      role: "user",
      content: toolResultBlocks,
    };
    messages.push(userToolResultMessage);

    // Continue loop → next API call with tool results
  }

  // The final permitted turn may itself write files. Verify those changes even
  // though no additional model repair turn can be granted.
  if (abortSignal?.aborted) return;
  let decision: CompletionDecision | void;
  try { decision = await beforeComplete?.(toolUseContext, { turn, maxTurns, exhausted: true }); }
  catch (error) { decision = { error: error instanceof Error ? error.message : String(error) }; }
  if (abortSignal?.aborted) return;
  if (decision?.error) {
    yield { type: "error", error: new Error(decision.error), recoverable: false };
    return;
  }
  yield {
    type: "error",
    error: new MaximumTurnsError(maxTurns),
    recoverable: true,
  };
  yield { type: "turn_complete", messages: [...messages] };
}

// ---------------------------------------------------------------------------
// Event translation helpers
// ---------------------------------------------------------------------------

interface StreamState {
  /** Per-tool-call input JSON buffers, keyed by tool_use id. */
  toolInputBuffers: Map<string, string>;
  setHasToolUse(val: boolean): void;
}

function* translateProviderEvent(
  event: ProviderStreamEvent,
  contentBlocks: ContentBlock[],
  state: StreamState,
): Generator<QueryEvent> {
  switch (event.type) {
    case "text_delta":
      // Accumulate text into the last text block (or create one)
      appendTextBlock(contentBlocks, event.text);
      yield { type: "text_delta", text: event.text };
      break;

    case "thinking_delta":
      yield { type: "thinking_delta", thinking: event.thinking };
      break;

    case "tool_use_start": {
      // Initialize an empty buffer for this tool call's input
      state.toolInputBuffers.set(event.id, "");
      state.setHasToolUse(true);
      yield {
        type: "tool_use_start",
        toolUseId: event.id,
        toolName: event.name,
      };
      contentBlocks.push({
        type: "tool_use",
        id: event.id,
        name: event.name,
        input: {},
      });
      break;
    }

    case "tool_input_delta": {
      // Append partial JSON to the correct tool call's buffer.
      // If event.id is empty (legacy provider), fall back to the most recent tool_use.
      let targetId = event.id;
      if (!targetId) {
        // Find the most recently added tool_use block
        for (let i = contentBlocks.length - 1; i >= 0; i--) {
          const b = contentBlocks[i];
          if (b.type === "tool_use") {
            targetId = b.id;
            break;
          }
        }
      }
      if (targetId && state.toolInputBuffers.has(targetId)) {
        state.toolInputBuffers.set(
          targetId,
          state.toolInputBuffers.get(targetId)! + event.partialJson,
        );
        yield {
          type: "tool_input_delta",
          toolUseId: targetId,
          partialJson: event.partialJson,
        };
      }
      break;
    }

    case "tool_use_end": {
      // Finalize: parse the accumulated JSON for this tool call
      const json = state.toolInputBuffers.get(event.id) ?? "";
      const toolBlock = contentBlocks.find(
        (b): b is ToolUseBlock => b.type === "tool_use" && b.id === event.id,
      );
      if (toolBlock && json) {
        try {
          toolBlock.input = JSON.parse(json);
        } catch {
          toolBlock.input = {};
        }
      }
      state.toolInputBuffers.delete(event.id);
      break;
    }

    case "message_delta":
      break;

    case "message_complete":
      // Safety net: finalize any tool inputs that never got a tool_use_end
      for (const [id, json] of state.toolInputBuffers) {
        const toolBlock = contentBlocks.find(
          (b): b is ToolUseBlock => b.type === "tool_use" && b.id === id,
        );
        if (toolBlock && json) {
          try {
            toolBlock.input = JSON.parse(json);
          } catch {
            toolBlock.input = {};
          }
        }
      }
      state.toolInputBuffers.clear();
      break;

    case "error":
      yield { type: "error", error: event.error, recoverable: true };
      break;

    case "message_start":
      break;
  }
}

function appendTextBlock(blocks: ContentBlock[], text: string): void {
  const last = blocks[blocks.length - 1];
  if (last?.type === "text") {
    (last as TextBlock).text += text;
  } else {
    blocks.push({ type: "text", text });
  }
}
