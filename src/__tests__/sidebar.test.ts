import { expect, it } from "vitest";
import { sidebarSnapshot } from "../web/platform/sidebar.js";
import type { Run, Task } from "../web/platform/store.js";
import { projectActivity } from "../web/project-activity.js";

const task = (id: string, status: Task["status"], runId = id): Task => ({ id, status, runId, title: id, prompt: "prompt", agentId: "burt", groupId: "", branch: "branch-" + id, worktree: "/tmp/" + id, progress: "", createdAt: 10, updatedAt: 20 });
const run = (id: string, status: Run["status"] = "running", kind: Run["kind"] = "task"): Run => ({ id, status, kind, refId: id, title: id, startedAt: 100, endedAt: ["running", "awaiting"].includes(status) ? null : 200, inputTokens: 10, outputTokens: 5, costUsd: 0.12, summary: "" });
const store = (tasks: Task[], runs: Run[], live: string[]): Parameters<typeof projectActivity>[0] => ({ workspaceRevision: 7, listTasks: () => tasks, getRun: id => runs.find(value => value.id === id) ?? null, getAgent: () => null, liveRunIds: () => live, budget: () => ({ dailyUsd: 5, perTaskUsd: 1 }), spendSummarySince: () => ({ spentToday: 0.4, costKnown: true, usageKnown: true, inputTokens: 0, outputTokens: 0, runCount: 0, reportedCalls: 0 }) });

it("deduplicates task-runs and excludes stale persisted running runs", () => {
  const s = store([task("t", "running")], [run("t"), run("stale"), run("chat", "awaiting", "chat")], ["t", "t", "chat"]);
  const result = sidebarSnapshot(s, { list: () => [] }, { now: 1000 });
  expect(result.active.map(value => value.runId)).toEqual(["chat", "t"]);
  expect(result.active.find(value => value.runId === "t")?.taskId).toBe("t");
  expect(result.active.find(value => value.runId === "chat")?.taskId).toBeNull();
});

it("keeps whole-data badge counts when display lists are bounded", () => {
  const s = store([task("await", "awaiting"), task("failed", "failed"), task("live", "running")], [run("await", "failed"), run("failed", "failed"), run("live")], ["live"]);
  const pending = [1, 2, 3].map(index => ({ id: String(index), sessionId: "s", runId: index < 3 ? "live" : "chat", toolName: "bash", summary: "test", createdAt: index }));
  const result = sidebarSnapshot(s, { list: () => pending }, { now: 1000, limit: 1 });
  expect(result.counts).toEqual({ needsAttentionTasks: 3, pendingPermissions: 3 });
  expect(result.pending.tasks).toHaveLength(1); expect(result.pending.permissions).toHaveLength(1); expect(result.pending.truncated).toBe(true);
  expect(result.pending.tasks[0].reasons).toEqual(["merge", "failed"]);
});

it("reports pending comment drafts separately from actual blocked permission requests", () => {
  const result = sidebarSnapshot(store([], [], []), { list: () => [] }, { limit: 1, pendingDrafts: 125 });
  expect(result.counts).toEqual({ needsAttentionTasks: 0, pendingPermissions: 0, pendingDrafts: 125 });
  expect(result.active).toEqual([]); expect(result.pending.permissions).toEqual([]);
});

it("summarizes active chats, tasks and approvals for their own project", () => {
  const s = store([task("failed", "failed"), task("build", "running")], [
    { ...run("chat", "running", "chat"), refId: "session-one" },
    run("build"), run("failed", "failed"), run("old"),
  ], ["chat", "build"]);
  const pending = { id: "p", sessionId: "session-one", runId: "chat", toolName: "bash", summary: "private tool input", createdAt: 100 };
  const summary = projectActivity(s, { list: () => [pending] }, 1);
  expect(summary).toMatchObject({ running: 2, approvals: 2, attention: 1 });
  expect(summary.items).toEqual([
    { id: "build", title: "build", route: "runs/build", status: "running" },
    { id: "chat", title: "chat", route: "workspace/chat/session-one", status: "waiting" },
    { id: "failed", title: "failed", route: "runs/failed", status: "failed" },
  ]);
  expect(JSON.stringify(summary)).not.toContain(pending.summary);
  expect(projectActivity(store([], [], []), { list: () => [] })).toEqual({
    chatAgent: { id: "burt", name: "Burt", icon: "burt", color: "#E7E5E4" },
    running: 0, approvals: 0, attention: 0, items: [],
  });
});

it("projects only the workbench agent's appearance from this workspace", () => {
  const s = store([], [], []);
  const agent = { name: "Workspace assistant", icon: "", color: "#234567", prompt: "private setup prompt" };
  s.getAgent = id => id === "burt" ? agent : null;
  const summary = projectActivity(s, { list: () => [] });
  expect(summary.chatAgent).toEqual({ id: "burt", name: "Workspace assistant", icon: "burt", color: "#234567" });
  expect(JSON.stringify(summary)).not.toContain(agent.prompt);
});

it("preserves exact recorded cost/budget values and exposes the server clock and day boundary", () => {
  const result = sidebarSnapshot(store([], [], []), { list: () => [] }, { now: 1794182400000 });
  expect(result.revision).toBe(7); expect(result.serverNow).toBe(1794182400000);
  expect(result.spend).toMatchObject({ spentToday: 0.4, dailyBudgetUsd: 5, perTaskBudgetUsd: 1, currency: "USD" });
  expect(result.spend.dayStartedAt).toBeLessThanOrEqual(result.serverNow);
});

it("rejects unbounded/invalid display options instead of making an unbounded response", () => {
  const s = store([], [], []), broker = { list: () => [] };
  for (const limit of [0, -1, 201, 1.5, Infinity]) expect(() => sidebarSnapshot(s, broker, { limit })).toThrow(RangeError);
});
