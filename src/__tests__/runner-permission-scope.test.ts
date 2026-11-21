import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { buildTool } from "../core/tool.js";
import { PermissionBroker, type PermissionScope } from "../web/permission-broker.js";
import { PlatformStore, type Agent } from "../web/platform/store.js";
import { runAgent, type RunEnv } from "../web/platform/runner.js";
import type { Provider, ProviderStreamEvent } from "../providers/provider.js";

const action = vi.fn();
const fixtureTool = buildTool({ name: "fixture", description: "No-op fixture", inputSchema: z.object({}), prompt: () => "No-op fixture",
  isReadOnly: () => true, async call() { action(); return { data: "fixture complete" }; }, formatResult: String });
vi.mock("../core/tool-registry.js", async importOriginal => ({ ...await importOriginal<typeof import("../core/tool-registry.js")>(), getAllTools: () => [fixtureTool] }));
let directory: string, store: PlatformStore, broker: PermissionBroker, env: RunEnv, agent: Agent;
let replyScope: PermissionScope, asks: number;
const model = (): Provider => {
  let turn = 0;
  return { name: "fixture", defaultModel: "fixture", async *createMessage() {
    const events: ProviderStreamEvent[] = turn++ === 0
      ? [{ type: "tool_use_start", id: "fixture-call", name: "fixture" }, { type: "tool_input_delta", id: "fixture-call", partialJson: "{}" }, { type: "tool_use_end", id: "fixture-call" }, { type: "message_complete", cost: { inputTokens: 2, outputTokens: 1 } }]
      : [{ type: "text_delta", text: "complete" }, { type: "message_complete", cost: { inputTokens: 2, outputTokens: 1 } }];
    for (const event of events) yield event;
  }, async listModels() { return []; }, async validateConfig() { return { valid: true }; } };
};
beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), "burt-runner-scope-")); store = await PlatformStore.open(directory);
  broker = new PermissionBroker(); replyScope = "run"; asks = 0; action.mockClear();
  agent = { ...store.getAgent("burt")!, tools: ["fixture"], permission: "confirm", previewCheck: false, maxTurns: 3 };
  env = { store, broker, resolveModel: () => ({ provider: model(), model: "fixture", label: "fixture" }), skills: () => [], baseSystemPrompt: () => "fixture", maxTokens: 50,
    configRules: [{ tool: "fixture", behavior: "ask", reason: "Fixture approval" }], emit() {} };
  broker.subscribe(change => {
    if (change.type !== "requested") return;
    asks++;
    expect(broker.get(change.id)?.rule).toMatchObject({ source: "rule", tool: "fixture", action: "ask", reason: "Fixture approval" });
    expect(broker.get(change.id)?.impact).toEqual({ kind: "unknown", filesKnown: false, files: [] });
    broker.resolve(change.id, { decision: "allow", scope: replyScope });
  });
});
afterEach(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
const invoke = (runId: string, selected = agent) => runAgent(selected, "run fixture", env, { runId, cwd: directory, signal: new AbortController().signal, title: "fixture" });

it("reuses run grants across member calls but never for another agent or run", async () => {
  const run = store.createRun("group", "first", "group"), next = store.createRun("group", "next", "group");
  expect((await invoke(run.id)).ok).toBe(true);
  expect((await invoke(run.id)).ok).toBe(true);
  expect(asks).toBe(1); expect(action).toHaveBeenCalledTimes(2);
  expect((await invoke(run.id, { ...agent, id: "second-agent", name: "Second agent" })).ok).toBe(true);
  expect((await invoke(next.id)).ok).toBe(true);
  expect(asks).toBe(3); expect(action).toHaveBeenCalledTimes(4);
  expect(store.listEvents(run.id).filter(event => event.type === "permission_resolved").every(event => event.data.scope === "run")).toBe(true);
});

it("keeps the legacy runner session grant local to a single agent invocation", async () => {
  replyScope = "session";
  const run = store.createRun("group", "group", "group");
  expect((await invoke(run.id)).ok).toBe(true); expect((await invoke(run.id)).ok).toBe(true);
  expect(asks).toBe(2); expect(store.runPermissionOverrides(run.id, agent.id).size).toBe(0);
});
