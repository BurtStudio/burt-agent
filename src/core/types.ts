/**
 * Core types shared across the entire application.
 * No imports from other burt modules — this is the foundation.
 */

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

export type Role = "user" | "assistant" | "system";

export interface TextBlock {
  type: "text";
  text: string;
}

export interface ToolUseBlock {
  type: "tool_use";
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export interface ToolResultBlock {
  type: "tool_result";
  tool_use_id: string;
  content: string | ContentBlock[];
  is_error?: boolean;
}

export interface ThinkingBlock {
  type: "thinking";
  thinking: string;
}

export interface ImageBlock {
  type: "image";
  source: {
    type: "base64";
    media_type: string;
    data: string;
  };
}

export type ContentBlock =
  | TextBlock
  | ToolUseBlock
  | ToolResultBlock
  | ThinkingBlock
  | ImageBlock;

export interface ChatReference {
  sessionId: string;
  title: string;
  role: "user" | "assistant";
  text: string;
}

export interface ChatLink { sessionId: string; title: string; exchangeId: string }

export interface Message {
  role: Role;
  content: string | ContentBlock[];
  /** Milliseconds since the epoch when the web chat received or started this message. */
  createdAt?: number;
  /** Display-only provenance, persisted with the turn; provider adapters omit it. */
  model?: string;
  /** Quotes explicitly attached to a user message from other chats in its project. */
  chatReferences?: ChatReference[];
  /** The other conversation in a completed same-project question and answer. */
  chatLink?: ChatLink;
}

export interface AssistantMessage extends Message {
  role: "assistant";
  content: ContentBlock[];
}

export interface UserMessage extends Message {
  role: "user";
  content: string | ContentBlock[];
}

export interface SystemMessage {
  role: "system";
  content: string;
}

// ---------------------------------------------------------------------------
// Stream events (yielded by the agentic loop)
// ---------------------------------------------------------------------------

export interface StreamStartEvent {
  type: "stream_start";
}

export interface TextDeltaEvent {
  type: "text_delta";
  text: string;
}

export interface ThinkingDeltaEvent {
  type: "thinking_delta";
  thinking: string;
}

export interface ToolUseStartEvent {
  type: "tool_use_start";
  toolUseId: string;
  toolName: string;
}

export interface ToolInputDeltaEvent {
  type: "tool_input_delta";
  toolUseId: string;
  partialJson: string;
}

export interface ToolResultEvent {
  type: "tool_result";
  toolUseId: string;
  toolName: string;
  result: string | ContentBlock[];
  isError: boolean;
}

export interface MessageCompleteEvent {
  type: "message_complete";
  message: AssistantMessage;
  /** Token usage for this message, when the provider reports it. */
  usage?: CostInfo;
}

export interface TurnCompleteEvent {
  type: "turn_complete";
  messages: Message[];
}

export interface ErrorEvent {
  type: "error";
  error: Error;
  recoverable: boolean;
}

export type QueryEvent =
  | StreamStartEvent
  | TextDeltaEvent
  | ThinkingDeltaEvent
  | ToolUseStartEvent
  | ToolInputDeltaEvent
  | ToolResultEvent
  | MessageCompleteEvent
  | { type: "usage_report"; usage?: CostInfo }
  | TurnCompleteEvent
  | ErrorEvent;

// ---------------------------------------------------------------------------
// API schemas (sent to providers)
// ---------------------------------------------------------------------------

export interface ToolSchema {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Session / App State
// ---------------------------------------------------------------------------

export interface SessionState {
  sessionId: string;
  cwd: string;
  model: string;
  provider: string;
  messages: Message[];
  isLoading: boolean;
  streamingText: string | null;
  streamingToolUses: Map<string, PartialToolUse>;
  abortController: AbortController;
}

export interface PartialToolUse {
  id: string;
  name: string;
  partialInput: string;
}

// ---------------------------------------------------------------------------
// Misc
// ---------------------------------------------------------------------------

export interface CostInfo {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  /** Subset of cacheWriteTokens written with a one-hour TTL. */
  cacheWrite1hTokens?: number;
}
