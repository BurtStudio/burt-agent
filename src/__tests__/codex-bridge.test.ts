import { describe, expect, it } from "vitest";
import { CodexBridge } from "../web/codex-bridge.js";
import type { CodexTransport, CodexMode } from "../web/codex-rpc.js";

function fixture(mode: CodexMode) {
  const calls: { id?: number | string; method?: string; params?: Record<string, unknown>; result?: unknown }[] = [];
  const events: object[] = [];
  let notify: (line: string) => void;
  let active = false;
  const thread = () => ({ id: "old-chat", name: "Local history", cwd: "/app/project", modelProvider: "openai", status: { type: active ? "active" : "notLoaded" } });
  const transport: CodexTransport = {
    mode,
    listen(receive) { notify = receive; },
    close() {},
    send(line) {
      const message = JSON.parse(line);
      calls.push(message);
      if (!message.method || message.id === undefined) return;
      let result: unknown = {};
      if (message.method === "thread/list") {
        expect(message.params.currentAccountOnly).toBe(true);
        result = { data: !message.params.includedThreadIds || message.params.includedThreadIds.includes("old-chat") ? [thread()] : [], nextCursor: "older" };
      }
      if (message.method === "thread/turns/list") result = { data: [{ id: "turn", status: active ? "inProgress" : "completed", items: [
        { id: "m", type: "agentMessage", text: "Existing message" }, { id: "r", type: "reasoning", text: "Hidden trace" },
      ] }] };
      if (message.method === "model/list") result = { data: [{ id: "test", model: "test", displayName: "Test", supportedReasoningEfforts: [{ reasoningEffort: "low" }] }] };
      if (message.method === "turn/start") { active = true; result = { turn: { id: "turn", status: "inProgress" } }; }
      if (message.method === "turn/interrupt") active = false;
      notify(JSON.stringify({ id: message.id, result }));
    },
  };
  const managed: string[] = [];
  const bridge = new CodexBridge(async () => transport, id => managed.push(id));
  bridge.subscribe(event => events.push(event));
  return { bridge, calls, events, managed, setActive: () => { active = true; }, notify: (message: object) => notify(JSON.stringify(message)) };
}

describe("Codex App Server bridge", () => {
  it("forwards only actual token totals and scoped approval item IDs to the visible chat", async () => {
    const { bridge, events, notify } = fixture("shared");
    await bridge.threads(false);
    notify({ method: "thread/tokenUsage/updated", params: { threadId: "other-chat", turnId: "turn", tokenUsage: { total: { totalTokens: 25 } } } });
    notify({ method: "thread/tokenUsage/updated", params: { threadId: "old-chat", turnId: "turn", tokenUsage: { total: { totalTokens: 4321 } } } });
    notify({ id: "approval", method: "item/commandExecution/requestApproval", params: { threadId: "old-chat", turnId: "turn", itemId: "command-1" } });
    expect(events.filter(event => "type" in event && event.type === "tokens")).toEqual([{ type: "tokens", threadId: "old-chat", turnId: "turn", total: 4321 }]);
    expect((await bridge.history("old-chat", false)).approvals[0]).toMatchObject({ itemId: "command-1" });
  });

  it("restores manually ordered chats by ID within the current account and archive scope", async () => {
    const { bridge, calls } = fixture("shared");
    expect((await bridge.threads(true, undefined, ["older-page", "old-chat"])).threads.map(thread => thread.id)).toEqual(["old-chat"]);
    expect(calls.find(call => call.method === "thread/list")?.params).toMatchObject({
      archived: true, currentAccountOnly: true, includedThreadIds: ["older-page", "old-chat"],
    });
  });

  it("reads existing history and requires explicit handoff for an independently opened service", async () => {
    const { bridge, calls, managed } = fixture("local");
    const result = await bridge.history("old-chat", false);
    expect(result.turns[0].items).toEqual([{ id: "m", type: "agentMessage", text: "Existing message" }]);
    expect(result.canContinue).toBe(false);
    expect(calls.some(call => call.method === "thread/resume")).toBe(false);
    await expect(bridge.send("old-chat", "Continue")).rejects.toThrow("CODEX_HANDOFF_REQUIRED");
    await bridge.openThread("old-chat", true);
    expect(managed).toEqual(["old-chat"]);
    await expect(bridge.send("old-chat", "Continue", "test", "high")).rejects.toThrow("CODEX_MODEL_UNAVAILABLE");
    await bridge.send("old-chat", "Continue", "test", "low");
    expect(calls.find(call => call.method === "turn/start")?.params).toMatchObject({ threadId: "old-chat", model: "test", effort: "low" });
    expect(calls.filter(call => call.method === "thread/resume")).toHaveLength(1);
  });

  it("attaches to an active shared thread and stops only the visible turn", async () => {
    const { bridge, calls, events, notify, setActive } = fixture("shared");
    await bridge.threads(false);
    setActive();
    notify({ method: "account/updated", params: { authMode: "chatgpt" } });
    notify({ method: "thread/status/changed", params: { threadId: "old-chat", status: { type: "active", activeFlags: ["waitingOnApproval"] } } });
    await bridge.openThread("old-chat");
    expect(await bridge.history("old-chat", false)).toMatchObject({ active: "turn", canContinue: true });
    await expect(bridge.stop("old-chat", "other-turn")).rejects.toThrow("CODEX_TURN_CHANGED");
    await bridge.stop("old-chat", "turn");
    expect(calls.filter(call => call.method === "turn/interrupt")).toMatchObject([{ params: { threadId: "old-chat", turnId: "turn" } }]);
    expect(events).toContainEqual({ type: "status", threadId: "old-chat", status: { type: "active", activeFlags: ["waitingOnApproval"] } });
  });

  it("scopes approval IDs and accepts each shown request at most once", async () => {
    const { bridge, calls, notify } = fixture("shared");
    await bridge.threads(false);
    notify({ id: "server-1", method: "item/commandExecution/requestApproval", params: { threadId: "old-chat", turnId: "turn", command: "printf test" } });
    const [request] = (await bridge.history("old-chat", false)).approvals;
    expect(request.command).toBe("printf test");
    await expect(bridge.decide("other-chat", request.key, true)).rejects.toThrow("CODEX_THREAD_MISSING");
    await bridge.decide("old-chat", request.key, false);
    await expect(bridge.decide("old-chat", request.key, true)).rejects.toThrow("CODEX_APPROVAL_CHANGED");
    expect(calls.filter(call => call.id === "server-1")).toEqual([{ jsonrpc: "2.0", id: "server-1", result: { decision: "decline" } }]);
  });
});
