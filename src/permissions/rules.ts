/**
 * Built-in permission rules.
 */

import type { PermissionRule } from "./permission.js";

/**
 * Default rules: read tools are allowed, write/exec tools require asking.
 */
export const DEFAULT_RULES: PermissionRule[] = [
  { tool: "file_read", behavior: "allow", reason: "Read-only" },
  { tool: "grep", behavior: "allow", reason: "Read-only search" },
  { tool: "glob", behavior: "allow", reason: "Read-only file listing" },
  { tool: "web_fetch", behavior: "allow", reason: "Read-only web fetch" },
  { tool: "file_write", behavior: "ask", reason: "Creates or overwrites files" },
  { tool: "file_edit", behavior: "ask", reason: "Modifies existing files" },
  { tool: "bash", behavior: "ask", reason: "Executes shell commands" },
];
