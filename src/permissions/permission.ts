/**
 * Permission system types and evaluation.
 *
 * Three-outcome model: allow | deny | ask
 *
 * Rules are evaluated in priority order:
 * 1. CLI flags (--dangerously-skip-permissions)
 * 2. Session-level overrides (user already answered "always allow")
 * 3. Project-level rules (.burt/settings.json)
 * 4. User-level rules (~/.config/burt/settings.json)
 * 5. Built-in defaults
 */

import type { PermissionBehavior, PermissionDecision } from "../core/tool.js";

// ---------------------------------------------------------------------------
// Permission modes
// ---------------------------------------------------------------------------

/** How the permission system operates for the session. */
export type PermissionMode =
  | "normal"        // Default: ask for write/exec, allow reads
  | "auto"          // Auto-approve rule-level asks while honoring denials
  | "permissive"    // Allow everything (--dangerously-skip-permissions)
  | "strict";       // Ask for everything including reads

// ---------------------------------------------------------------------------
// Permission rules
// ---------------------------------------------------------------------------

export interface PermissionRule {
  /** Tool name or glob pattern (e.g. "bash", "file-*"). */
  tool: string;
  /** Behavior to apply. */
  behavior: PermissionBehavior;
  /** Optional: only match when input matches this pattern. */
  inputPattern?: string;
  /** Human-readable reason for this rule. */
  reason?: string;
}

export interface PermissionContext {
  mode: PermissionMode;
  /** Rules from config files and CLI, in priority order. */
  rules: PermissionRule[];
  /** Session-level overrides (tool → behavior). Updated when user says "always allow". */
  sessionOverrides: Map<string, PermissionBehavior>;
  /** Ephemeral grants limited to this run and agent; never persisted as session grants. */
  runOverrides?: ReadonlyMap<string, PermissionBehavior>;
  /** Additional allowed directories for file operations. */
  allowedDirs: string[];
}

// ---------------------------------------------------------------------------
// Rule evaluation
// ---------------------------------------------------------------------------

/**
 * Evaluate permissions for a tool invocation.
 *
 * In non-permissive mode, a first-matching deny rule wins; then session
 * overrides, then run overrides, then the first matching rule; otherwise ask.
 */
export function evaluatePermission(
  toolName: string,
  input: Record<string, unknown>,
  context: PermissionContext,
): PermissionDecision {
  return explainPermission(toolName, input, context).decision;
}

/** Same as evaluatePermission, plus which rule (index into context.rules) decided it. */
export function explainPermission(
  toolName: string,
  input: Record<string, unknown>,
  context: PermissionContext,
): { decision: PermissionDecision; ruleIndex: number | null; source: "mode" | "rule" | "session" | "run" | "default" } {
  if (context.mode === "permissive") {
    return { decision: { behavior: "allow" }, ruleIndex: null, source: "mode" };
  }
  const ruleIndex = context.rules.findIndex(
    (r) => matchToolPattern(r.tool, toolName) && matchInputPattern(r.inputPattern, toolName, input),
  );
  const rule = ruleIndex >= 0 ? context.rules[ruleIndex] : undefined;
  if (rule?.behavior === "deny") {
    return { decision: { behavior: "deny", message: rule.reason }, ruleIndex, source: "rule" };
  }
  const sessionOverride = context.sessionOverrides.get(toolName);
  if (sessionOverride) {
    return { decision: { behavior: sessionOverride }, ruleIndex: null, source: "session" };
  }
  const runOverride = context.runOverrides?.get(toolName);
  if (runOverride) {
    return { decision: { behavior: runOverride }, ruleIndex: null, source: "run" };
  }
  if (context.mode === "auto" && (!rule || rule.behavior === "ask")) {
    return { decision: { behavior: "allow" }, ruleIndex: null, source: "mode" };
  }
  if (rule) {
    return { decision: { behavior: rule.behavior, message: rule.reason }, ruleIndex, source: "rule" };
  }
  return { decision: { behavior: "ask" }, ruleIndex: null, source: "default" };
}

/** The part of a tool's input that rules match against (command, path, URL…). */
export function describeToolInput(toolName: string, input: Record<string, unknown>): string {
  const pick = (...keys: string[]) => {
    for (const k of keys) {
      const v = input[k];
      if (typeof v === "string" && v.trim()) return v.trim();
    }
    return undefined;
  };
  if (toolName === "bash") return pick("command") ?? "";
  if (toolName === "web_fetch") return pick("url") ?? "";
  return pick("file_path", "path", "pattern", "url", "command") ?? JSON.stringify(input);
}

/**
 * Glob match with `*` (any characters, including `/`). A pattern may list
 * alternatives separated by commas. No pattern matches everything.
 */
export function matchInputPattern(
  pattern: string | undefined,
  toolName: string,
  input: Record<string, unknown>,
): boolean {
  if (!pattern || !pattern.trim() || pattern.trim() === "*") return true;
  const subject = describeToolInput(toolName, input);
  return pattern
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean)
    .some((p) => {
      const re = new RegExp(
        "^" + p.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*+/g, ".*") + "$",
        "s",
      );
      return re.test(subject);
    });
}

/**
 * Add a session-level override (e.g., when user says "always allow bash").
 */
export function addSessionOverride(
  context: PermissionContext,
  toolName: string,
  behavior: PermissionBehavior,
): void {
  context.sessionOverrides.set(toolName, behavior);
}

// ---------------------------------------------------------------------------
// Pattern matching
// ---------------------------------------------------------------------------

function matchToolPattern(pattern: string, toolName: string): boolean {
  if (pattern === "*") return true;
  if (pattern === toolName) return true;
  if (pattern.endsWith("*")) {
    return toolName.startsWith(pattern.slice(0, -1));
  }
  return false;
}

// ---------------------------------------------------------------------------
// Create a default permission context
// ---------------------------------------------------------------------------

export function createPermissionContext(
  mode: PermissionMode = "normal",
  rules: PermissionRule[] = [],
): PermissionContext {
  return {
    mode,
    rules,
    sessionOverrides: new Map(),
    allowedDirs: [],
  };
}
