/**
 * Tool execution pipeline.
 *
 * Responsibilities:
 * 1. Parse & validate input against Zod schema
 * 2. Check permissions
 * 3. Execute tool.call()
 * 4. Format result for the API
 * 5. Handle concurrency (parallel for read-only, serial otherwise)
 */

import type {
  Tool,
  ToolUseContext,
  PermissionDecision,
  ValidationResult,
} from "./tool.js";
import { findToolByName } from "./tool.js";
import type { ContentBlock, ToolUseBlock } from "./types.js";
import type { PermissionContext } from "../permissions/permission.js";
import { explainPermission } from "../permissions/permission.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ToolExecutionResult {
  toolUseId: string;
  toolName: string;
  content: string | ContentBlock[];
  isError: boolean;
}

export type PermissionHandler = (
  toolName: string,
  input: Record<string, unknown>,
  decision: PermissionDecision,
  toolUseId: string,
) => Promise<boolean>;

export interface ExecutorOptions {
  /** Maximum parallel tool executions. Default: 8 */
  maxConcurrency?: number;
  /** Called when permission is "ask". Return true to allow, false to deny. */
  onPermissionAsk?: PermissionHandler;
  /** Permission context for rule-based evaluation. */
  permissionContext?: PermissionContext;
  /** Reports the actual start, after input validation, permission and cancellation checks. */
  onToolStart?: (toolUseId: string, toolName: string, input: Record<string, unknown>) => void;
  /** Observes each result when it becomes available, before other calls in the batch finish. */
  onToolFinish?: (result: ToolExecutionResult) => void;
}

// ---------------------------------------------------------------------------
// Single tool execution
// ---------------------------------------------------------------------------

export async function runToolUse(
  toolUseBlock: ToolUseBlock,
  tools: Tool[],
  context: ToolUseContext,
  options: ExecutorOptions = {},
): Promise<ToolExecutionResult> {
  const { id: toolUseId, name: toolName, input } = toolUseBlock;
  const cancelled = (): ToolExecutionResult => ({ toolUseId, toolName, content: "Tool execution cancelled", isError: true });
  if (context.abortSignal.aborted) return cancelled();

  const tool = findToolByName(tools, toolName);
  if (!tool) {
    return {
      toolUseId,
      toolName,
      content: `Unknown tool: ${toolName}`,
      isError: true,
    };
  }

  // 1. Zod validation
  const parseResult = tool.inputSchema.safeParse(input);
  if (!parseResult.success) {
    const errors = parseResult.error.issues
      .map((i) => `${i.path.join(".")}: ${i.message}`)
      .join("; ");
    return {
      toolUseId,
      toolName,
      content: `Input validation error: ${errors}`,
      isError: true,
    };
  }
  const validatedInput = parseResult.data;

  // 2. Custom validation
  const validation: ValidationResult = await tool.validateInput(validatedInput);
  if (!validation.valid) {
    return {
      toolUseId,
      toolName,
      content: validation.message,
      isError: true,
    };
  }

  // 3. Permission check - two layers: rule-based + tool-specific
  let permission: PermissionDecision;

  // Layer 1: Rule-based permission evaluation
  if (options.permissionContext) {
    const explained = explainPermission(toolName, validatedInput, options.permissionContext);
    const rule = explained.ruleIndex === null ? undefined : options.permissionContext.rules[explained.ruleIndex];
    permission = { ...explained.decision, explanation: Object.freeze({
      source: explained.source, action: explained.decision.behavior,
      ...(rule && explained.source === "rule" ? { tool: rule.tool, ...(rule.inputPattern ? { pattern: rule.inputPattern } : {}) } : {}),
      ...(explained.decision.message ? { reason: explained.decision.message } : {}),
    }) };
  } else {
    // No permission context provided, default to allow
    permission = { behavior: "allow", explanation: { source: "default", action: "allow" } };
  }

  // Layer 2: Tool-specific permission check (if rule-based didn't deny)
  if (permission.behavior !== "deny") {
    const toolPermission = await tool.checkPermissions(validatedInput, context);
    // Tool can escalate to deny, but not downgrade to allow if rules said deny
    if (toolPermission.behavior === "deny") {
      permission = { ...toolPermission, explanation: Object.freeze({ source: "tool", action: toolPermission.behavior, ...(toolPermission.message ? { reason: toolPermission.message } : {}) }) };
    } else if (toolPermission.behavior === "ask" && permission.behavior === "allow") {
      // Tool wants to ask, rules said allow - respect tool's caution
      permission = { ...toolPermission, explanation: Object.freeze({ source: "tool", action: toolPermission.behavior, ...(toolPermission.message ? { reason: toolPermission.message } : {}) }) };
    }
  }

  if (permission.behavior === "deny") {
    return {
      toolUseId,
      toolName,
      content: permission.message ?? `Permission denied for ${toolName}`,
      isError: true,
    };
  }

  if (permission.behavior === "ask") {
    // Validation/tool permission checks can yield while a stop is arriving.
    // Never create a new unanswered request after cancellation was delivered.
    if (context.abortSignal.aborted) return cancelled();
    const allowed = options.onPermissionAsk
      ? await options.onPermissionAsk(toolName, validatedInput, permission, toolUseId)
      : false;
    if (!allowed) {
      if (context.abortSignal.aborted) return cancelled();
      return {
        toolUseId,
        toolName,
        content: `User denied permission for ${toolName}`,
        isError: true,
      };
    }
  }

  const finalInput =
    (permission.updatedInput as typeof validatedInput) ?? validatedInput;

  // Permission requests can outlive a user cancellation or an agent-local stop.
  if (context.abortSignal.aborted) return cancelled();

  // 4. Execute
  try { options.onToolStart?.(toolUseId, toolName, finalInput); } catch { /* Display observers do not affect execution. */ }
  try {
    const result = await tool.call(finalInput, context);
    if (context.abortSignal.aborted) return cancelled();
    let content = tool.formatResult(result.data, toolUseId);

    // Persist large string results so they don't blow up the context window
    if (typeof content === "string") {
      const sessionId =
        (context.sessionData.get("sessionId") as string | undefined) ??
        "default";
      const { maybePersistContent } = await import("./tool-result-storage.js");
      const persisted = await maybePersistContent(sessionId, content);
      content = persisted.content;
    }

    return { toolUseId, toolName, content, isError: result.isError === true };
  } catch (error) {
    const message =
      error instanceof Error ? error.message : String(error);
    return {
      toolUseId,
      toolName,
      content: `Tool execution error: ${message}`,
      isError: true,
    };
  }
}

// ---------------------------------------------------------------------------
// Batch tool execution with concurrency
// ---------------------------------------------------------------------------

/**
 * Execute multiple tool calls, respecting concurrency safety.
 *
 * Strategy:
 *  - Group consecutive concurrency-safe tools into parallel batches
 *  - Non-concurrent tools run serially between parallel batches
 */
export async function runTools(
  toolUseBlocks: ToolUseBlock[],
  tools: Tool[],
  context: ToolUseContext,
  options: ExecutorOptions = {},
): Promise<ToolExecutionResult[]> {
  const maxConcurrency = options.maxConcurrency ?? 8;
  const results: ToolExecutionResult[] = [];
  const batches = partitionIntoBatches(toolUseBlocks, tools);
  async function execute(block: ToolUseBlock) {
    const result = await runToolUse(block, tools, context, options);
    try { options.onToolFinish?.(result); } catch { /* Display observers do not affect execution. */ }
    return result;
  }

  for (const batch of batches) {
    if (batch.parallel) {
      const chunks = chunkArray(batch.items, maxConcurrency);
      for (const chunk of chunks) {
        const batchResults = await Promise.all(chunk.map(execute));
        results.push(...batchResults);
      }
    } else {
      for (const block of batch.items) {
        const result = await execute(block);
        results.push(result);
      }
    }
  }

  return results;
}

// ---------------------------------------------------------------------------
// Batch partitioning
// ---------------------------------------------------------------------------

interface Batch {
  parallel: boolean;
  items: ToolUseBlock[];
}

function partitionIntoBatches(
  blocks: ToolUseBlock[],
  tools: Tool[],
): Batch[] {
  const batches: Batch[] = [];
  let currentBatch: Batch | null = null;

  for (const block of blocks) {
    const tool = findToolByName(tools, block.name);
    const isSafe = tool?.isConcurrencySafe() ?? false;

    if (!currentBatch || currentBatch.parallel !== isSafe) {
      currentBatch = { parallel: isSafe, items: [] };
      batches.push(currentBatch);
    }
    currentBatch.items.push(block);
  }

  return batches;
}

function chunkArray<T>(arr: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < arr.length; i += size) {
    chunks.push(arr.slice(i, i + size));
  }
  return chunks;
}
