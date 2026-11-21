/**
 * FileWrite tool — create or overwrite files.
 */

import { z } from "zod";
import { writeFile, mkdir } from "node:fs/promises";
import { resolve, dirname, isAbsolute } from "node:path";
import { buildTool } from "../../core/tool.js";
import type { ToolResult, ToolUseContext } from "../../core/tool.js";
import { registerTool } from "../../core/tool-registry.js";

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

const inputSchema = z.object({
  file_path: z.string().describe("Path to the file to create or overwrite"),
  content: z.string().describe("The full content to write to the file"),
});

type Input = z.infer<typeof inputSchema>;

interface FileWriteOutput {
  path: string;
  bytesWritten: number;
}

// ---------------------------------------------------------------------------
// Implementation
// ---------------------------------------------------------------------------

export const FileWriteTool = buildTool<Input, FileWriteOutput>({
  name: "file_write",
  description: "Create or overwrite a file",
  inputSchema,

  prompt() {
    return `Create a new file or overwrite an existing file with the specified content.

This will create any necessary parent directories automatically.

IMPORTANT: This overwrites the entire file. For partial edits, use the file_edit tool instead.`;
  },

  isConcurrencySafe() {
    return false;
  },

  isReadOnly() {
    return false;
  },

  getActivityDescription(input) {
    return `Writing ${input.file_path}`;
  },

  async call(input: Input, context: ToolUseContext): Promise<ToolResult<FileWriteOutput>> {
    const absPath = isAbsolute(input.file_path)
      ? input.file_path
      : resolve(context.cwd, input.file_path);

    await mkdir(dirname(absPath), { recursive: true });
    await writeFile(absPath, input.content, "utf-8");

    return {
      data: {
        path: absPath,
        bytesWritten: Buffer.byteLength(input.content, "utf-8"),
      },
    };
  },

  formatResult(output: FileWriteOutput, _toolUseId: string): string {
    return `Wrote ${output.bytesWritten} bytes to ${output.path}`;
  },
});

// ---------------------------------------------------------------------------
// Register
// ---------------------------------------------------------------------------

registerTool(FileWriteTool);
