import type { PlatformStore, RunEvent, RunStatus } from "./store.js";

/** Status is derived only from persisted events, including successful test commands. */
export function memberStatus(events: RunEvent[], id: string, runStatus: RunStatus): string {
  let state = "idle", tested = false;
  for (const ev of events) {
    if (ev.agentId !== id) continue;
    if (ev.type === "agent_start") { state = "running"; tested = false; }
    if (ev.type === "permission_request") state = "awaiting";
    if (ev.type === "permission_resolved") state = "running";
    if (ev.type === "tool" && ev.data.ok && /(?:npm test|vitest|pytest|go test|cargo test)/.test(ev.text)) tested = true;
    if (ev.type === "error") state = "failed";
    if (ev.type === "agent_end" && state !== "failed") state = ev.text === "done" ? (tested ? "tested" : "done") : ev.text === "stopped" ? "stopped" : "failed";
  }
  if (runStatus === "stopped" && ["running", "awaiting"].includes(state)) state = "stopped";
  if (runStatus === "failed" && ["running", "awaiting"].includes(state)) state = "failed";
  return state;
}

export function workspaceActivity(store: PlatformStore, selectedRun = "") {
  const agents = store.listAgents().map(({ id, name, role, icon, color, enabled, builtin }) => ({ id, name, role, icon, color, enabled, builtin }));
  const runs = selectedRun ? [store.getRun(selectedRun)].filter(r => r !== null) : store.listRuns(200);
  let activity = null;
  for (const run of runs) {
    const live = store.isRunLive(run.id);
    if (!selectedRun && (!live || !["running", "awaiting"].includes(run.status))) continue;
    const groupId = run.kind === "group" ? run.refId : run.kind === "task" ? store.getTask(run.refId)?.groupId : "";
    const group = groupId ? store.getGroup(groupId) : null;
    if (!group) continue;
    const events = store.memberEvents(run.id);
    activity = { run: { id: run.id, title: run.title, status: run.status }, group: { id: group.id, name: group.name, leaderId: group.leaderId, members: group.members },
      states: Object.fromEntries(agents.map(a => [a.id, memberStatus(events, a.id, !live && ["running", "awaiting"].includes(run.status) ? "stopped" : run.status)])) };
    break;
  }
  return { revision: store.workspaceRevision, agents, activity, openCounts: store.reviewCounts(selectedRun || activity?.run.id) };
}
