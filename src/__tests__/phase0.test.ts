import { describe, it, expect } from "vitest";
import { z } from "zod";
import { buildTool } from "../core/tool.js";
import { queryLoop } from "../core/query.js";
import type { Provider, ProviderStreamEvent } from "../providers/provider.js";
import {
  createPermissionContext,
  evaluatePermission,
  addSessionOverride,
} from "../permissions/permission.js";
import { DEFAULT_RULES } from "../permissions/rules.js";
import { createDiff } from "../ui/components/diff.js";
import { runToolUse } from "../core/tool-executor.js";

// ---------------------------------------------------------------------------
// Mock provider that yields a fixed event sequence
// ---------------------------------------------------------------------------

function mockProvider(
  turns: ProviderStreamEvent[][],
): Provider {
  let turn = 0;
  return {
    name: "mock",
    defaultModel: "mock-model",
    async *createMessage() {
      const events = turns[Math.min(turn, turns.length - 1)] ?? [];
      turn++;
      for (const event of events) {
        yield event;
      }
    },
    async listModels() {
      return [];
    },
    async validateConfig() {
      return { valid: true };
    },
  };
}

// ---------------------------------------------------------------------------
// Parallel tool call streaming
// ---------------------------------------------------------------------------

describe("queryLoop parallel tool calls", () => {
  it("preserves input for each tool when multiple tool_use blocks stream", async () => {
    const readTool = buildTool({
      name: "file_read",
      description: "read",
      inputSchema: z.object({ file_path: z.string() }),
      prompt: () => "read a file",
      async call(input) {
        return { data: `content of ${input.file_path}` };
      },
      formatResult(output) {
        return String(output);
      },
      isConcurrencySafe: () => true,
      isReadOnly: () => true,
    });

    const provider = mockProvider([
      [
        { type: "message_start", messageId: "m1" },
        { type: "tool_use_start", id: "call_a", name: "file_read" },
        {
          type: "tool_input_delta",
          id: "call_a",
          partialJson: '{"file_path":"a.ts"}',
        },
        { type: "tool_use_end", id: "call_a" },
        { type: "tool_use_start", id: "call_b", name: "file_read" },
        {
          type: "tool_input_delta",
          id: "call_b",
          partialJson: '{"file_path":"b.ts"}',
        },
        { type: "tool_use_end", id: "call_b" },
        { type: "message_delta", stopReason: "tool_use" },
        {
          type: "message_complete",
          cost: { inputTokens: 10, outputTokens: 20 },
        },
      ],
      [
        { type: "message_start", messageId: "m2" },
        { type: "text_delta", text: "done" },
        { type: "message_delta", stopReason: "end_turn" },
        {
          type: "message_complete",
          cost: { inputTokens: 10, outputTokens: 5 },
        },
      ],
    ]);

    const messages: Array<{ role: "user" | "assistant"; content: unknown }> = [
      { role: "user", content: "read both files" },
    ];

    const toolResults: Array<{ toolUseId: string; result: string }> = [];

    for await (const event of queryLoop({
      provider,
      model: "mock-model",
      messages: messages as any,
      systemPrompt: "test",
      tools: [readTool],
      maxTokens: 100,
      executorOptions: {
        permissionContext: createPermissionContext("permissive"),
      },
    })) {
      if (event.type === "tool_result") {
        toolResults.push({
          toolUseId: event.toolUseId,
          result: String(event.result),
        });
      }
    }

    expect(toolResults).toHaveLength(2);
    expect(toolResults[0]).toEqual({
      toolUseId: "call_a",
      result: "content of a.ts",
    });
    expect(toolResults[1]).toEqual({
      toolUseId: "call_b",
      result: "content of b.ts",
    });
  });
});

// ---------------------------------------------------------------------------
// Permission system
// ---------------------------------------------------------------------------

describe("evaluatePermission", () => {
  it("allows read tools via DEFAULT_RULES", () => {
    const ctx = createPermissionContext("normal", DEFAULT_RULES);
    expect(evaluatePermission("file_read", {}, ctx).behavior).toBe("allow");
    expect(evaluatePermission("grep", {}, ctx).behavior).toBe("allow");
  });

  it("asks for bash in normal mode", () => {
    const ctx = createPermissionContext("normal", DEFAULT_RULES);
    expect(evaluatePermission("bash", {}, ctx).behavior).toBe("ask");
  });

  it("allows everything in permissive mode", () => {
    const ctx = createPermissionContext("permissive", DEFAULT_RULES);
    expect(evaluatePermission("bash", {}, ctx).behavior).toBe("allow");
  });

  it("respects session overrides", () => {
    const ctx = createPermissionContext("normal", DEFAULT_RULES);
    addSessionOverride(ctx, "bash", "allow");
    expect(evaluatePermission("bash", {}, ctx).behavior).toBe("allow");
  });
});

describe("runToolUse with permissionContext", () => {
  it("denies when rules say deny", async () => {
    const tool = buildTool({
      name: "bash",
      description: "run",
      inputSchema: z.object({ command: z.string() }),
      prompt: () => "run",
      async call() {
        return { data: "should not run" };
      },
      formatResult(o) {
        return String(o);
      },
    });

    const ctx = createPermissionContext("normal", [
      { tool: "bash", behavior: "deny", reason: "blocked" },
    ]);

    const result = await runToolUse(
      { type: "tool_use", id: "1", name: "bash", input: { command: "ls" } },
      [tool],
      {
        cwd: process.cwd(),
        abortSignal: new AbortController().signal,
        getTools: () => [tool],
        getMessages: () => [],
        sessionData: new Map(),
      },
      { permissionContext: ctx },
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain("blocked");
  });
});

// ---------------------------------------------------------------------------
// Schema descriptions
// ---------------------------------------------------------------------------

describe("buildTool toAPISchema", () => {
  it("preserves .describe() on fields", () => {
    const tool = buildTool({
      name: "file_read",
      description: "read",
      inputSchema: z.object({
        file_path: z.string().describe("Path to the file to read"),
      }),
      prompt: () => "Read a file",
      async call() {
        return { data: "" };
      },
      formatResult() {
        return "";
      },
    });

    const schema = tool.toAPISchema();
    const props = schema.input_schema.properties as Record<
      string,
      { description?: string }
    >;
    expect(props.file_path.description).toBe("Path to the file to read");
  });
});

// ---------------------------------------------------------------------------
// Diff
// ---------------------------------------------------------------------------

describe("createDiff", () => {
  it("produces add/remove lines", () => {
    const hunks = createDiff("hello\nworld\n", "hello\nthere\n");
    expect(hunks.length).toBeGreaterThan(0);
    const lines = hunks.flatMap((h) => h.lines);
    expect(lines.some((l) => l.type === "remove" && l.content === "world")).toBe(
      true,
    );
    expect(lines.some((l) => l.type === "add" && l.content === "there")).toBe(
      true,
    );
  });
});
