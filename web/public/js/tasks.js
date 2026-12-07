import { agentText } from "./agent-labels.js";
import { getJson, sendJson, h, icon } from "./api.js";
import { t, tr, formatText, lang, translateError } from "./i18n.js";
import { registerView } from "./views.js";
import { listenWorkspaceEvents } from "./workspace-events.js";
import { attentionItems } from "./console-data.js";
import {
  agentAvatar, statusPill, tokens, duration, ago, emptyState, fill, usd, openTaskPr, progressText, reasonText,
  cardHeader, segmentTabs, statCard, attentionRow, statusLegend,
} from "./ui.js";

const root = () => document.getElementById("view-tasks");
const visible = () => active && !document.hidden && root() && !root().hidden;
const state = {
  tasks: [], agents: [], groups: [], runs: {}, pending: [], drafts: [], concurrency: null,
  usageToday: 0, spentToday: 0, budget: { dailyUsd: 0 }, loaded: false,
  assignee: "agent:burt", prompt: "", busy: false, error: "", loadError: "", notice: "",
  query: "", statusFilter: "all", ownerFilter: "all", tab: "overview", progressTab: "progress",
  composerOpen: false, filtersOpen: false,
};
let active = false, mounted = false, meta = {}, epoch = 0, controller = null, loadPromise = null;
let stopEvents = null, refreshTimer = null, refreshAgain = false;
const busy = new Set(), repairs = new Map(), operationReads = new Set();
let controls = {};
const icons = {
  search: ["M21 21l-5-5", "M10.5 18a7.5 7.5 0 1 0 0-15 7.5 7.5 0 0 0 0 15"],
  filter: ["M4 7h16M7 12h10M10 17h4"], plus: ["M12 5v14M5 12h14"],
};
const COLS = [
  ["queued", "排队中", "Queued", ["queued"]],
  ["running", "进行中", "Running", ["running"]],
  ["awaiting", "需要处理", "Needs attention", ["awaiting", "failed", "blocked"]],
  ["done", "已结束", "Finished", ["done", "merged", "stopped"]],
];
const completed = task => ["done", "merged"].includes(task.status);
const runOf = task => task ? state.runs[task.runId] : undefined;
// The task and its associated run must both be ready. Missing or failed run
// metadata never enables merge/PR actions, including on older task records.
const canMerge = task => task?.status === "awaiting" && runOf(task)?.status === "done";
const statusOf = task => runOf(task)?.status === "failed" && !["done", "merged", "stopped", "discarded"].includes(task.status) ? "failed" : task.status;
const taskPill = task => statusOf(task) === "blocked" ? h("span", { class: "spill err" }, tr("已阻塞", "Blocked")) : statusPill(statusOf(task));
function owner(task) {
  const agent = state.agents.find(a => a.id === task.agentId), group = state.groups.find(g => g.id === task.groupId);
  return { agent, group, name: group ? group.name : agent ? agentText(agent, "name") : "—", role: group ? tr("群组", "Group") : agent ? agentText(agent, "role") : "" };
}
function avatar(task, size = 28) {
  const o = owner(task);
  return o.group ? h("span", { class: "av mono-av", style: `width:${size}px;height:${size}px`, "aria-hidden": "true" }, tr("群", "G")) : agentAvatar(o.agent, size);
}
function taskLink(task, label = task.title, cls = "task-title-link") {
  return task.runId ? h("a", { href: `#runs/${encodeURIComponent(task.runId)}`, class: cls }, label) : h("span", { class: cls }, label);
}
function button(label, handler, key, cls = "") {
  return h("button", { type: "button", class: `btn small ${cls}`, disabled: key ? busy.has(key) : false, onclick: handler }, label);
}
function section(title, count, href, ...body) {
  return h("section", { class: "console-card" }, cardHeader(title, count, href), ...body);
}
function noItems(title, description = "") { return emptyState(title, description); }

// One bounded refresh is shared by event bursts. Leaving/hiding the view aborts
// its reads and invalidates old completions; no page-specific polling is started.
function invalidateSnapshot() {
  clearTimeout(refreshTimer); refreshTimer = null;
  epoch++; controller?.abort(); controller = null; loadPromise = null; refreshAgain = false;
}
function suspend() {
  stopEvents?.(); stopEvents = null;
  invalidateSnapshot();
  for (const read of operationReads) read.abort(); operationReads.clear();
}
function scheduleRefresh() {
  if (!visible()) return;
  if (loadPromise) { refreshAgain = true; return; }
  if (refreshTimer) return;
  refreshTimer = setTimeout(() => { refreshTimer = null; void load(); }, 100);
}
function resume() {
  if (!visible()) return;
  if (!stopEvents) stopEvents = listenWorkspaceEvents(event => {
    if (!visible()) return;
    const taskEvent = event.type === "run_event" && (!event.runId || state.tasks.some(task => task.runId === event.runId));
    // Today’s usage and the approval list include chats/groups as well as tasks.
    const sharedEvent = event.type === "run_event" && ["usage", "permission_request", "permission_resolved"].includes(event.eventType);
    if (event.type === "activity" || event.type === "resync" || taskEvent || sharedEvent) scheduleRefresh();
  });
  scheduleRefresh();
}
async function load() {
  if (!visible()) return;
  if (loadPromise) { refreshAgain = true; return loadPromise; }
  const ticket = epoch, request = new AbortController(); controller = request;
  loadPromise = (async () => {
    try {
      const [tasks, agents, groups, context, inbox] = await Promise.all([
        "/api/tasks", "/api/agents", "/api/groups", "/api/context", "/api/inbox",
      ].map(path => getJson(path, { signal: request.signal })));
      if (ticket !== epoch || request.signal.aborted || !visible()) return;
      state.tasks = tasks.tasks; state.concurrency = tasks.concurrency;
      state.agents = agents.agents; state.groups = groups.groups;
      // /api/tasks returns summaries for every associated run, not an unrelated
      // recent-runs window. Preserve live and all other supplied run metadata.
      state.runs = Object.fromEntries((Array.isArray(tasks.runs) ? tasks.runs : []).map(run => [run.id, run])); state.pending = inbox.pending;
      state.drafts = (inbox.drafts || []).filter(draft => draft.status === "draft" && draft.runId);
      state.usageToday = context.usage.reduce((sum, usage) => sum + (usage.input || 0) + (usage.output || 0), 0);
      state.spentToday = context.spentToday ?? 0; state.costKnown = context.costKnown; state.budget = context.budget ?? { dailyUsd: 0 };
      state.loaded = true; state.loadError = ""; render();
    } catch (error) {
      if (ticket === epoch && !request.signal.aborted && visible()) { state.loadError = error.message; renderMessages(); }
    } finally {
      if (ticket === epoch) {
        controller = null; loadPromise = null;
        if (refreshAgain && visible()) { refreshAgain = false; scheduleRefresh(); }
      }
    }
  })();
  return loadPromise;
}
async function perform(key, action) {
  if (busy.has(key)) return;
  busy.add(key); state.error = ""; state.notice = ""; render();
  try { await action(); }
  catch (error) { state.error = error.message; }
  finally { busy.delete(key); invalidateSnapshot(); if (visible()) { render(); scheduleRefresh(); } }
}
function mergeReadyTask(task) {
  const current = state.tasks.find(item => item.id === task.id);
  if (canMerge(current)) return current;
  state.error = tr("只有待合并且运行成功的任务才能合并或创建 PR。", "Only tasks awaiting merge with a successful run can be merged or opened as a PR.");
  renderMessages(); scheduleRefresh();
  return null;
}
function op(task, action, confirm = false) {
  if (action === "merge") { task = mergeReadyTask(task); if (!task) return; }
  if (confirm && !window.confirm(formatText(tr("丢弃任务「{0}」和它的分支？", "Discard \"{0}\" and its branch?"), [task.title]))) return;
  return perform(`task:${task.id}`, () => sendJson(`/api/tasks/${encodeURIComponent(task.id)}/${action}`, {}));
}
function pr(task) {
  const current = mergeReadyTask(task);
  if (current) return perform(`task:${current.id}`, () => openTaskPr(current));
}
async function showDiff(task) {
  const key = `task:${task.id}`;
  if (busy.has(key)) return;
  const ticket = epoch, request = new AbortController(); operationReads.add(request); busy.add(key); render();
  try {
    const { diff } = await getJson(`/api/tasks/${encodeURIComponent(task.id)}/diff`, { signal: request.signal });
    if (request.signal.aborted || ticket !== epoch || !visible()) return;
    const dialog = h("dialog", { class: "diff-dialog", "aria-label": tr("查看差异", "Diff") },
      h("div", { class: "row" }, h("b", {}, `${task.title} · ${task.branch}`), h("div", { class: "spacer" }), button(tr("关闭", "Close"), () => dialog.close())),
      h("pre", { class: "diff-pre" }, ...(diff || tr("没有改动", "No changes")).split("\n").map(line => h("span", { class: line.startsWith("+") && !line.startsWith("+++") ? "add" : line.startsWith("-") && !line.startsWith("---") ? "del" : line.startsWith("@@") ? "hunk" : "" }, line + "\n"))));
    document.body.append(dialog); dialog.addEventListener("close", () => dialog.remove()); dialog.showModal();
  } catch (error) { if (!request.signal.aborted && ticket === epoch) state.error = error.message; }
  finally { operationReads.delete(request); busy.delete(key); if (visible()) render(); }
}
function answer(permission, decision) {
  return perform(`permission:${permission.id}`, async () => {
    await sendJson(`/api/permissions/${encodeURIComponent(permission.id)}`, { decision, scope: "once" });
    state.pending = state.pending.filter(item => item.id !== permission.id);
  });
}
function repair(task) {
  if (repairs.has(task.id)) {
    const followup = state.tasks.find(item => item.id === repairs.get(task.id));
    if (followup?.runId) location.hash = `#runs/${encodeURIComponent(followup.runId)}`;
    else { state.query = followup?.title || ""; state.statusFilter = "all"; state.ownerFilter = "all"; controls.search.value = state.query; controls.statusFilter.value = "all"; location.hash = "#tasks/list"; render(); }
    return;
  }
  const burt = state.agents.find(agent => agent.id === "burt" && agent.enabled);
  if (!burt) { state.error = tr("请先启用 Burt，再派发修复任务。", "Enable Burt before assigning a repair task."); renderMessages(); return; }
  return perform(`repair:${task.id}`, async () => {
    const run = runOf(task);
    const prompt = [
      formatText(tr("处理原任务「{0}」中记录的问题。先读取原任务分支 {1} 的改动，再在这个新任务的工作副本中修复并验证；不要修改原任务的工作副本。", "Resolve the recorded problems in task \"{0}\". Read the changes on its branch {1}, then fix and verify them in this new task's working copy. Do not change the original task's working copy."), [task.title, task.branch]),
      `${tr("原任务", "Original task")}: ${task.id}`, `${tr("任务描述", "Task description")}: ${task.prompt}`,
      `${tr("当前状态", "Current status")}: ${progressText(task.progress) || task.status}`,
      run?.summary ? `${tr("运行结果", "Run result")}: ${run.summary}` : "",
      task.runId ? `${tr("运行记录", "Run")}: ${task.runId}` : "",
    ].filter(Boolean).join("\n\n");
    if (prompt.length > 20000) throw new Error(tr("修复请求过长，请新建任务并缩短说明。", "The repair request is too long. Create a task with a shorter description."));
    const result = await sendJson("/api/tasks", { agentId: "burt", title: formatText(tr("修复：{0}", "Fix: {0}"), [task.title]).slice(0, 120), prompt });
    repairs.set(task.id, result.task.id);
    state.notice = tr("已交给 Burt，新修复任务已进入队列。", "Assigned to Burt; the new repair task is queued.");
  });
}
async function create() {
  if (state.busy) return;
  const submitted = state.prompt, prompt = submitted.trim(), assignee = state.assignee;
  if (!prompt) { state.error = tr("先描述任务", "Describe the task first"); renderMessages(); controls.prompt.focus(); return; }
  const [kind, id] = assignee.split(":");
  if (kind === "agent" ? !state.agents.some(agent => agent.id === id && agent.enabled) : kind !== "group" || !state.groups.some(group => group.id === id)) {
    state.error = tr("请选择一个可用的智能体或群组。", "Choose an available agent or group."); renderMessages(); return;
  }
  state.busy = true; state.error = ""; state.notice = ""; renderControls();
  try {
    await sendJson("/api/tasks", { prompt, title: prompt.slice(0, 60), ...(kind === "group" ? { groupId: id } : { agentId: id }) });
    if (state.prompt === submitted) { state.prompt = ""; controls.prompt.value = ""; state.composerOpen = false; }
    state.notice = tr("任务已加入队列。", "Task added to the queue.");
    if (state.tab === "archived") state.tab = "overview";
  } catch (error) { state.error = error.message; }
  finally { state.busy = false; invalidateSnapshot(); if (visible()) { render(); scheduleRefresh(); } }
}

function taskActions(task) {
  const key = `task:${task.id}`, actions = [];
  if (task.status === "awaiting") {
    if (canMerge(task)) actions.push(button(tr("合并到当前分支", "Merge"), () => op(task, "merge"), key));
    actions.push(button(tr("查看差异", "Diff"), () => showDiff(task), key));
    if (canMerge(task)) actions.push(task.prUrl ? h("a", { class: "btn small", href: task.prUrl, target: "_blank", rel: "noopener" }, tr("打开 PR", "Open PR")) : button(tr("创建 PR", "Create PR"), () => pr(task), key));
  }
  if (["running", "queued"].includes(task.status)) actions.push(button(tr("停止", "Stop"), () => op(task, "stop"), key, "danger"));
  if (["done", "failed", "stopped", "awaiting"].includes(task.status)) actions.push(button(tr("丢弃", "Discard"), () => op(task, "discard", true), key));
  if (task.runId) actions.push(h("a", { class: "btn small", href: `#runs/${encodeURIComponent(task.runId)}` }, tr("运行记录", "Run")));
  return actions;
}
function taskCard(task) {
  const o = owner(task), run = runOf(task), waits = state.pending.filter(item => item.runId && item.runId === task.runId);
  return h("article", { class: `task-card ${task.status === "awaiting" ? "attn" : ""}`, "data-task-id": task.id },
    h("div", { class: "task-top" }, avatar(task), h("div", { class: "col" }, h("b", {}, task.title), h("span", { class: "muted small" }, `${o.name}${o.role ? ` · ${o.role}` : ""}`)), taskPill(task)),
    h("span", { class: "branch-chip mono" }, `⎇ ${task.branch}`),
    h("span", { class: "small task-progress" }, progressText(task.progress)),
    waits.length ? h("a", { class: "task-ask", href: `#runs/${encodeURIComponent(task.runId)}` }, formatText(tr("{0} 个操作等待批准", "{0} actions need approval"), [waits.length]), " · ", h("code", {}, `${waits[0].toolName} · ${waits[0].summary}`)) : null,
    task.status === "running" ? unknownProgress(task) : null,
    h("div", { class: "task-meta mono" }, h("span", {}, t("usage.tokens", { n: tokens((run?.inputTokens ?? 0) + (run?.outputTokens ?? 0)) }), run ? ` · ${run.costKnown === false ? "—" : usd(run.costUsd)}` : ""), h("span", {}, run ? duration(run.startedAt, run.endedAt) : "—")),
    h("div", { class: "task-actions" }, ...taskActions(task)));
}
function waitingForApproval(task) { return state.pending.some(item => item.runId && item.runId === task.runId); }
function currentProgressText(task) { return waitingForApproval(task) ? tr("等待确认", "Waiting for approval") : progressText(task.progress); }
function unknownProgress(task) {
  return h("div", { class: `bar task-progress-track${waitingForApproval(task) ? " waiting" : ""}`, role: "progressbar", "aria-label": tr("执行进度", "Execution progress"), "aria-valuetext": currentProgressText(task) || tr("进行中，暂无可量化进度", "Running; no measured progress available") }, h("i", { class: "indeterminate" }));
}
function matchesTask(task, attention) {
  const text = `${task.title}\n${task.branch}\n${task.prompt}`.toLocaleLowerCase();
  if (state.query.trim() && !text.includes(state.query.trim().toLocaleLowerCase())) return false;
  if (state.ownerFilter !== "all" && state.ownerFilter !== (task.groupId ? `group:${task.groupId}` : `agent:${task.agentId}`)) return false;
  if (state.statusFilter === "all") return true;
  if (state.statusFilter === "needs") return attention.tasks.some(item => item.task.id === task.id);
  if (state.statusFilter === "done") return completed(task);
  return statusOf(task) === state.statusFilter;
}
function matchesPermission(permission, filteredTasks) {
  const linked = state.tasks.find(task => task.runId && task.runId === permission.runId);
  if (linked) return filteredTasks.some(task => task.id === linked.id);
  if (!["all", "needs"].includes(state.statusFilter)) return false;
  if (state.ownerFilter !== "all" && state.ownerFilter !== `agent:${permission.agentId}`) return false;
  const text = `${permission.title || ""}\n${permission.toolName}\n${permission.summary}\n${permission.agentName || ""}`.toLocaleLowerCase();
  return !state.query.trim() || text.includes(state.query.trim().toLocaleLowerCase());
}
function attentionTask(item) {
  const { task, run, reasons } = item, o = owner(task), failed = reasons.includes("failed"), key = `task:${task.id}`;
  const actions = [];
  if (failed) {
    if (task.runId) actions.push(h("a", { class: "btn small", href: `#runs/${encodeURIComponent(task.runId)}` }, tr("查看日志", "View logs")));
    actions.push(button(repairs.has(task.id) ? tr("查看修复任务", "View repair task") : tr("交给 Burt 修", "Ask Burt to fix"), () => repair(task), `repair:${task.id}`));
    if (task.status === "awaiting") actions.push(button(tr("查看差异", "Diff"), () => showDiff(task), key));
  } else if (reasons.includes("merge")) {
    actions.push(button(tr("查看差异", "Diff"), () => showDiff(task), key));
    if (canMerge(task)) actions.push(button(tr("合并到当前分支", "Merge"), () => op(task, "merge"), key));
    else if (task.runId) actions.push(h("a", { class: "btn small", href: `#runs/${encodeURIComponent(task.runId)}` }, tr("运行记录", "Run")));
  }
  const reason = failed ? translateError(run?.summary || progressText(task.progress)) : progressText(task.progress);
  return attentionRow({ title: task.title, status: taskPill(task), source: `${o.name} · ${task.branch}`, reason: reason || tr("查看运行记录了解详情。", "Open the run for details."), iconName: failed ? "flask" : "git", tone: failed ? "err" : canMerge(task) ? "ok" : "warn", actions });
}
function permissionRow(permission) {
  const a = state.agents.find(agent => agent.id === permission.agentId), key = `permission:${permission.id}`;
  return attentionRow({
    title: permission.title || tr("工具操作需要确认", "Tool action needs approval"), status: statusPill("awaiting"),
    source: `${a ? agentText(a, "name") : permission.agentName || "Burt"} · ${permission.toolName}`,
    reason: `${permission.summary}${permission.reason ? ` · ${reasonText(permission.reason)}` : ""}`, iconName: "shield", tone: "warn",
    actions: [permission.runId ? h("a", { class: "btn small", href: `#runs/${encodeURIComponent(permission.runId)}` }, permission.kind ? tr("处理请求", "Handle request") : tr("查看", "View")) : null,
      !permission.kind ? button(tr("允许一次", "Allow once"), () => answer(permission, "allow"), key) : null, button(tr("拒绝", "Deny"), () => answer(permission, "deny"), key)].filter(Boolean),
  });
}
function progressRow(task) {
  const o = owner(task), run = runOf(task);
  return h("div", { class: "task-progress-row", "data-task-id": task.id },
    h("div", { class: "task-progress-identity" }, avatar(task, 26), h("div", { class: "col" }, taskLink(task), h("span", { class: "muted small" }, `${o.name} · ${task.branch}`))),
    h("div", { class: "task-progress-body" }, unknownProgress(task), h("span", { class: "small" }, currentProgressText(task))),
    h("div", { class: "task-progress-meta muted small" }, h("span", {}, t("usage.tokens", { n: tokens((run?.inputTokens ?? 0) + (run?.outputTokens ?? 0)) })), h("span", {}, run ? `${run.costKnown === false ? "—" : usd(run.costUsd)} · ${duration(run.startedAt, run.endedAt)}` : "—")));
}
function timelineRow(task) {
  const o = owner(task), run = runOf(task);
  return h("div", { class: "task-progress-row task-start-row" },
    h("div", { class: "task-progress-identity" }, avatar(task, 26), h("div", { class: "col" }, taskLink(task), h("span", { class: "muted small" }, o.name))),
    h("div", { class: "col" }, run ? h("time", { datetime: new Date(run.startedAt).toISOString(), class: "mono small" }, formatText(tr("开始于 {0}", "Started at {0}"), [new Date(run.startedAt).toLocaleTimeString(lang(), { hour: "2-digit", minute: "2-digit" })])) : h("span", { class: "muted small" }, tr("开始时间尚未记录", "Start time not recorded")), h("span", { class: "small" }, currentProgressText(task))),
    task.runId ? h("a", { class: "btn small", href: `#runs/${encodeURIComponent(task.runId)}` }, tr("查看时间线", "View timeline")) : taskPill(task));
}
function todayStats() {
  const now = Date.now(), start = new Date(); start.setHours(0, 0, 0, 0);
  const day = start.getTime();
  const finishedAt = task => task.status === "merged" ? task.updatedAt : runOf(task)?.endedAt ?? task.updatedAt;
  const today = state.tasks.filter(task => {
    const run = runOf(task);
    return task.createdAt >= day || (run && run.startedAt <= now && (run.endedAt === null ? run.live === true : run.endedAt >= day)) || (completed(task) && finishedAt(task) >= day);
  });
  const done = today.filter(task => completed(task) && finishedAt(task) >= day).length;
  const cap = Number(state.budget.dailyUsd) || 0;
  const budgetHint = cap ? formatText(tr("预算 {0} · 剩余 {1}", "Budget {0} · {1} remaining"), [usd(cap), state.costKnown === false ? "—" : usd(Math.max(0, cap - state.spentToday))]) : tr("未设置每日预算", "No daily budget set");
  return section(tr("今天", "Today"), null, "#settings/budget",
    h("div", { class: "stat-grid" }, statCard(tr("完成", "Completed"), `${done} / ${today.length}`, tr("今日创建、运行或完成的任务", "Tasks created, run or completed today"), today.length ? done / today.length : null), statCard(tr("花费", "Cost"), state.costKnown === false ? "—" : usd(state.spentToday), budgetHint, cap && state.costKnown !== false ? state.spentToday / cap : null)));
}
function recentRow(task, position) {
  const o = owner(task);
  return h("div", { class: "console-recent-row" }, avatar(task, 28), h("div", { class: "col" }, taskLink(task), h("span", { class: "muted small" }, `${o.name} · ${task.status === "queued" ? progressText(task.progress) : ago(task.updatedAt)}`)), task.status === "queued" ? h("span", { class: "spill muted" }, formatText(tr("排第 {0}", "Queue #{0}"), [position])) : taskPill(task));
}
function overview(tasks, attention) {
  const taskRows = attention.tasks.filter(item => tasks.some(task => task.id === item.task.id) && item.reasons.some(reason => reason !== "permission"));
  const permissions = attention.permissions.filter(permission => matchesPermission(permission, tasks));
  const running = tasks.filter(task => task.status === "running").sort((a, b) => a.createdAt - b.createdAt);
  const allQueued = state.tasks.filter(task => task.status === "queued").sort((a, b) => a.createdAt - b.createdAt);
  const queued = allQueued.filter(task => tasks.some(t => t.id === task.id));
  const recent = tasks.filter(completed).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 4);
  const drafts = state.drafts.map(draft => attentionRow({
    title: tr("GitHub 评论草稿", "GitHub comment draft"), source: `${draft.repository} #${draft.number}`,
    iconName: "shield", tone: "warn",
    actions: [h("a", { class: "btn small", href: `#runs/${encodeURIComponent(draft.runId)}` }, tr("审阅草稿", "Review draft"))],
  }));
  const attentionCount = taskRows.length + permissions.length + drafts.length;
  const runningControls = segmentTabs([["progress", tr("进度", "Progress")], ["timeline", tr("时间线", "Timeline")]], state.progressTab, value => { state.progressTab = value; renderBody(); }, tr("任务进度视图", "Task progress view"));
  const runningCard = section(tr("进行中", "Running"), running.length, null,
    ...(running.length ? running.map(state.progressTab === "progress" ? progressRow : timelineRow) : [noItems(tr("当前没有进行中的任务", "No tasks are running"))]),
    h("div", { class: "console-footer row wrap" }, statusLegend(), h("span", { class: "spacer" }), h("span", { class: "muted small" }, formatText(tr("{0} 个进行中 · 今日 {1}", "{0} running · {1} today"), [state.tasks.filter(task => task.status === "running").length, t("usage.tokens", { n: tokens(state.usageToday) })]))));
  runningCard.querySelector(".console-card-head").append(runningControls);
  return h("div", { class: "console-layout tasks-console" },
    h("div", { class: "console-main" },
      section(tr("需要你处理", "Needs your attention"), attentionCount, null, ...(attentionCount ? [...taskRows.map(attentionTask), ...permissions.map(permissionRow), ...drafts] : [noItems(tr("暂时没有需要处理的事项", "Nothing needs your attention"), tr("待合并、失败或请求批准的任务会显示在这里。", "Tasks awaiting merge, failed tasks and approval requests appear here."))])),
      runningCard),
    h("aside", { class: "console-side" }, todayStats(),
      section(tr("排队与最近完成", "Queued and recently completed"), queued.length + recent.length, "#tasks/list",
        ...queued.slice(0, 4).map(task => recentRow(task, allQueued.findIndex(item => item.id === task.id) + 1)), ...recent.map(task => recentRow(task)),
        !queued.length && !recent.length ? noItems(tr("暂无排队或已完成任务", "No queued or completed tasks")) : null,
        h("p", { class: "muted small" }, tr("完成后先查看差异和运行记录，再决定是否合并。", "Review the diff and run record before deciding whether to merge.")))));
}
function renderBody() {
  if (controls.body) { controls.body.setAttribute("role", "tabpanel"); controls.body.setAttribute("aria-labelledby", `task-board-tab-${state.tab}`); }
  if (!mounted || !visible()) return;
  const target = controls.body;
  if (!state.loaded) { fill(target, noItems(tr("正在加载任务…", "Loading tasks…"))); return; }
  const attention = attentionItems(state.tasks, state.pending, Object.values(state.runs));
  const tasks = state.tasks.filter(task => matchesTask(task, attention));
  if (state.tab === "archived") {
    fill(target, noItems(tr("尚未提供任务归档", "Task archiving is not available yet"), tr("已完成和已停止的任务保留在看板与列表中。丢弃会移除任务工作副本和分支，不用于归档。", "Completed and stopped tasks stay in Board and List. Discard removes a task's working copy and branch; it is not archiving.")));
  } else if (state.tab === "overview") fill(target, overview(tasks, attention));
  else if (!tasks.length) fill(target, noItems(state.tasks.length ? tr("没有匹配的任务", "No matching tasks") : tr("还没有任务", "No tasks yet"), state.tasks.length ? tr("调整搜索或筛选条件。", "Adjust the search or filters.") : tr("点击「新任务」描述目标，再交给智能体或群组。", "Click New task, describe a goal and assign an agent or group.")));
  else if (state.tab === "list") fill(target, h("div", { class: "task-list" }, ...tasks.map(taskCard)));
  else fill(target, h("div", { class: "board" }, ...COLS.map(([key, zh, en, statuses]) => {
    const items = tasks.filter(task => statuses.includes(statusOf(task)));
    return h("section", { class: "col-lane", "aria-label": tr(zh, en) }, h("div", { class: "lane-head" }, h("span", { class: `lane-dot ${key}` }), h("b", {}, tr(zh, en)), h("span", { class: "muted small" }, String(items.length))), ...items.map(taskCard));
  })));
}
function renderMessages() {
  if (!mounted || !visible()) return;
  fill(controls.messages,
    state.error ? h("div", { class: "status err", role: "alert" }, state.error) : null,
    state.loadError ? h("div", { class: "status err row wrap", role: "alert" }, h("span", {}, state.loadError), button(tr("重试", "Retry"), () => { state.loadError = ""; scheduleRefresh(); renderMessages(); })) : null,
    state.notice ? h("div", { class: "status ok", role: "status" }, state.notice) : null);
}
function updateOptions(select, options, value) {
  const signature = JSON.stringify([options, value]);
  if (select.dataset.options === signature || document.activeElement === select) return;
  const all = options.some(([id]) => id === value) ? options : [...options, [value, tr("当前选择不可用", "Selected assignee is unavailable"), true]];
  select.replaceChildren(...all.map(([id, label, disabled]) => h("option", { value: id, selected: id === value, disabled }, label)));
  select.dataset.options = signature;
}
function ownerOptions() {
  return [...state.agents.filter(agent => agent.enabled).map(agent => [`agent:${agent.id}`, `${agentText(agent, "name")} · ${agentText(agent, "role")}`]), ...state.groups.map(group => [`group:${group.id}`, `${tr("群组", "Group")} · ${group.name}`])];
}
function renderControls() {
  if (!mounted || !visible()) return;
  controls.parallel.textContent = state.loaded ? formatText(tr("并行 {0} / {1}", "Parallel {0} / {1}"), [state.tasks.filter(task => task.status === "running").length, state.concurrency]) : tr("正在连接…", "Connecting…");
  controls.composer.hidden = !state.composerOpen; controls.filters.hidden = !state.filtersOpen;
  controls.newTask.setAttribute("aria-expanded", String(state.composerOpen));
  controls.newTask.classList.toggle("primary", !state.composerOpen);
  controls.filter.setAttribute("aria-expanded", String(state.filtersOpen));
  controls.start.disabled = state.busy; controls.start.textContent = state.busy ? tr("正在创建…", "Creating…") : tr("开始", "Start");
  updateOptions(controls.assignee, ownerOptions(), state.assignee);
  updateOptions(controls.ownerFilter, [["all", tr("所有智能体和群组", "All agents and groups")], ...ownerOptions()], state.ownerFilter);
  const tabOptions = [["overview", tr("总览", "Overview")], ["board", tr("看板", "Board")], ["list", tr("列表", "List")], ["archived", tr("已归档", "Archived")]];
  fill(controls.tabs, segmentTabs(tabOptions, state.tab, value => { state.tab = value; renderControls(); renderBody(); }, tr("任务视图", "Task view"), "task-board"));
  fill(controls.avatars, ...state.agents.filter(agent => agent.enabled).slice(0, 5).map(agent => h("button", {
    type: "button", class: "console-avatar-button", title: agentText(agent, "name"), "aria-label": formatText(tr("筛选 {0} 的任务", "Filter tasks for {0}"), [agentText(agent, "name")]), "aria-pressed": String(state.ownerFilter === `agent:${agent.id}`),
    onclick: () => { state.ownerFilter = state.ownerFilter === `agent:${agent.id}` ? "all" : `agent:${agent.id}`; state.filtersOpen = state.ownerFilter !== "all"; renderControls(); renderBody(); },
  }, agentAvatar(agent, 28))));
}
function mount() {
  const focused = root().contains(document.activeElement) ? document.activeElement.id : "";
  const selection = focused && typeof document.activeElement.selectionStart === "number" ? [document.activeElement.selectionStart, document.activeElement.selectionEnd] : null;
  controls = {};
  controls.parallel = h("span", { class: "console-parallel chip", id: "task-parallel" });
  controls.search = h("input", { type: "search", class: "input", id: "task-search", value: state.query, placeholder: tr("搜索任务或分支", "Search tasks or branches"), "aria-label": tr("搜索任务", "Search tasks"), oninput: event => { state.query = event.target.value; renderBody(); } });
  controls.avatars = h("div", { class: "console-avatars", "aria-label": tr("智能体筛选", "Agent filters") });
  controls.filter = h("button", { type: "button", class: "btn console-filter", "aria-controls": "task-filters", "aria-expanded": String(state.filtersOpen), onclick: () => { state.filtersOpen = !state.filtersOpen; renderControls(); } }, icon(icons.filter, 16), tr("筛选", "Filters"));
  controls.newTask = h("button", { type: "button", class: "btn primary", id: "task-new", "aria-controls": "task-composer", "aria-expanded": String(state.composerOpen), onclick: () => { state.composerOpen = !state.composerOpen; renderControls(); if (state.composerOpen) controls.prompt.focus(); } }, icon(icons.plus, 16), tr("新任务", "New task"));
  controls.tabs = h("div", { class: "console-tab-control" });
  controls.prompt = h("input", { class: "input", id: "task-prompt", value: state.prompt, maxlength: 20000, placeholder: tr("描述一个新任务，比如：给设置页补英文翻译", "Describe a new task, e.g. add English strings to the settings page"), "aria-label": tr("任务描述", "Task description"), oninput: event => { state.prompt = event.target.value; }, onkeydown: event => { if (event.key === "Enter" && !event.isComposing) { event.preventDefault(); void create(); } } });
  controls.assignee = h("select", { class: "input assignee", id: "task-assignee", "aria-label": tr("交给谁", "Assign to"), onchange: event => { state.assignee = event.target.value; } });
  controls.assignee.addEventListener("blur", renderControls);
  controls.start = h("button", { type: "button", class: "btn primary", id: "task-start", onclick: create }, tr("开始", "Start"));
  controls.composer = h("div", { class: "composer-bar task-composer", id: "task-composer", hidden: !state.composerOpen }, controls.prompt, controls.assignee, h("span", { class: "muted small" }, tr("分支：自动新建", "Branch: new")), controls.start);
  controls.statusFilter = h("select", { class: "input", "aria-label": tr("任务状态", "Task status"), onchange: event => { state.statusFilter = event.target.value; renderBody(); } },
    ...[["all", tr("全部状态", "All statuses")], ["needs", tr("需要处理", "Needs attention")], ["running", tr("进行中", "Running")], ["queued", tr("排队中", "Queued")], ["done", tr("已完成", "Done")], ["failed", tr("失败", "Failed")], ["stopped", tr("已停止", "Stopped")]].map(([value, label]) => h("option", { value, selected: value === state.statusFilter }, label)));
  controls.ownerFilter = h("select", { class: "input", "aria-label": tr("执行者", "Assignee"), onchange: event => { state.ownerFilter = event.target.value; renderControls(); renderBody(); } });
  controls.ownerFilter.addEventListener("blur", renderControls);
  controls.filters = h("div", { class: "console-filter-panel row wrap", id: "task-filters", hidden: !state.filtersOpen }, controls.statusFilter, controls.ownerFilter, button(tr("清除筛选", "Clear filters"), () => { state.query = ""; state.statusFilter = "all"; state.ownerFilter = "all"; controls.search.value = ""; controls.statusFilter.value = "all"; renderControls(); renderBody(); }));
  controls.messages = h("div", { id: "task-error", class: "console-messages" });
  controls.body = h("div", { id: "task-board", class: "task-console-body" });
  root().classList.add("task-console-page");
  fill(root(), h("header", { class: "console-head" },
    h("div", { class: "col" }, h("div", { class: "console-crumb" }, h("a", { href: "#workspace" }, meta.workspace || tr("工作区", "Workspace")), " / ", tr("任务", "Tasks")), h("div", { class: "row wrap" }, h("h1", { class: "console-title" }, tr("任务", "Tasks")), controls.parallel)),
    h("div", { class: "console-head-actions" }, h("label", { class: "console-search" }, icon(icons.search, 17), controls.search), controls.avatars, controls.filter, controls.newTask)),
    h("div", { class: "console-tabs row wrap" }, controls.tabs, h("span", { class: "spacer" }), h("span", { class: "muted small console-description" }, tr("每个任务一个智能体（或群组）、一个独立分支，各干各的；做完交回给你确认。", "Each task gets one agent (or group) and its own branch; finished work comes back to you."))),
    controls.filters, controls.composer, controls.messages, controls.body);
  mounted = true;
  if (focused) { const target = document.getElementById(focused); target?.focus(); if (selection && target?.setSelectionRange) target.setSelectionRange(...selection); }
}
function render() { if (!visible()) return; if (!mounted || !document.getElementById("task-board")) mount(); renderControls(); renderMessages(); renderBody(); }

document.addEventListener("burt:lang", () => { mounted = false; if (visible()) render(); });
document.addEventListener("visibilitychange", () => { if (!active) return; if (document.hidden) suspend(); else resume(); });
registerView("tasks", {
  init(value) { meta = value || {}; },
  show(sub) { active = true; if (["overview", "board", "list", "archived"].includes(sub)) state.tab = sub; render(); resume(); },
  hide() { active = false; suspend(); },
});
