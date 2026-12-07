import { expect, it, vi } from "vitest";
import { z } from "zod";
import { buildTool, type PermissionDecision, type PermissionBehavior, type ToolUseContext } from "../core/tool.js";
import { runToolUse } from "../core/tool-executor.js";
import { validateSettings } from "../config/settings.js";
import { createPermissionContext, evaluatePermission } from "../permissions/permission.js";

const toolContext = (): ToolUseContext => ({
  cwd: "/fixture", abortSignal: new AbortController().signal,
  getTools: () => [], getMessages: () => [], sessionData: new Map(),
});

it("keeps the original rule trace when a run grant arrives during an asynchronous tool check", async () => {
  const permissionContext = createPermissionContext("normal", [
    { tool: "trace_tool", inputPattern: "*", behavior: "ask", reason: "Original rule" },
  ]);
  const grants = new Map<string, PermissionBehavior>();
  permissionContext.runOverrides = grants;
  let entered!: () => void, resume!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const release = new Promise<void>(resolve => { resume = resolve; });
  const call = vi.fn(async () => ({ data: "must not execute" }));
  const tool = buildTool({
    name: "trace_tool", description: "fixture", inputSchema: z.object({}), prompt: () => "fixture",
    async checkPermissions() { entered(); await release; return { behavior: "allow" }; },
    call, formatResult: String,
  });
  const onPermissionAsk = vi.fn(async (_toolName: string, _input: Record<string, unknown>, _decision: PermissionDecision) => false);
  const execution = runToolUse({ type: "tool_use", id: "original-rule", name: "trace_tool", input: {} },
    [tool], toolContext(), { permissionContext, onPermissionAsk });
  await started;
  grants.set("trace_tool", "allow");
  resume();
  const result = await execution;
  expect(onPermissionAsk).toHaveBeenCalledOnce();
  expect(onPermissionAsk.mock.calls[0][2].explanation).toEqual({
    source: "rule", tool: "trace_tool", pattern: "*", action: "ask", reason: "Original rule",
  });
  expect(result.isError).toBe(true);
  expect(call).not.toHaveBeenCalled();
});

it("overwrites a tool-supplied fake explanation with the actual tool escalation", async () => {
  const permissionContext = createPermissionContext("normal", [{ tool: "trace_tool", behavior: "allow" }]);
  const call = vi.fn(async () => ({ data: "must not execute" }));
  const tool = buildTool({
    name: "trace_tool", description: "fixture", inputSchema: z.object({}), prompt: () => "fixture",
    async checkPermissions() {
      return {
        behavior: "ask", message: "Tool confirmation",
        explanation: { source: "rule", tool: "fake", action: "allow" },
      };
    },
    call, formatResult: String,
  });
  const onPermissionAsk = vi.fn(async (_toolName: string, _input: Record<string, unknown>, _decision: PermissionDecision) => false);
  const result = await runToolUse({ type: "tool_use", id: "tool-escalation", name: "trace_tool", input: {} },
    [tool], toolContext(), { permissionContext, onPermissionAsk });
  expect(onPermissionAsk).toHaveBeenCalledOnce();
  expect(onPermissionAsk.mock.calls[0][2].explanation).toEqual({ source: "tool", action: "ask", reason: "Tool confirmation" });
  expect(result.isError).toBe(true);
  expect(call).not.toHaveBeenCalled();
});

it("auto-approves ordinary asks in one context while honoring effective deny rules", () => {
  const { permissionRules: rules } = validateSettings({ permissionRules: [
    { tool: "bash", inputPattern: "blocked", behavior: "deny" },
    { tool: "bash", behavior: "ask" },
  ] });
  const auto = createPermissionContext("auto", rules);
  const ask = createPermissionContext("normal", rules);
  auto.sessionOverrides.set("bash", "allow");
  expect(evaluatePermission("bash", { command: "blocked" }, auto).behavior).toBe("deny");
  auto.sessionOverrides.clear();
  expect(evaluatePermission("bash", { command: "ordinary" }, auto).behavior).toBe("allow");
  expect(evaluatePermission("unknown_tool", {}, auto).behavior).toBe("allow");
  expect(evaluatePermission("bash", { command: "ordinary" }, ask).behavior).toBe("ask");
});

it("keeps a tool's own confirmation and denial checks in Auto", async () => {
  const call = vi.fn(async () => ({ data: "unexpected execution" }));
  const tool = buildTool({
    name: "fixture", description: "fixture", inputSchema: z.object({ blocked: z.boolean() }), prompt: () => "",
    async checkPermissions(input) { return { behavior: input.blocked ? "deny" : "ask" }; },
    call, formatResult: String,
  });
  const onPermissionAsk = vi.fn(async () => false);
  const options = { permissionContext: createPermissionContext("auto"), onPermissionAsk };
  const asked = await runToolUse({ type: "tool_use", id: "ask", name: "fixture", input: { blocked: false } }, [tool], toolContext(), options);
  const denied = await runToolUse({ type: "tool_use", id: "deny", name: "fixture", input: { blocked: true } }, [tool], toolContext(), options);
  expect(onPermissionAsk).toHaveBeenCalledOnce();
  expect(asked.isError).toBe(true);
  expect(denied.isError).toBe(true);
  expect(call).not.toHaveBeenCalled();
});
