/**
 * Tool type system and buildTool factory.
 *
 * Every built-in tool is created via buildTool({ ... }) which fills safe
 * defaults (fail-closed for concurrency and writes).
 */

import { z } from "zod";
import type {
  ContentBlock,
  Message,
  ToolSchema,
} from "./types.js";

// ---------------------------------------------------------------------------
// Permission types
// ---------------------------------------------------------------------------

export type PermissionBehavior = "allow" | "deny" | "ask";

export interface PermissionExplanation {
  readonly source: "rule" | "tool" | "default" | "mode" | "session" | "run";
  readonly tool?: string;
  readonly pattern?: string;
  readonly action: PermissionBehavior;
  readonly reason?: string;
}

export interface PermissionDecision {
  behavior: PermissionBehavior;
  message?: string;
  updatedInput?: Record<string, unknown>;
  /** Captured at evaluation time, before asynchronous tool-specific checks. */
  explanation?: PermissionExplanation;
}

// ---------------------------------------------------------------------------
// Tool result
// ---------------------------------------------------------------------------

export interface ToolResult<T = unknown> {
  data: T;
  /** A failed operation can still return structured output for the model. */
  isError?: boolean;
  /** Extra messages to inject into the conversation. */
  newMessages?: Message[];
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

export type ValidationResult =
  | { valid: true }
  | { valid: false; message: string };

// ---------------------------------------------------------------------------
// Tool use context — passed to every tool.call()
// ---------------------------------------------------------------------------

export interface ToolUseContext {
  cwd: string;
  abortSignal: AbortSignal;
  /** Resolve the current list of registered tools. */
  getTools: () => Tool[];
  /** Read-only access to conversation messages. */
  getMessages: () => Message[];
  /** Session-scoped key-value data. */
  sessionData: Map<string, unknown>;
}

// ---------------------------------------------------------------------------
// Tool definition (partial — input to buildTool)
// ---------------------------------------------------------------------------

export interface ToolDef<
  Input extends Record<string, unknown> = Record<string, unknown>,
  Output = unknown,
> {
  name: string;
  description: string;

  /** Zod schema for input validation. */
  inputSchema: z.ZodType<Input>;

  /** Dynamic prompt sent to the LLM as the tool description. */
  prompt(): string;

  /** Execute the tool. */
  call(input: Input, context: ToolUseContext): Promise<ToolResult<Output>>;

  /** Convert output to the content block(s) sent back to the LLM. */
  formatResult(output: Output, toolUseId: string): string | ContentBlock[];

  // --- Optional overrides (buildTool fills defaults) ---

  /** Can this tool run in parallel with other concurrency-safe tools? Default: false */
  isConcurrencySafe?(): boolean;

  /** Does this tool only read (no side effects)? Default: false */
  isReadOnly?(): boolean;

  /** Check permissions before execution. Default: allow */
  checkPermissions?(
    input: Input,
    context: ToolUseContext,
  ): Promise<PermissionDecision>;

  /** Additional input validation beyond Zod parse. */
  validateInput?(input: Input): Promise<ValidationResult>;

  /** User-facing name for UI display (defaults to `name`). */
  userFacingName?(): string;

  /** Short activity description for spinner, e.g. "Reading file.ts" */
  getActivityDescription?(input: Input): string;
}

// ---------------------------------------------------------------------------
// Full tool type (after buildTool)
// ---------------------------------------------------------------------------

export interface Tool<
  Input extends Record<string, unknown> = Record<string, unknown>,
  Output = unknown,
> extends Required<ToolDef<Input, Output>> {
  /** Convert to the API schema object sent in the tools array. */
  toAPISchema(): ToolSchema;
}

// ---------------------------------------------------------------------------
// buildTool — create a Tool with safe defaults
// ---------------------------------------------------------------------------

const DEFAULTS = {
  isConcurrencySafe: () => false,
  isReadOnly: () => false,
  checkPermissions: async (
    input: Record<string, unknown>,
  ): Promise<PermissionDecision> => ({
    behavior: "allow",
    updatedInput: input,
  }),
  validateInput: async (): Promise<ValidationResult> => ({ valid: true }),
  userFacingName: undefined as unknown as () => string,
  getActivityDescription: () => "",
};

/**
 * Build a complete Tool from a partial definition, filling safe defaults.
 *
 * Defaults are fail-closed:
 *  - isConcurrencySafe → false
 *  - isReadOnly → false
 *  - checkPermissions → allow (defer to the general permission layer)
 */
export function buildTool<
  Input extends Record<string, unknown>,
  Output,
>(def: ToolDef<Input, Output>): Tool<Input, Output> {
  const tool: Tool<Input, Output> = {
    ...DEFAULTS,
    userFacingName: () => def.name,
    ...def,
    toAPISchema() {
      return {
        name: def.name,
        description: def.prompt(),
        input_schema: zodToJsonSchema(def.inputSchema),
      };
    },
  };
  return tool;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Convert a Zod schema to JSON Schema for the LLM API.
 * zod 4 原生 z.toJSONSchema 取代了 zod-to-json-schema 库; .describe() 元数据同样保留。
 */
function zodToJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const result = z.toJSONSchema(schema, {
    target: "draft-7",
    reused: "inline",
  });
  // Strip the $schema key if present — APIs don't need it
  const { $schema: _, ...rest } = result as Record<string, unknown>;
  return rest;
}

// ---------------------------------------------------------------------------
// Utility: find tool by name
// ---------------------------------------------------------------------------

export function findToolByName(
  tools: Tool[],
  name: string,
): Tool | undefined {
  return tools.find((t) => t.name === name);
}
