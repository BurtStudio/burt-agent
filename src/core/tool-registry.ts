/**
 * Tool registration, filtering, and assembly.
 *
 * - getAllTools()        → full catalog of built-in tools
 * - getTools(context)   → filtered by permissions & mode
 * - assembleToolPool()  → merge built-ins with external (MCP) tools
 */

import type { Tool, ToolUseContext } from "./tool.js";
import type { ToolSchema } from "./types.js";

// ---------------------------------------------------------------------------
// Built-in tool catalog
// ---------------------------------------------------------------------------

/** Mutable list filled at startup by tool modules calling registerTool(). */
const builtinTools: Tool[] = [];

/**
 * Register a built-in tool. Called once per tool module at import time.
 */
export function registerTool(tool: Tool): void {
  if (builtinTools.some((t) => t.name === tool.name)) {
    throw new Error(`Duplicate tool name: ${tool.name}`);
  }
  builtinTools.push(tool);
}

/**
 * All registered built-in tools (unfiltered).
 */
export function getAllTools(): Tool[] {
  return [...builtinTools];
}

// ---------------------------------------------------------------------------
// Filtered tool list
// ---------------------------------------------------------------------------

export interface ToolFilterOptions {
  /** Tool names to exclude. */
  denyList?: string[];
  /** Tool names to include exclusively (if set, only these are returned). */
  allowList?: string[];
  /** Whether to include write tools. Default true. */
  includeWriteTools?: boolean;
}

/**
 * Return the effective tool list after applying filters.
 */
export function getTools(options: ToolFilterOptions = {}): Tool[] {
  let tools = getAllTools();

  if (options.allowList) {
    const allowed = new Set(options.allowList);
    tools = tools.filter((t) => allowed.has(t.name));
  }

  if (options.denyList) {
    const denied = new Set(options.denyList);
    tools = tools.filter((t) => !denied.has(t.name));
  }

  if (options.includeWriteTools === false) {
    tools = tools.filter((t) => t.isReadOnly());
  }

  return tools;
}

// ---------------------------------------------------------------------------
// Tool pool assembly (built-ins + external)
// ---------------------------------------------------------------------------

/**
 * Merge built-in tools with external tools (e.g. MCP).
 * Built-ins win on name collisions.
 */
export function assembleToolPool(
  builtins: Tool[],
  external: Tool[] = [],
): Tool[] {
  const names = new Set(builtins.map((t) => t.name));
  const merged = [...builtins];
  for (const ext of external) {
    if (!names.has(ext.name)) {
      merged.push(ext);
      names.add(ext.name);
    }
  }
  return merged;
}

// ---------------------------------------------------------------------------
// Serialize to API schemas
// ---------------------------------------------------------------------------

/**
 * Convert a list of tools to the schema array sent in API requests.
 */
export function toolsToAPISchemas(tools: Tool[]): ToolSchema[] {
  return tools.map((t) => t.toAPISchema());
}
