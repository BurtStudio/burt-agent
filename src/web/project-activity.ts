import { sidebarSnapshot, type SidebarBroker, type SidebarStore } from "./platform/sidebar.js";
import type { Agent } from "./platform/store.js";

type ProjectActivityStore = SidebarStore & { getAgent(id: string): Pick<Agent, "name" | "icon" | "color"> | null };

/** Send only sidebar metadata, never permission inputs or conversation messages. */
export function projectActivity(store: ProjectActivityStore, broker: SidebarBroker, pendingDrafts = 0) {
  const permissions = broker.list();
  const snapshot = sidebarSnapshot(store, { list: () => permissions }, { limit: 12, pendingDrafts });
  const pendingRuns = new Set(permissions.map(permission => permission.runId));
  const activeIds = new Set(snapshot.active.map(run => run.runId));
  const active = snapshot.active.map(run => {
    const sessionId = run.kind === "chat" ? store.getRun(run.runId)?.refId : null;
    return {
      id: run.runId,
      title: run.title,
      route: sessionId ? `workspace/chat/${encodeURIComponent(sessionId)}` : `runs/${encodeURIComponent(run.runId)}`,
      status: run.status === "awaiting" || pendingRuns.has(run.runId) ? "waiting" : "running",
    };
  });
  const tasks = snapshot.pending.tasks.filter(({ run }) => !run || !activeIds.has(run.id)).map(({ task, run, reasons }) => ({
    id: task.id,
    title: task.title,
    route: run ? `runs/${encodeURIComponent(run.id)}` : "tasks",
    status: reasons.includes("failed") ? "failed" : "waiting",
  }));
  // Workbench chats run the workspace's Burt agent. Selecting a model or
  // using an @mention to create a task does not change the chat's agent.
  const burt = store.getAgent("burt");
  return {
    chatAgent: {
      id: "burt", name: burt?.name || "Burt", icon: burt?.icon || "burt",
      color: burt && /^#[\da-f]{6}$/i.test(burt.color) ? burt.color : "#E7E5E4",
    },
    running: snapshot.activeTotal,
    approvals: snapshot.counts.pendingPermissions + pendingDrafts,
    attention: snapshot.counts.needsAttentionTasks,
    items: [...active, ...tasks],
  };
}

export type ProjectActivity = ReturnType<typeof projectActivity>;
