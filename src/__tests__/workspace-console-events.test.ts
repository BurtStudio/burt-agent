import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { PlatformStore, DEFAULT_GROUP_RULES, type Task, type WorkspaceChange } from "../web/platform/store.js";
import { handlePlatform, type PlatformDeps } from "../web/platform/routes.js";
import { PermissionBroker } from "../web/permission-broker.js";

let root: string, store: PlatformStore;
beforeEach(async () => { root = mkdtempSync(join(tmpdir(), "burt-console-events-")); store = await PlatformStore.open(root); });
afterEach(() => { store.close(); rmSync(root, { recursive: true, force: true }); });

it("tracks only process-local executions and removes live IDs before final-state notifications", () => {
  const snapshots: string[][] = [];
  store.subscribe(() => snapshots.push(store.liveRunIds()));
  const run = store.createRun("task", "task", "task-id");
  expect(snapshots.at(-1)).toEqual([run.id]);
  store.updateRun(run.id, { status: "awaiting" }); expect(store.isRunLive(run.id)).toBe(true);
  store.updateRun(run.id, { status: "done", endedAt: 1000 });
  expect(store.isRunLive(run.id)).toBe(false); expect(snapshots.at(-1)).toEqual([]);
  store.updateRun(run.id, { status: "running" }); expect(store.isRunLive(run.id)).toBe(false);
});

it("never revives stale persisted running rows after reopening the store", async () => {
  const run = store.createRun("group", "interrupted", "group");
  store.close(); store = await PlatformStore.open(root);
  expect(store.getRun(run.id)?.status).toBe("running");
  expect(store.isRunLive(run.id)).toBe(false); expect(store.liveRunIds()).toEqual([]);
  const next = store.createRun("chat", "new", "session");
  expect(store.liveRunIds()).toEqual([next.id]);
});

it("publishes bounded run-event metadata after event/cost storage without exposing message content", () => {
  const changes: WorkspaceChange[] = [], costs: number[] = [];
  const run = store.createRun("task", "task", "task-id");
  store.setPrices({ fixture: { input: 1, output: 1, cacheRead: 0 } });
  store.subscribe(change => { changes.push(change); if (change.type === "run_event") costs.push(store.getRun(run.id)!.costUsd); });
  const message = store.appendEvent(run.id, "burt", "message", "private message", { private: "payload" });
  expect(changes.at(-1)).toMatchObject({ type: "run_event", runId: run.id, eventSeq: message.seq, eventType: "message" });
  const usage = store.appendEvent(run.id, "burt", "usage", "", { model: "fixture", input: 1000000, output: 1000000 });
  expect(changes.at(-1)).toMatchObject({ type: "run_event", eventSeq: usage.seq, eventType: "usage" });
  expect(costs).toEqual([0, 2]);
  expect(JSON.stringify(changes)).not.toContain("private");
  store.appendEvent(run.id, "burt", "agent_start", "Burt");
  expect(changes.at(-1)).toMatchObject({ type: "activity", runId: run.id, reason: "member" });
});

it("invalidates progress-only task changes, budgets, prices and broker notifications", async () => {
  const changes: WorkspaceChange[] = []; store.subscribe(change => changes.push(change));
  const task: Task = { id: "task", title: "title", prompt: "prompt", agentId: "burt", groupId: "", branch: "branch", worktree: "/tmp/unused", status: "running", runId: "run", progress: "first", createdAt: 1, updatedAt: 1 };
  store.saveTask(task); changes.length = 0;
  store.saveTask({ ...task, progress: "second" });
  expect(changes.at(-1)).toMatchObject({ type: "activity", runId: "run", reason: "tasks" });
  store.setBudget({ dailyUsd: 5, perTaskUsd: 1 }); expect(changes.at(-1)?.reason).toBe("budget");
  store.setPrices({ fixture: { input: 1, output: 2, cacheRead: 0 } }); expect(changes.at(-1)?.reason).toBe("pricing");
  const broker = new PermissionBroker(60000), stop = broker.subscribe(change => store.permissionsChanged(change.runId));
  const request = broker.request("session", "bash", "command", { runId: "run" });
  expect(changes.at(-1)).toMatchObject({ type: "activity", runId: "run", reason: "permission" });
  const previous = changes.length;
  broker.cancelSession("session"); await request.reply;
  expect(changes).toHaveLength(previous + 1); expect(changes.at(-1)?.reason).toBe("permission"); stop();
});

it("pages long event histories without exceeding 2000 events or dropping the tail", () => {
  const run = store.createRun("task", "long", "task");
  for (let index = 0; index < 2001; index++) store.appendEvent(run.id, "burt", "message", String(index));
  const first = store.eventPage(run.id);
  expect(first.events).toHaveLength(2000); expect(first).toMatchObject({ nextAfter: 2000, hasMore: true });
  const second = store.eventPage(run.id, first.nextAfter);
  expect(second.events).toHaveLength(1); expect(second.events[0].seq).toBe(2001); expect(second.hasMore).toBe(false);
  expect(store.eventPage(run.id, second.nextAfter)).toEqual({ events: [], nextAfter: 2001, hasMore: false });
  expect(() => store.eventPage(run.id, -1)).toThrow(RangeError);
});

async function get(path: string, broker = new PermissionBroker(), extra: Partial<PlatformDeps> = {}) {
  let status = 0, body = "";
  const response = { writeHead(code: number) { status = code; return this; }, end(value?: string) { body = value ?? ""; return this; } } as unknown as ServerResponse;
  const deps = { store, broker, cwd: root, tasks: { concurrency: 3, diff: async () => "" }, readJsonBody: async () => ({}), ...extra } as unknown as PlatformDeps;
  const handled = await handlePlatform({ method: "GET" } as IncomingMessage, response, new URL(path, "http://localhost"), deps);
  return { handled, status, body: body ? JSON.parse(body) : null };
}

it("keeps built-in identity in the workspace projection so default role names can be translated", async () => {
  const result = await get("/api/workspace/activity");
  expect(result.status).toBe(200);
  expect(result.body.agents.find((a: { id: string }) => a.id === "planner")).toMatchObject({ builtin: true });
});

it("does not show interrupted group executions as current workspace activity after restart", async () => {
  const group = store.saveGroup({ id: "fixture-group", name: "fixture", mode: "pipeline", leaderId: "burt", members: [{ agentId: "burt", duty: "" }], rules: structuredClone(DEFAULT_GROUP_RULES), createdAt: Date.now() });
  const run = store.createRun("group", "interrupted fixture", group.id);
  store.appendEvent(run.id, "burt", "agent_start", "Burt");
  store.close(); store = await PlatformStore.open(root);
  expect((await get("/api/workspace/activity")).body.activity).toBeNull();
  const history = (await get(`/api/workspace/activity?runId=${run.id}`)).body.activity;
  expect(history.states.burt).toBe("stopped");
});

it("asks for the requested chat's context and does not show another chat's last call", async () => {
  const read = vi.fn((id?: string) => id === "first" ? { sessionId: "first", model: "qwen3.7-plus" } : null);
  expect((await get("/api/context?sessionId=first", undefined, { lastContext: read })).body.context).toMatchObject({ sessionId: "first" });
  expect((await get("/api/context?sessionId=new", undefined, { lastContext: read })).body.context).toBeNull();
  expect(read).toHaveBeenLastCalledWith("new");
});

it("routes the sidebar through the platform whitelist and returns broker-backed counts", async () => {
  const broker = new PermissionBroker(60000), request = broker.request("session", "bash", "command");
  const result = await get("/api/workspace/sidebar?limit=1", broker);
  expect(result.handled).toBe(true); expect(result.status).toBe(200);
  expect(result.body.counts).toEqual({ needsAttentionTasks: 0, pendingPermissions: 1, pendingDrafts: 0 });
  broker.resolve(request.info.id, { decision: "deny", scope: "once" }); await request.reply;
  expect((await get("/api/workspace/sidebar?limit=0", broker)).status).toBe(400);
});

it("uses one daily usage ledger for the sidebar, context and pricing across midnight", async () => {
  const midnight = new Date(); midnight.setHours(0, 0, 0, 0);
  const time = vi.spyOn(Date, "now").mockReturnValue(midnight.getTime() - 1000);
  try {
    store.setPrices({ fixture: { input: 10, output: 20, cacheRead: 2 } });
    const oldRun = store.createRun("chat", "fixture", "old-session");
    store.appendEvent(oldRun.id, "burt", "usage", "", { model: "fixture", input: 100, output: 40 });
    time.mockReturnValue(midnight.getTime() + 1000);
    store.appendEvent(oldRun.id, "burt", "usage", "", { model: "fixture", input: 20, output: 10, cacheRead: 30 });
    store.appendEvent(oldRun.id, "burt", "usage", "", { model: "unpriced", input: 5, output: 0 });
    store.appendEvent(oldRun.id, "burt", "usage_unavailable", "", { model: "fixture", usageUnknown: true });
    const sidebar = (await get("/api/workspace/sidebar")).body.spend;
    expect(sidebar).toMatchObject({ inputTokens: 55, outputTokens: 10, reportedCalls: 2, runCount: 1, costKnown: false, usageKnown: false });
    expect(sidebar.spentToday).toBeCloseTo(.00046);
    for (const path of ["/api/context", "/api/pricing"]) {
      expect((await get(path, undefined, { lastContext: () => null })).body).toMatchObject({ spentToday: sidebar.spentToday, costKnown: false });
    }
  } finally { time.mockRestore(); }
});

it("keeps default run event responses compatible and exposes live plus after pagination metadata", async () => {
  const run = store.createRun("chat", "chat", "session");
  store.appendEvent(run.id, "burt", "message", "first"); store.appendEvent(run.id, "burt", "message", "second");
  const initial = await get(`/api/runs/${run.id}`);
  expect(initial.status).toBe(200); expect(initial.body.run.live).toBe(true); expect(initial.body.events).toHaveLength(2);
  const increment = await get(`/api/runs/${run.id}?after=1`);
  expect(increment.body.events.map((event: { seq: number }) => event.seq)).toEqual([2]);
  expect(increment.body).toMatchObject({ nextAfter: 2, hasMore: false });
  expect((await get(`/api/runs/${run.id}?after=-1`)).status).toBe(400);
  store.updateRun(run.id, { status: "done", endedAt: Date.now() });
  expect((await get(`/api/runs/${run.id}`)).body.run.live).toBe(false);
});

it("returns each task's actual run even when it is older than the recent-run limit", async () => {
  const clock = vi.spyOn(Date, "now").mockReturnValueOnce(1);
  const old = store.createRun("task", "old pending task", "old-task"); clock.mockRestore();
  store.updateRun(old.id, { status: "failed", endedAt: 2 });
  store.saveTask({ id: "old-task", title: "old", prompt: "p", agentId: "burt", groupId: "", branch: "b", worktree: root, status: "awaiting", runId: old.id, progress: "review", createdAt: 1, updatedAt: 2 });
  for (let i = 0; i < 201; i++) store.createRun("chat", "recent", String(i));
  expect(store.listRuns(200).some(run => run.id === old.id)).toBe(false);
  const response = await get("/api/tasks");
  expect(response.status).toBe(200);
  expect(response.body.runs).toEqual([expect.objectContaining({ id: old.id, status: "failed", live: false })]);
});

it("distinguishes unavailable worktree diffs from an available empty diff", async () => {
  const task: Task = { id: "history", title: "history", prompt: "p", agentId: "burt", groupId: "", branch: "b", worktree: join(root, "removed"), status: "merged", runId: "", progress: "", createdAt: 1, updatedAt: 2 };
  store.saveTask(task);
  expect((await get("/api/tasks/history/diff")).body).toEqual({ diff: "", available: false });
  store.saveTask({ ...task, worktree: root, status: "awaiting" });
  expect((await get("/api/tasks/history/diff")).body).toEqual({ diff: "", available: true });
});
