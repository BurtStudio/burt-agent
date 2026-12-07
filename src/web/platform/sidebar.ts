import type { Budget, PlatformStore, Run, Task } from "./store.js";
import type { PendingPermission } from "../permission-broker.js";

export interface SidebarStore {
  workspaceRevision: number;
  listTasks(): Task[];
  getRun(id: string): Run | null;
  /** Process-local active executions, never inferred from stale persisted status. */
  liveRunIds(): string[];
  budget(): Budget;
  spendSummarySince: PlatformStore["spendSummarySince"];
}
export interface SidebarBroker { list(): PendingPermission[] }
export interface AttentionTask { task: Task; run: Run | null; reasons: ("merge" | "failed" | "permission")[]; pending: PendingPermission[] }

/** Read-only snapshot; routes/auth, event invalidation and live-run bookkeeping are separate. */
export function sidebarSnapshot(store: SidebarStore, broker: SidebarBroker, options: { now?: number; limit?: number; pendingDrafts?: number } = {}) {
  const now = options.now ?? Date.now(), limit = options.limit ?? 20;
  if (!Number.isFinite(now) || !Number.isInteger(limit) || limit < 1 || limit > 200) throw new RangeError("Invalid sidebar snapshot options");
  const tasks = [...new Map(store.listTasks().map(task => [task.id, task])).values()];
  const permissions = [...new Map(broker.list().map(permission => [permission.id, permission])).values()]
    .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  const runs = new Map<string, Run | null>();
  const run = (id: string) => {
    if (!id) return null;
    if (!runs.has(id)) runs.set(id, store.getRun(id));
    return runs.get(id) ?? null;
  };
  const attention: AttentionTask[] = [];
  for (const task of tasks) {
    if (["merged", "discarded"].includes(task.status)) continue;
    const current = run(task.runId), pending = task.runId ? permissions.filter(permission => permission.runId === task.runId) : [];
    const reasons: AttentionTask["reasons"] = [];
    if (task.status === "awaiting") reasons.push("merge");
    if (task.status === "failed" || (current?.status === "failed" && !["done", "stopped"].includes(task.status))) reasons.push("failed");
    if (pending.length) reasons.push("permission");
    if (reasons.length) attention.push({ task, run: current, reasons, pending });
  }
  attention.sort((a, b) => a.task.createdAt - b.task.createdAt || a.task.id.localeCompare(b.task.id));
  const byRun = new Map(tasks.filter(task => task.runId).map(task => [task.runId, task]));
  const active = [...new Set(store.liveRunIds())].map(id => run(id)).filter((value): value is Run => !!value && value.endedAt === null && ["running", "awaiting"].includes(value.status))
    .sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id))
    .map(current => {
      const task = byRun.get(current.id);
      return {
        runId: current.id, taskId: task?.id ?? null, kind: current.kind, title: current.title,
        status: current.status, startedAt: current.startedAt, endedAt: current.endedAt,
        agentId: task?.agentId || null, groupId: task?.groupId || null,
        inputTokens: current.inputTokens, outputTokens: current.outputTokens, costUsd: current.costUsd,
      };
    });
  const today = new Date(now); today.setHours(0, 0, 0, 0);
  const budget = store.budget(), dayStartedAt = today.getTime();
  return {
    revision: store.workspaceRevision, serverNow: now,
    counts: { needsAttentionTasks: attention.length, pendingPermissions: permissions.length, ...(options.pendingDrafts === undefined ? {} : { pendingDrafts: options.pendingDrafts }) },
    active: active.slice(0, limit), activeTotal: active.length, activeTruncated: active.length > limit,
    pending: { tasks: attention.slice(0, limit), permissions: permissions.slice(0, limit), truncated: attention.length > limit || permissions.length > limit },
    spend: {
      ...store.spendSummarySince(dayStartedAt),
      dailyBudgetUsd: budget.dailyUsd, perTaskBudgetUsd: budget.perTaskUsd, dayStartedAt,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, currency: "USD",
    },
  };
}
