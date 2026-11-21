/**
 * FileEdit tool — make targeted edits to existing files via string replacement.
 */

import { z } from "zod";
import { readFile, writeFile } from "node:fs/promises";
import { resolve, isAbsolute } from "node:path";
import { buildTool } from "../../core/tool.js";
import type { ToolResult, ToolUseContext } from "../../core/tool.js";
import { registerTool } from "../../core/tool-registry.js";

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

const inputSchema = z.object({
  file_path: z.string().describe("Path to the file to edit"),
  old_string: z
    .string()
    .describe(
      "The exact string to find in the file. Must match uniquely (unless replace_all is true).",
    ),
  new_string: z
    .string()
    .describe("The replacement string"),
  replace_all: z
    .boolean()
    .optional()
    .describe("If true, replace all occurrences. Default: false (replace first only)"),
});

type Input = z.infer<typeof inputSchema>;

interface FileEditOutput {
  path: string;
  replacements: number;
}

// ---------------------------------------------------------------------------
// Implementation
// ---------------------------------------------------------------------------

export const FileEditTool = buildTool<Input, FileEditOutput>({
  name: "file_edit",
  description: "Make targeted edits to an existing file",
  inputSchema,

  prompt() {
    return `Make targeted edits to a file by replacing exact string matches.

Provide the exact text to find (old_string) and its replacement (new_string). The old_string must match the file content exactly including whitespace and indentation.

By default, old_string must be unique in the file — if it appears multiple times, the edit will fail unless replace_all is set to true.

Always read the file first to understand its content before editing.`;
  },

  isConcurrencySafe() {
    return false;
  },

  isReadOnly() {
    return false;
  },

  getActivityDescription(input) {
    return `Editing ${input.file_path}`;
  },

  async validateInput(input) {
    if (input.old_string === input.new_string) {
      return {
        valid: false,
        message: "old_string and new_string are identical — nothing to change",
      };
    }
    return { valid: true };
  },

  async call(input: Input, context: ToolUseContext): Promise<ToolResult<FileEditOutput>> {
    const absPath = isAbsolute(input.file_path)
      ? input.file_path
      : resolve(context.cwd, input.file_path);

    const content = await readFile(absPath, "utf-8");

    const occurrences = countOccurrences(content, input.old_string);

    if (occurrences === 0) {
      throw new Error(
        `old_string not found in ${input.file_path}. Make sure it matches the file content exactly.`,
      );
    }

    if (occurrences > 1 && !input.replace_all) {
      throw new Error(
        `old_string found ${occurrences} times in ${input.file_path}. ` +
          `Set replace_all to true, or provide more context to make it unique.`,
      );
    }

    let newContent: string;
    let replacements: number;

    if (input.replace_all) {
      newContent = content.split(input.old_string).join(input.new_string);
      replacements = occurrences;
    } else {
      newContent = content.replace(input.old_string, input.new_string);
      replacements = 1;
    }

    await writeFile(absPath, newContent, "utf-8");

    return {
      data: { path: absPath, replacements },
    };
  },

  formatResult(output: FileEditOutput, _toolUseId: string): string {
    return `Made ${output.replacements} replacement(s) in ${output.path}`;
  },
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let pos = 0;
  while (true) {
    pos = haystack.indexOf(needle, pos);
    if (pos === -1) break;
    count++;
    pos += needle.length;
  }
  return count;
}

// ---------------------------------------------------------------------------
// Register
// ---------------------------------------------------------------------------

registerTool(FileEditTool);
