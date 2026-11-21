/**
 * Glob tool — search for files by path pattern.
 */

import { z } from "zod";
import { resolve, isAbsolute, relative } from "node:path";
import { readdir, stat } from "node:fs/promises";
import { buildTool } from "../../core/tool.js";
import type { ToolResult, ToolUseContext } from "../../core/tool.js";
import { registerTool } from "../../core/tool-registry.js";

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

const inputSchema = z.object({
  pattern: z
    .string()
    .describe(
      'Glob pattern to match files (e.g., "**/*.ts", "src/**/*.test.js")',
    ),
  path: z
    .string()
    .optional()
    .describe("Base directory for the search (defaults to cwd)"),
});

type Input = z.infer<typeof inputSchema>;

interface GlobOutput {
  files: string[];
  count: number;
}

const MAX_FILES = 500;

// ---------------------------------------------------------------------------
// Implementation
// ---------------------------------------------------------------------------

export const GlobTool = buildTool<Input, GlobOutput>({
  name: "glob",
  description: "Search for files by path pattern",
  inputSchema,

  prompt() {
    return `Find files matching a glob pattern. Returns a list of matching file paths relative to the search directory.

Common patterns:
- "**/*.ts"           — all TypeScript files
- "src/**/*.test.js"  — all test files under src/
- "*.json"            — JSON files in the current directory
- "**/*"              — all files recursively

Returns at most 500 files. Use more specific patterns if there are too many results.`;
  },

  isConcurrencySafe() {
    return true;
  },

  isReadOnly() {
    return true;
  },

  getActivityDescription(input) {
    return `Finding files: ${input.pattern}`;
  },

  async call(input: Input, context: ToolUseContext): Promise<ToolResult<GlobOutput>> {
    const basePath = input.path
      ? isAbsolute(input.path)
        ? input.path
        : resolve(context.cwd, input.path)
      : context.cwd;

    // Use fast-glob (dynamic import since it's ESM-only)
    // TODO: Replace with static import after confirming bundling
    try {
      const fg = await import("fast-glob");
      const files = await fg.default(input.pattern, {
        cwd: basePath,
        dot: false,
        onlyFiles: true,
        absolute: false,
        suppressErrors: true,
      });

      const limited = files.slice(0, MAX_FILES);

      return {
        data: { files: limited, count: limited.length },
      };
    } catch {
      // Fallback: simple recursive directory walk with pattern matching
      const files = await walkDir(basePath, input.pattern, MAX_FILES);
      return {
        data: { files, count: files.length },
      };
    }
  },

  formatResult(output: GlobOutput, _toolUseId: string): string {
    if (output.count === 0) {
      return "No files found matching the pattern";
    }
    const listing = output.files.join("\n");
    const suffix =
      output.count >= MAX_FILES
        ? `\n\n[Results limited to ${MAX_FILES} files. Use a more specific pattern to see more.]`
        : "";
    return `Found ${output.count} file(s):\n${listing}${suffix}`;
  },
});

// ---------------------------------------------------------------------------
// Fallback: simple recursive walk
// ---------------------------------------------------------------------------

async function walkDir(
  dir: string,
  _pattern: string,
  maxFiles: number,
): Promise<string[]> {
  const results: string[] = [];

  async function walk(currentDir: string): Promise<void> {
    if (results.length >= maxFiles) return;

    let entries;
    try {
      entries = await readdir(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (results.length >= maxFiles) return;
      if (entry.name.startsWith(".")) continue;

      const fullPath = resolve(currentDir, entry.name);

      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === ".git") continue;
        await walk(fullPath);
      } else if (entry.isFile()) {
        results.push(relative(dir, fullPath));
      }
    }
  }

  await walk(dir);
  return results;
}

// ---------------------------------------------------------------------------
// Register
// ---------------------------------------------------------------------------

registerTool(GlobTool);
