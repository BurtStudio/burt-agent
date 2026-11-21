/**
 * FileRead tool — read file contents.
 */

import { z } from "zod";
import { readFile, stat } from "node:fs/promises";
import { resolve, isAbsolute } from "node:path";
import { buildTool } from "../../core/tool.js";
import type { ToolResult, ToolUseContext } from "../../core/tool.js";
import { registerTool } from "../../core/tool-registry.js";

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

const inputSchema = z.object({
  file_path: z.string().describe("Absolute or relative path to the file to read"),
  offset: z
    .number()
    .int()
    .optional()
    .describe("Line number to start reading from (1-indexed)"),
  limit: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe("Maximum number of lines to read"),
});

type Input = z.infer<typeof inputSchema>;

interface FileReadOutput {
  content: string;
  path: string;
  totalLines: number;
  shownLines: number;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10 MB

// ---------------------------------------------------------------------------
// Implementation
// ---------------------------------------------------------------------------

export const FileReadTool = buildTool<Input, FileReadOutput>({
  name: "file_read",
  description: "Read a file's contents",
  inputSchema,

  prompt() {
    return `Read the contents of a file at the specified path. Returns the file content with line numbers.

Use offset and limit to read specific portions of large files. Files larger than 10MB will return an error — use offset and limit for those.

The output includes line numbers in the format: LINE_NUMBER|LINE_CONTENT`;
  },

  isConcurrencySafe() {
    return true;
  },

  isReadOnly() {
    return true;
  },

  getActivityDescription(input) {
    return `Reading ${input.file_path}`;
  },

  async validateInput(input) {
    const absPath = isAbsolute(input.file_path)
      ? input.file_path
      : resolve(input.file_path);

    try {
      const info = await stat(absPath);
      if (info.isDirectory()) {
        return {
          valid: false,
          message: `${input.file_path} is a directory, not a file. Use glob to list directory contents.`,
        };
      }
      if (info.size > MAX_FILE_SIZE && !input.offset && !input.limit) {
        return {
          valid: false,
          message: `File is ${formatSize(info.size)} which exceeds the 10MB limit. Use offset and limit to read a portion.`,
        };
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return {
          valid: false,
          message: `File not found: ${input.file_path}`,
        };
      }
      throw err;
    }
    return { valid: true };
  },

  async call(input: Input, context: ToolUseContext): Promise<ToolResult<FileReadOutput>> {
    const absPath = isAbsolute(input.file_path)
      ? input.file_path
      : resolve(context.cwd, input.file_path);

    const raw = await readFile(absPath, "utf-8");
    const allLines = raw.split("\n");
    const totalLines = allLines.length;

    let startLine = (input.offset ?? 1) - 1;
    if (startLine < 0) startLine = 0;
    const endLine = input.limit
      ? Math.min(startLine + input.limit, totalLines)
      : totalLines;

    const selectedLines = allLines.slice(startLine, endLine);
    const numberedLines = selectedLines.map(
      (line, i) =>
        `${String(startLine + i + 1).padStart(6)}|${line}`,
    );

    return {
      data: {
        content: numberedLines.join("\n"),
        path: absPath,
        totalLines,
        shownLines: selectedLines.length,
      },
    };
  },

  formatResult(output: FileReadOutput, _toolUseId: string): string {
    const header =
      output.shownLines < output.totalLines
        ? `[Showing ${output.shownLines} of ${output.totalLines} lines]\n`
        : "";
    return header + output.content;
  },
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

// ---------------------------------------------------------------------------
// Register
// ---------------------------------------------------------------------------

registerTool(FileReadTool);
