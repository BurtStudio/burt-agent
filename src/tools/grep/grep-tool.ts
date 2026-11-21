/**
 * Grep tool — search file contents with regex (via ripgrep or fallback).
 */

import { z } from "zod";
import { spawn } from "node:child_process";
import { resolve, isAbsolute } from "node:path";
import { buildTool } from "../../core/tool.js";
import type { ToolResult, ToolUseContext } from "../../core/tool.js";
import { registerTool } from "../../core/tool-registry.js";

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

const inputSchema = z.object({
  pattern: z.string().describe("Regex pattern to search for"),
  path: z
    .string()
    .optional()
    .describe("File or directory to search in (defaults to cwd)"),
  include: z
    .string()
    .optional()
    .describe("Glob pattern to filter files (e.g., '*.ts', '*.py')"),
  case_sensitive: z
    .boolean()
    .optional()
    .describe("Case-sensitive search. Default: true"),
  max_results: z
    .number()
    .int()
    .min(1)
    .max(1000)
    .optional()
    .describe("Maximum number of results. Default: 100"),
});

type Input = z.infer<typeof inputSchema>;

interface GrepOutput {
  matches: string;
  matchCount: number;
  fileCount: number;
}

// ---------------------------------------------------------------------------
// Implementation
// ---------------------------------------------------------------------------

export const GrepTool = buildTool<Input, GrepOutput>({
  name: "grep",
  description: "Search file contents with regex",
  inputSchema,

  prompt() {
    return `Search file contents using regular expressions. Uses ripgrep (rg) when available, with fallback to grep.

Results are returned in the format: FILE_PATH:LINE_NUMBER:LINE_CONTENT

Use the include parameter to filter by file type (e.g., "*.ts" for TypeScript files).
Use the path parameter to scope the search to a specific file or directory.`;
  },

  isConcurrencySafe() {
    return true;
  },

  isReadOnly() {
    return true;
  },

  getActivityDescription(input) {
    return `Searching for "${input.pattern}"`;
  },

  async call(input: Input, context: ToolUseContext): Promise<ToolResult<GrepOutput>> {
    const searchPath = input.path
      ? isAbsolute(input.path)
        ? input.path
        : resolve(context.cwd, input.path)
      : context.cwd;

    const maxResults = input.max_results ?? 100;
    const caseSensitive = input.case_sensitive ?? true;

    const result = await runRipgrep(
      input.pattern,
      searchPath,
      {
        include: input.include,
        caseSensitive,
        maxResults,
      },
      context.abortSignal,
    );

    return { data: result };
  },

  formatResult(output: GrepOutput, _toolUseId: string): string {
    if (output.matchCount === 0) {
      return "No matches found";
    }
    return `Found ${output.matchCount} match(es) in ${output.fileCount} file(s):\n\n${output.matches}`;
  },
});

// ---------------------------------------------------------------------------
// Ripgrep execution
// ---------------------------------------------------------------------------

interface RipgrepOptions {
  include?: string;
  caseSensitive: boolean;
  maxResults: number;
}

async function runRipgrep(
  pattern: string,
  searchPath: string,
  options: RipgrepOptions,
  abortSignal: AbortSignal,
): Promise<GrepOutput> {
  const args = [
    "--no-heading",
    "--line-number",
    "--color=never",
    `--max-count=${options.maxResults}`,
  ];

  if (!options.caseSensitive) {
    args.push("--ignore-case");
  }

  if (options.include) {
    args.push("--glob", options.include);
  }

  args.push("--", pattern, searchPath);

  return new Promise((resolvePromise) => {
    const proc = spawn("rg", args, {
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";

    proc.stdout.on("data", (data: Buffer) => {
      stdout += data.toString();
    });

    proc.stderr.on("data", (data: Buffer) => {
      stderr += data.toString();
    });

    const onAbort = () => proc.kill("SIGTERM");
    abortSignal.addEventListener("abort", onAbort, { once: true });

    proc.on("close", (code) => {
      abortSignal.removeEventListener("abort", onAbort);

      if (code === 1 || !stdout.trim()) {
        resolvePromise({ matches: "", matchCount: 0, fileCount: 0 });
        return;
      }

      const lines = stdout.trim().split("\n").filter(Boolean);
      const files = new Set(
        lines.map((l) => l.split(":")[0]).filter(Boolean),
      );

      resolvePromise({
        matches: stdout.trim(),
        matchCount: lines.length,
        fileCount: files.size,
      });
    });

    proc.on("error", () => {
      // rg not found — fall back to grep
      resolvePromise(
        runGrepFallback(pattern, searchPath, options, abortSignal),
      );
    });
  });
}

async function runGrepFallback(
  pattern: string,
  searchPath: string,
  options: RipgrepOptions,
  abortSignal: AbortSignal,
): Promise<GrepOutput> {
  const args = ["-rn", "--color=never"];

  if (!options.caseSensitive) {
    args.push("-i");
  }

  if (options.include) {
    args.push(`--include=${options.include}`);
  }

  args.push("-m", String(options.maxResults));
  args.push("-E", pattern, searchPath);

  return new Promise((resolvePromise) => {
    const proc = spawn("grep", args, {
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";

    proc.stdout.on("data", (data: Buffer) => {
      stdout += data.toString();
    });

    const onAbort = () => proc.kill("SIGTERM");
    abortSignal.addEventListener("abort", onAbort, { once: true });

    proc.on("close", () => {
      abortSignal.removeEventListener("abort", onAbort);

      const lines = stdout.trim().split("\n").filter(Boolean);
      const files = new Set(lines.map((l) => l.split(":")[0]).filter(Boolean));

      resolvePromise({
        matches: stdout.trim(),
        matchCount: lines.length,
        fileCount: files.size,
      });
    });

    proc.on("error", () => {
      resolvePromise({ matches: "", matchCount: 0, fileCount: 0 });
    });
  });
}

// ---------------------------------------------------------------------------
// Register
// ---------------------------------------------------------------------------

registerTool(GrepTool);
