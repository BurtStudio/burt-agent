import { agentText } from "./agent-labels.js";
import { getJson, sendJson, h } from "./api.js";
import { t, tr, formatText } from "./i18n.js";
import { registerView } from "./views.js";
import { listenWorkspaceEvents } from "./workspace-events.js";
import { timeline, diffFiles } from "./console-data.js";
import { approvalFacts, approvalToolName } from "./approval-data.js";
import { updateRunRequests } from "./run-requests.js";
import {
  agentAvatar, statusPill, tokens, duration, ago, eventRow, eventErrorText, emptyState, fill, usd, openTaskPr, reasonText,
  cardHeader, segmentTabs, statCard, attentionRow, statusLegend, previewCheckBody,
} from "./ui.js";

const root = () => document.getElementById("view-runs");
const activeRun = run => run && run.live !== false && run.endedAt == null && (run.status === "running" || run.status === "awaiting");
let runs = [], agents = {}, groups = {}, pending = [], commentDrafts = [], pricing = { budget: {} };
let selected = null, detail = null, task = null, files = null, diff = "", filesError = "", filesUnavailable = false;
let tab = "timeline", filter = "all", showAllRecent = false, focusedMember = null, focusPending = false, focusedEvent = null;
let active = false, stopEvents = null, refreshTimer = null, clockTimer = null;
let listTicket = 0, detailTicket = 0, refreshRunning = false;
const FULL_REFRESH = { runs: true, agents: true, groups: true, inbox: true, pricing: true, detail: true, task: true };
let queuedRefresh = {};
let listController = null, detailController = null;
let error = "", replay = null;
const busy = new Set(), repairs = new Map();
const visible = () => active && !document.hidden && root() && !root().hidden;
const kindLabel = kind => ({ chat: tr("对话", "Chat"), task: tr("任务", "Task"), group: tr("群组", "Group") })[kind] || kind;

function stopReplay() { if (replay?.timer) clearInterval(replay.timer); replay = null; }
function selectedEvents() { return replay ? detail.events.slice(0, replay.i) : detail.events; }
function displayedRun() {
  if (!replay) return detail.run;
  const end = detail.events[Math.max(0, replay.i - 1)]?.at ?? detail.run.startedAt;
  return { ...detail.run, endedAt: end, status: replay.i >= detail.events.length ? detail.run.status : "running" };
}
function tickReplay() {
  if (!visible() || !replay || !detail) return;
  replay.i = Math.min(detail.events.length, replay.i + 1);
  if (replay.i >= detail.events.length) { clearInterval(replay.timer); replay.timer = null; }
  render();
}
function playReplay() {
  if (!detail?.events.length || !visible()) return;
  if (!replay) replay = { i: 0, timer: null, speed: 1 };
  if (replay.i >= detail.events.length) replay.i = 0;
  clearInterval(replay.timer);
  replay.timer = setInterval(tickReplay, 700 / replay.speed);
  render();
}
function pauseReplay() { if (replay?.timer) { clearInterval(replay.timer); replay.timer = null; } render(); }

function totals(run, events) {
  const byAgent = {};
  let input = 0, output = 0, cost = 0, costKnown = false;
  for (const event of events) if (event.type === "usage") {
    const row = byAgent[event.agentId] ??= { input: 0, output: 0, cost: 0, costKnown: false, unpriced: false };
    const i = (Number(event.data?.input) || 0) + (Number(event.data?.cacheRead) || 0) + (Number(event.data?.cacheWrite) || 0), o = Number(event.data?.output) || 0;
    row.input += i; row.output += o; input += i; output += o;
    if (typeof event.data?.cost === "number" && Number.isFinite(event.data.cost)) {
      row.cost += event.data.cost; row.costKnown = true; cost += event.data.cost; costKnown = true;
    } else row.unpriced = true;
  }
  if (!replay) {
    input = Math.max(input, Number(run.inputTokens) || 0); output = Math.max(output, Number(run.outputTokens) || 0);
    if (run.costUsd > 0) { cost = Math.max(cost, run.costUsd); costKnown = true; }
  }
  for (const row of Object.values(byAgent)) if (row.unpriced) row.costKnown = false;
  if (run.costKnown === false || Object.values(byAgent).some(row => row.unpriced)) costKnown = false;
  const externalUnknown = events.some(event => event.data?.usageUnknown === true);
  return { input, output, cost, costKnown, byAgent, externalUnknown };
}
function markerTime(marker) { return marker.at; }
function markerKind(marker) { return marker.kind; }
function runStatusPill(run) {
  if (run.live === false && run.endedAt == null && ["running", "awaiting"].includes(run.status)) return h("span", { class: "spill muted" }, tr("已中断", "Interrupted"));
  return statusPill(run.status);
}
function runDuration(run, events = []) {
  if (Number.isFinite(run.endedAt)) return duration(run.startedAt, run.endedAt);
  if (activeRun(run)) return duration(run.startedAt);
  if (!events.length) return "—";
  const end = events.reduce((latest, event) => Number.isFinite(event.at) ? Math.max(latest, event.at) : latest, run.startedAt);
  return duration(run.startedAt, end);
}
function failureEvents(events) {
  return events.filter(e => e.type === "error" || (e.type === "tool" && (e.data?.ok === false || (Number.isInteger(e.data?.exitCode) && e.data.exitCode !== 0))));
}

async function loadList(needs) {
  if (!visible()) return false;
  const paths = {
    runs: "/api/runs?limit=200", agents: "/api/agents", groups: "/api/groups", inbox: "/api/inbox", pricing: "/api/pricing",
  };
  const wanted = Object.entries(paths).filter(([key]) => needs[key]);
  if (!wanted.length) return true;
  listController?.abort();
  const controller = new AbortController(); listController = controller;
  const { signal } = controller, ticket = ++listTicket;
  try {
    const results = await Promise.all(wanted.map(async ([key, path]) => [key, await getJson(path, { signal })]));
    if (signal.aborted || ticket !== listTicket || !visible()) return false;
    const snapshot = Object.fromEntries(results);
    if (snapshot.runs) {
      runs = snapshot.runs.runs;
      const currentRun = runs.find(run => run.id === selected);
      if (currentRun && detail?.run.id === selected) detail = { ...detail, run: currentRun };
    }
    if (snapshot.agents) agents = Object.fromEntries(snapshot.agents.agents.map(item => [item.id, item]));
    if (snapshot.groups) groups = Object.fromEntries(snapshot.groups.groups.map(item => [item.id, item]));
    if (snapshot.inbox) {
      pending = snapshot.inbox.pending;
      commentDrafts = (snapshot.inbox.drafts || []).filter(item => item.status === "draft" || item.status === "approved");
    }
    if (snapshot.pricing) pricing = snapshot.pricing;
    if (!selected && runs.length) selected = runs[0].id;
    return true;
  } finally {
    controller.abort();
    if (listController === controller) listController = null;
  }
}
async function loadDetail({ task: refreshTask = false } = {}) {
  const id = selected;
  if (!id || !visible()) return;
  detailController?.abort();
  const controller = new AbortController(); detailController = controller;
  const { signal } = controller, ticket = ++detailTicket;
  const current = () => !signal.aborted && ticket === detailTicket && id === selected && visible();
  try {
    // History is complete after the first load and only grows from this cursor.
    // Global run_event messages carry invalidations, never a second event stream.
    const previousEvents = detail?.run.id === id ? detail.events : [];
    const collected = new Map(previousEvents.map(event => [event.seq, event]));
    let after = previousEvents.at(-1)?.seq || 0, nextRun = null;
    for (;;) {
      if (!current()) return;
      const page = await getJson("/api/runs/" + encodeURIComponent(id) + "?after=" + after, { signal });
      if (!current()) return;
      if (!page.run || page.run.id !== id || !Array.isArray(page.events)) throw new Error(tr("运行记录响应无效", "Invalid run response"));
      nextRun = page.run;
      for (const event of page.events) if (Number.isSafeInteger(event.seq)) collected.set(event.seq, event);
      if (!page.hasMore) break;
      if (!Number.isSafeInteger(page.nextAfter) || page.nextAfter <= after || !page.events.length) throw new Error(tr("运行事件分页未前进", "Run event pagination did not advance"));
      after = page.nextAfter;
    }
    if (!current()) return;
    detail = { run: nextRun, events: [...collected.values()].sort((a, b) => a.seq - b.seq) };
    // The latest page includes current status, live flag and aggregate usage.
    runs = runs.map(run => run.id === id ? nextRun : run);
    if (replay) replay.i = Math.min(replay.i, detail.events.length);
    if (nextRun.kind === "task" && (refreshTask || !task || task.id !== nextRun.refId)) {
      const [taskResult, diffResult] = await Promise.allSettled([
        getJson("/api/tasks/" + encodeURIComponent(nextRun.refId), { signal }),
        getJson("/api/tasks/" + encodeURIComponent(nextRun.refId) + "/diff", { signal }),
      ]);
      if (!current()) return;
      task = taskResult.status === "fulfilled" ? taskResult.value.task : null;
      if (diffResult.status === "fulfilled") {
        filesUnavailable = diffResult.value.available === false;
        diff = filesUnavailable ? "" : diffResult.value.diff || "";
        files = filesUnavailable ? null : diffFiles(diff);
        filesError = "";
      } else {
        diff = ""; files = null; filesUnavailable = false;
        filesError = diffResult.reason?.message || tr("无法读取改动", "Could not load changes");
      }
    } else if (nextRun.kind !== "task") {
      task = null; files = null; diff = ""; filesError = ""; filesUnavailable = false;
    }
  } finally {
    controller.abort();
    if (detailController === controller) detailController = null;
  }
}
async function refresh() {
  if (!visible() || refreshRunning) return;
  const needs = queuedRefresh; queuedRefresh = {};
  if (!Object.keys(needs).length) return;
  refreshRunning = true;
  try {
    if (await loadList(needs)) {
      if (selected && (needs.detail || needs.task || detail?.run.id !== selected)) await loadDetail(needs);
      error = ""; render();
    }
  } catch (e) { if (e.name !== "AbortError" && visible()) { error = e.message; render(); } }
  finally {
    refreshRunning = false;
    if (Object.keys(queuedRefresh).length && visible()) scheduleRefresh(0, {});
  }
}
function scheduleRefresh(delay = 100, needs = FULL_REFRESH) {
  if (!visible()) return;
  for (const [key, wanted] of Object.entries(needs)) if (wanted) queuedRefresh[key] = true;
  if (refreshRunning || refreshTimer || !Object.keys(queuedRefresh).length) return;
  refreshTimer = setTimeout(() => { refreshTimer = null; if (visible()) void refresh(); }, delay);
}
function onWorkspaceEvent(event) {
  if (event.type === "pause") { pauseConnections(); return; }
  if (!visible()) return;
  if (event.type === "resync") { scheduleRefresh(); return; }
  const relevant = !event.runId || event.runId === selected;
  if (event.type === "run_event") {
    const permission = event.eventType === "permission_request" || event.eventType === "permission_resolved";
    const summary = ["usage", "agent_start", "agent_end", "error"].includes(event.eventType) || permission;
    scheduleRefresh(100, {
      runs: summary, inbox: permission, detail: relevant,
      task: relevant && ["tool", "agent_end", "error", "checkpoint", "rollback"].includes(event.eventType),
    });
    return;
  }
  if (event.type !== "activity") return;
  if (event.reason === "agents") scheduleRefresh(100, { agents: true });
  else if (event.reason === "groups") scheduleRefresh(100, { groups: true });
  else if (event.reason === "budget" || event.reason === "pricing") scheduleRefresh(100, { pricing: true });
  else scheduleRefresh(100, {
    runs: true, inbox: event.reason === "permission" || event.reason === "channels", detail: relevant,
    task: relevant && ["tasks", "run", "member"].includes(event.reason),
  });
}
function openRun(id) {
  if (selected !== id) {
    stopReplay(); detailController?.abort(); detailController = null; detailTicket++; selected = id; detail = null; task = null; files = null; diff = ""; filesError = ""; filesUnavailable = false; focusedEvent = null; error = "";
  }
  render(); scheduleRefresh(0);
}
function showEvents(seq = null) { tab = "events"; filter = "all"; focusedEvent = seq; render(); }

async function perform(key, action) {
  if (busy.has(key)) return;
  busy.add(key); error = ""; render();
  try { await action(); }
  catch (e) { error = e.message; }
  finally { busy.delete(key); if (visible()) { render(); scheduleRefresh(0); } }
}
async function answerPermission(request, decision, scope = "once") {
  await perform("permission:" + request.id, () => sendJson("/api/permissions/" + encodeURIComponent(request.id), { decision, scope }));
}
async function rollBack(sha) {
  const currentTask = task, runId = detail?.run.id;
  if (!currentTask || !runId) return;
  if (!window.confirm(formatText(tr("把任务的工作副本回退到 {0}？之后的改动会丢弃。", "Reset the task's working copy to {0}? Later changes are discarded."), [sha.slice(0, 7)]))) return;
  await perform("rollback:" + runId, () => sendJson("/api/tasks/" + encodeURIComponent(currentTask.id) + "/rollback", { sha }));
}
function originalPrompt() {
  if (task?.prompt) return task.prompt;
  return detail?.events.find(e => e.agentId === "user" && e.type === "message")?.text || "";
}
async function repairFailure(event) {
  const run = detail?.run, prompt = originalPrompt();
  if (!run || !prompt) return;
  const key = run.id + ":" + event.seq;
  if (repairs.has(key)) { location.hash = "#tasks"; return; }
  await perform("repair:" + key, async () => {
    const result = await sendJson("/api/tasks", {
      agentId: "burt",
      title: formatText(tr("修复：{0}", "Fix: {0}"), [run.title]).slice(0, 120),
      prompt: tr("请调查并修复以下失败，保留原任务目标；修改后运行相关测试。", "Investigate and fix this failure while preserving the original task goal; run the relevant tests after changes.")
        + "\n\n" + tr("原始任务：", "Original task:") + "\n" + prompt
        + "\n\n" + tr("记录到的失败：", "Recorded failure:") + "\n" + event.text
        + "\n\n" + tr("来源运行：", "Source run:") + " " + run.id + " #" + event.seq,
    });
    repairs.set(key, result.task.id);
  });
}
function exportTrace() {
  if (!detail) return;
  const url = URL.createObjectURL(new Blob([JSON.stringify(detail, null, 2)], { type: "application/json" }));
  const anchor = h("a", { href: url, download: "burt-run-" + detail.run.id + ".json" });
  document.body.append(anchor); anchor.click(); anchor.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function button(label, action, options = {}) { return h("button", { type: "button", class: "btn", onclick: action, ...options }, label); }
function card(title, body, count = null, href = null, cls = "") {
  return h("section", { class: "console-card " + cls }, cardHeader(title, count, href), ...body);
}
function sourceLabel(run) {
  const group = run.kind === "group" ? groups[run.refId] : task?.groupId ? groups[task.groupId] : null;
  return group?.name || kindLabel(run.kind);
}

function replayBar() {
  if (!replay) return null;
  return h("section", { class: "console-card replay-bar" },
    h("div", { class: "row wrap" },
      button(replay.timer ? tr("暂停", "Pause") : replay.i >= detail.events.length ? tr("重新播放", "Replay again") : tr("播放", "Play"), replay.timer ? pauseReplay : playReplay),
      button(tr("下一步", "Step"), () => { pauseReplay(); tickReplay(); }, { disabled: replay.i >= detail.events.length }),
      segmentTabs([[1, "1×"], [4, "4×"]], replay.speed, speed => { const wasPlaying = !!replay.timer; replay.speed = speed; if (wasPlaying) playReplay(); else render(); }, tr("回放速度", "Replay speed")),
      h("span", { class: "mono muted small" }, replay.i + " / " + detail.events.length), h("span", { class: "spacer" }),
      button(tr("退出回放", "Exit replay"), () => { stopReplay(); render(); })),
    h("div", { class: "bar" }, h("i", { style: "width:" + (replay.i / Math.max(1, detail.events.length) * 100) + "%" })),
    h("p", { class: "muted small" }, tr("回放使用录制下来的事件，不会重新调用模型，也不花钱。", "Replay uses the recorded events; it does not call the model again and costs nothing.")));
}
function header(run, events) {
  const ids = [...new Set(events.map(e => e.agentId).filter(id => agents[id]))];
  const canPr = task && run.kind === "task" && detail.run.status === "done" && files?.length;
  return h("header", { class: "console-head" },
    h("div", { class: "console-title" }, h("span", { class: "muted small" }, tr("运行记录", "Runs") + " / " + sourceLabel(run)),
      h("div", { class: "row wrap" }, h("h1", {}, run.title), runStatusPill(run))),
    h("div", { class: "console-head-actions row wrap" },
      h("div", { class: "console-avatars", "aria-label": tr("参与成员", "Participants") }, ...ids.map(id => h("span", { title: agentText(agents[id], "name") }, agentAvatar(agents[id], 28)))),
      button(tr("导出 trace", "Export trace"), exportTrace),
      !replay && events.length ? button(tr("回放", "Replay"), playReplay) : null,
      activeRun(detail.run) && !replay ? button(tr("停止", "Stop"), () => perform("stop:" + run.id, () => sendJson("/api/runs/" + encodeURIComponent(run.id) + "/stop", {})), { class: "btn danger", disabled: busy.has("stop:" + run.id) }) : null,
      task ? h("a", { class: "btn", href: "#tasks" }, tr("查看任务", "Open task")) : null,
      run.kind === "group" ? h("a", { class: "btn", href: "#workspace/" + run.id }, tr("在工作台查看", "Open in workspace")) : null,
      canPr ? button(tr("创建 PR", "Create PR"), () => perform("pr:" + task.id, () => openTaskPr(task)), { class: "btn primary", disabled: busy.has("pr:" + task.id) }) : null));
}
function viewTimeline(run, events) {
  // A replay cutoff is an observed point within a live execution, not an
  // interrupted process. The frozen replay time keeps the cursor deterministic.
  const partialReplay = replay && replay.i < detail.events.length;
  return timeline(partialReplay ? { ...run, endedAt: null, live: true } : run, events, replay ? run.endedAt : Date.now());
}
function timelineCard(run, events) {
  const model = viewTimeline(run, events);
  const start = model.start, span = Math.max(1, model.duration || model.end - start);
  const position = at => Math.max(0, Math.min(100, (at - start) / span * 100));
  const labelFor = segment => segment.kind === "wait" ? tr("等待确认", "Waiting for approval") : segment.open ? tr("进行中", "Running") : tr("执行记录", "Recorded work");
  const rows = model.lanes.map(lane => {
    const agent = agents[lane.agentId];
    const work = lane.segments.map(segment => {
      const successful = segment.kind === "work" && !segment.open && !segment.incomplete && segment.outcome === "done";
      const tone = segment.kind === "wait" ? "wait" : segment.open ? "running" : successful ? "done" : "recorded";
      const label = successful ? tr("完成", "Done") : segment.incomplete ? tr("结束状态未知", "End state unknown") : labelFor(segment);
      const left = position(segment.start), right = position(segment.end);
      return h("span", { class: "timeline-segment " + tone, style: "left:" + left + "%;width:" + Math.max(0.2, right - left) + "%",
        title: label + " · " + duration(segment.start, segment.end) }, label);
    });
    const marks = (lane.markers || []).filter(m => markerKind(m) !== "checkpoint").map(marker => {
      const ev = marker, seq = marker.seq, kind = markerKind(marker);
      const label = kind === "test-failed" ? tr("测试失败", "Test failed") : tr("错误", "Error");
      return button(label, () => showEvents(seq), { class: "timeline-marker danger", "data-time-position": position(markerTime(marker)), style: "left:" + position(markerTime(marker)) + "%", title: eventErrorText(ev) || label, "aria-label": label + ": " + (eventErrorText(ev) || "") });
    });
    return h("div", { class: "timeline-row lane" + (lane.agentId === focusedMember ? " focused-lane" : ""), "data-lane-agent": lane.agentId, tabindex: "-1" },
      h("div", { class: "timeline-member" }, agentAvatar(agent, 28), h("div", { class: "col" }, h("b", {}, agent ? agentText(agent, "name") : lane.agentId), h("span", { class: "muted small" }, agent ? agentText(agent, "role") : ""))),
      h("div", { class: "timeline-track" }, ...work, ...marks));
  });
  const checkpoints = (model.markers || []).filter(m => markerKind(m) === "checkpoint");
  const checkpointNodes = checkpoints.map((marker, index) => {
    const ev = marker, sha = marker.sha, label = formatText(tr("检查点 #{0}", "Checkpoint #{0}"), [index + 1]);
    return button(label, () => sha && task ? rollBack(sha) : showEvents(marker.seq ?? ev.seq), { class: "timeline-checkpoint", "data-time-position": position(markerTime(marker)), style: "left:" + position(markerTime(marker)) + "%", title: sha || label });
  });
  const checks = events.filter(event => event.type === "preview_check");
  const nowLabel = replay ? tr("回放", "Replay") : tr("现在", "Now");
  return card(tr("时间线", "Timeline"), [
    h("div", { class: "timeline" },
      h("div", { class: "timeline-scale" }, h("span", { class: "muted small" }, tr("成员", "Members")), h("div", { class: "timeline-axis" },
        ...[0, 0.25, 0.5, 0.75, 1].map(r => h("span", { style: "left:" + r * 100 + "%" }, span < 5000 ? `${(span * r / 1000).toFixed(span < 1000 ? 2 : 1)}s` : duration(start, start + span * r))))),
      h("div", { class: "timeline-body" }, ...(rows.length ? rows : [emptyState(tr("尚无执行记录", "No recorded execution yet"), tr("成员开始后，时间线会显示真实执行与等待区间。", "The timeline shows recorded work and waiting intervals once a member starts."))]),
        rows.length && model.live ? h("div", { class: "timeline-now-wrap" }, h("div", { class: "timeline-now", style: "left:" + position(model.end) + "%" }, h("span", { class: "timeline-now-label" }, nowLabel + " · " + duration(start, model.end)))) : null),
      checkpoints.length ? h("div", { class: "timeline-checkpoints" }, h("span", { class: "muted small" }, tr("检查点", "Checkpoints")), h("div", { class: "timeline-checkpoint-track" }, ...checkpointNodes)) : null),
    model.planned.length ? h("div", { class: "timeline-plan col gap" }, h("span", { class: "muted small" }, tr("后续计划（无预计时长）", "Remaining plan (no estimated durations)")),
      ...model.planned.map(step => h("div", { class: "row small" }, statusPill(step.status === "running" ? "running" : "queued"), h("span", {}, step.title), h("span", { class: "muted" }, agents[step.agentId] ? agentText(agents[step.agentId], "name") : step.agentId)))) : null,
    checks.length ? h("section", { class: "preview-check-history", "aria-label": tr("界面自查", "Preview check") },
      h("h3", {}, tr("界面自查", "Preview check")),
      ...checks.map(event => h("article", { class: "preview-check-entry", "data-event-seq": String(event.seq), tabindex: "-1" },
        h("div", { class: "row wrap small" }, h("span", { class: "mono muted" }, duration(run.startedAt, event.at)),
          agents[event.agentId] ? h("b", {}, agentText(agents[event.agentId], "name")) : h("b", {}, event.agentId)), previewCheckBody(event)))) : null,
    h("div", { class: "console-card-foot row wrap" }, statusLegend(), h("span", { class: "spacer" }), h("span", { class: "muted small" }, formatText(tr("已记录 {0} 个执行段 · {1} 次确认请求", "{0} recorded work segments · {1} approval requests"), [model.counts.started, model.counts.approvalRequests]))),
  ], events.length, null, "run-timeline-card");
}
function eventCard(run, events) {
  const options = [["all", tr("全部", "All")], ["message", tr("发言", "Messages")], ["tool", tr("工具", "Tools")], ["permission_request", tr("确认", "Approvals")], ["checkpoint", tr("检查点", "Checkpoints")], ["preview_check", tr("界面自查", "Preview check")], ["error", tr("错误", "Error")]];
  const shown = filter === "all" ? events.filter(e => e.type !== "usage" && e.type !== "agent_end") : events.filter(e => e.type === filter);
  return card(tr("事件", "Events"), [
    segmentTabs(options, filter, value => { filter = value; render(); }, tr("事件类型", "Event type")),
    h("div", { class: "ev-list console-event-list" }, ...(shown.length ? shown.map(event => {
      const row = eventRow(event, agents, run.startedAt, task ? rollBack : null, events);
      row.dataset.eventSeq = String(event.seq); row.tabIndex = -1;
      return row;
    }) : [emptyState(tr("没有这一类事件", "Nothing here"), "")])),
  ], shown.length);
}
function changesCard() {
  const unavailableReason = filesUnavailable
    ? tr("工作副本已不可用，无法读取历史差异。", "The working copy is unavailable; historical changes cannot be read.")
    : filesError || tr("只有任务的工作副本会记录文件改动。", "File changes are recorded for task working copies.");
  return card(tr("改动", "Changes"), [
    files === null ? emptyState(tr("改动不可用", "Changes unavailable"), unavailableReason)
      : files.length ? h("div", { class: "col gap" }, ...files.map(file => h("div", { class: "row small" },
        h("span", { class: "mono ellipsis" }, file.file), h("span", { class: "spacer" }), file.binary ? h("span", { class: "muted small" }, tr("二进制", "Binary")) : h("span", { class: "mono add" }, "+" + file.add), file.binary ? null : h("span", { class: "mono del" }, "−" + file.del))))
      : emptyState(tr("没有改动", "No changes"), ""),
    diff ? h("pre", { class: "diff-pre" }, ...diff.split("\n").map(line => h("span", { class: line.startsWith("+") && !line.startsWith("+++") ? "add" : line.startsWith("-") && !line.startsWith("---") ? "del" : line.startsWith("@@") ? "hunk" : "" }, line + "\n"))) : null,
  ], files?.length ?? null);
}
function costCard(run, events) {
  const usage = totals(run, events), denominator = usage.input + usage.output;
  return card(tr("花费", "Cost"), [
    usage.externalUnknown ? h("p", { class: "muted small" }, tr("外部智能体未报告用量和花费，以下仅含 Burt 已记录的部分。", "External agent usage and cost are unavailable. Only Burt's recorded usage is shown below.")) : null,
    h("div", { class: "stat-grid" }, statCard(tr("输入", "Input"), tokens(usage.input)), statCard(tr("输出", "Output"), tokens(usage.output)), statCard(tr("花费", "Cost"), usage.costKnown ? usd(usage.cost) : "—")),
    h("h3", {}, tr("按成员的 token", "Tokens by member")),
    ...Object.entries(usage.byAgent).map(([id, value]) => h("div", { class: "meter" },
      h("div", { class: "row small" }, agentAvatar(agents[id], 24), h("span", {}, agents[id] ? agentText(agents[id], "name") : id), h("span", { class: "spacer" }),
        h("span", { class: "mono" }, t("usage.tokens", { n: tokens(value.input + value.output) }) + " · " + (value.costKnown ? usd(value.cost) : "—"))),
      h("div", { class: "bar" }, h("i", { style: "width:" + (denominator ? (value.input + value.output) / denominator * 100 : 0) + "%" })))),
    !Object.keys(usage.byAgent).length ? emptyState(tr("暂无用量", "No usage yet"), "") : null,
  ]);
}
function attentionCard(run, events, requests) {
  const failures = failureEvents(events), prompt = originalPrompt();
  const body = [];
  for (const request of requests) {
    const { sessionAllowed, runAllowed, filesKnown, files, rule } = approvalFacts(request);
    const disabled = busy.has("permission:" + request.id);
    body.push(attentionRow({
      title: (agents[request.agentId] ? agentText(agents[request.agentId], "name") : request.agentName || "Burt") + " · " + request.toolName,
      status: statusPill("awaiting"), source: request.summary, reason: h("div", { class: "col" },
        rule?.reason || request.reason ? h("span", {}, reasonText(rule?.reason || request.reason)) : null,
        filesKnown ? h("span", {}, tr("涉及文件", "Affected files"), " · ", h("code", {}, files.join(", "))) : null),
      iconName: "shield", tone: "warn",
      actions: [
        button(tr("拒绝", "Deny"), () => answerPermission(request, "deny"), { disabled }),
        button(tr("允许一次", "Allow once"), () => answerPermission(request, "allow"), { disabled }),
        sessionAllowed && request.toolName ? button(t("perm.allowSession", { tool: approvalToolName(request.toolName) }), () => answerPermission(request, "allow", "session"), { disabled }) : null,
        runAllowed ? button(tr("本次运行内允许此工具", "Allow this tool for this run"), () => answerPermission(request, "allow", "run"), { disabled, title: tr("适用于此智能体在本次运行中对同一工具的后续调用。", "Applies to later calls to this tool by the same agent in this run.") }) : null,
      ],
    }));
  }
  for (const event of failures) {
    const key = run.id + ":" + event.seq;
    body.push(attentionRow({
      title: event.type === "tool" ? formatText(tr("{0} 执行失败", "{0} failed"), [event.data.toolName || tr("工具", "Tool")]) : tr("运行错误", "Run error"),
      status: statusPill("failed"), source: agents[event.agentId] ? agentText(agents[event.agentId], "name") : event.agentId,
      reason: eventErrorText(event), iconName: "flask", tone: "err",
      actions: [
        button(tr("查看日志", "View logs"), () => showEvents(event.seq)),
        button(repairs.has(key) ? tr("查看修复任务", "Open repair task") : tr("交给 Burt 修", "Ask Burt to fix"),
          () => repairFailure(event), { disabled: !prompt || !!replay || busy.has("repair:" + key), title: !prompt ? tr("原始任务描述不可用", "The original task prompt is unavailable") : replay ? tr("退出回放后可创建修复任务", "Exit replay to create a repair task") : tr("新建一个修复任务，不会重新运行原任务。", "Creates a repair task without rerunning the original task.") }),
      ],
    }));
  }
  if (!body.length) body.push(emptyState(replay ? tr("回放只展示历史事件", "Replay shows historical events only") : tr("没有等你确认的操作", "Nothing waiting for you"), replay ? tr("退出回放后可处理当前的权限请求。", "Exit replay to handle current approval requests.") : ""));
  return card(tr("需要你处理", "Needs your attention"), body, requests.length + failures.length);
}
function summaryCard(run, events) {
  const model = viewTimeline(run, events), usage = totals(run, events), cap = Number(pricing.budget?.perTaskUsd) || 0;
  const allow = events.filter(e => e.type === "permission_resolved" && e.data?.decision === "allow").length;
  const deny = events.filter(e => e.type === "permission_resolved" && e.data?.decision === "deny").length;
  const waiting = replay ? Math.max(0, model.counts.approvalRequests - model.counts.approvalResolved) : pending.filter(item => item.runId === run.id).length;
  const additions = (files || []).reduce((sum, file) => sum + (file.add || 0), 0), deletions = (files || []).reduce((sum, file) => sum + (file.del || 0), 0);
  const binary = files?.some(file => file.binary);
  return card(tr("本次运行", "This run"), [
    h("div", { class: "stat-grid" },
      statCard(tr("完成执行段", "Completed segments"), model.issues.missingStarts ? String(model.counts.completed) : model.counts.completed + " / " + model.counts.started, model.issues.missingStarts ? tr("部分开始事件缺失", "Some start events are missing") : h("span", { class: "sr-only" }, tr("已记录的执行段", "Recorded execution segments")), model.counts.started && !model.issues.missingStarts ? model.counts.completed / model.counts.started : null),
      statCard(tr("花费", "Cost"), usage.costKnown ? (usage.externalUnknown ? "≥ " : "") + usd(usage.cost) : "—", h("span", {}, usage.externalUnknown ? tr("不含外部智能体费用", "Excludes external agent costs") : cap ? formatText(tr("预算 {0}", "Budget {0}"), [usd(cap)]) : tr("不限", "No limit"), " · ", h("span", { "data-run-clock": "" }, runDuration(run, events))))),
    h("div", { class: "row small" }, h("span", {}, tr("改动", "Changes")), h("span", { class: "spacer" }),
      files ? h("span", {}, binary ? h("span", { class: "muted", title: tr("包含二进制文件，行数不可用", "Includes binary files; line counts are unavailable") }, "—") : h("span", {}, h("span", { class: "add" }, "+" + additions), " ", h("span", { class: "del" }, "−" + deletions)), " · ", formatText(tr("{0} 个文件", "{0} files"), [files.length])) : h("span", { class: "muted", title: filesUnavailable ? tr("工作副本已不可用，无法读取历史差异。", "The working copy is unavailable; historical changes cannot be read.") : filesError || "" }, "—")),
    h("div", { class: "row small wrap" }, h("span", {}, tr("人工确认", "Approvals")), h("span", { class: "spacer" }),
      h("span", {}, formatText(tr("{0} 次允许 · {1} 次拒绝 · {2} 次等待", "{0} allowed · {1} denied · {2} waiting"), [allow, deny, waiting]))),
  ], null, null, "run-summary-card");
}
function recentCard() {
  const recent = showAllRecent ? runs : runs.slice(0, 4);
  return card(tr("最近运行", "Recent runs"), [
    ...recent.map(run => h("button", { type: "button", class: "run-item console-recent-item", "aria-pressed": String(run.id === selected), onclick: () => { location.hash = "#runs/" + run.id; } },
      h("div", { class: "col min-zero" }, h("b", { class: "ellipsis" }, run.title), h("span", { class: "muted small" }, kindLabel(run.kind) + " · " + runDuration(run, detail?.run.id === run.id ? detail.events : []) + (run.costUsd ? " · " + usd(run.costUsd) : ""))), runStatusPill(run))),
    runs.length > 4 ? button(showAllRecent ? tr("收起", "Show less") : tr("查看全部", "View all"), () => { showAllRecent = !showAllRecent; render(); }) : null,
    h("span", { class: "muted small" }, tr("回放使用录制下来的事件，不会重新调用模型，也不花钱。", "Replay uses the recorded events; it does not call the model again and costs nothing.")),
  ], runs.length);
}
function render() {
  if (!visible()) return;
  const host = root();
  if (!host.firstElementChild) host.append(
    h("div", { class: "runs-heading" }),
    h("section", { class: "run-requests col gap", "aria-label": tr("本次运行的请求", "Requests in this run"), hidden: true }),
    h("div", { class: "runs-content" }));
  const [heading, requests, content] = host.children;
  const runRequests = replay ? [] : pending.filter(item => item.runId === selected);
  updateRunRequests(requests, {
    run: selected,
    requests: runRequests.filter(item => item.kind === "agent-input" || item.kind === "agent-auth"),
    roster: agents,
    drafts: replay ? [] : commentDrafts.filter(item => item.runId === selected),
    refresh: () => scheduleRefresh(0, { inbox: true, runs: true, detail: true }),
  });
  const eventScroll = host.querySelector(".console-event-list")?.scrollTop;
  if (!detail || detail.run.id !== selected) {
    fill(heading, h("header", { class: "console-head" }, h("h1", {}, tr("运行记录", "Runs"))));
    fill(content,
      error ? h("div", { class: "status err", role: "alert" }, error) : null,
      h("div", { class: "console-layout runs-console" }, h("div", { class: "console-main" }, emptyState(selected ? tr("正在读取运行记录…", "Loading run…") : tr("还没有运行记录", "No runs yet"), selected ? "" : tr("对话、任务和群组运行都会记录在这里。", "Chats, tasks and group runs are recorded here."))), h("aside", { class: "console-side" }, recentCard())));
    return;
  }
  const run = displayedRun(), events = selectedEvents();
  const options = [["timeline", tr("时间线", "Timeline")], ["events", tr("事件", "Events")], ["changes", tr("改动", "Changes")], ["cost", tr("花费", "Cost")]];
  const panel = tab === "events" ? eventCard(run, events) : tab === "changes" ? changesCard() : tab === "cost" ? costCard(run, events) : timelineCard(run, events);
  panel.id = "run-view-panel"; panel.setAttribute("role", "tabpanel"); panel.setAttribute("aria-labelledby", `run-view-panel-tab-${tab}`);
  const permissions = runRequests.filter(item => !item.kind);
  const attention = attentionCard(run, events, permissions);
  fill(heading, header(run, events));
  fill(content,
    h("div", { class: "console-tabs row wrap" }, segmentTabs(options, tab, value => { tab = value; render(); if (value === "changes") scheduleRefresh(0, { detail: true, task: true }); }, tr("运行视图", "Run view"), "run-view-panel"), h("span", { class: "spacer" }),
      h("span", { class: "muted small" }, tr("每一步都留痕：随时回放，或回退到检查点。", "Every step is recorded: replay it or return to a checkpoint."))),
    error ? h("div", { class: "status err", role: "alert" }, error) : null, replayBar(),
    h("div", { class: "console-layout runs-console" },
      h("div", { class: "console-main", id: "runs-detail" }, permissions.length ? attention : null, panel, permissions.length ? null : attention,
        tab !== "timeline" && run.summary ? card(tr("结果", "Result"), [h("div", { class: "msg-text small" }, run.summary)]) : null),
      h("aside", { class: "console-side", id: "runs-list" }, summaryCard(run, events), recentCard())));
  if (eventScroll !== undefined) { const eventList = host.querySelector(".console-event-list"); if (eventList) eventList.scrollTop = eventScroll; }
  if (focusPending && focusedMember) requestAnimationFrame(() => {
    if (!visible()) return;
    const lane = host.querySelector('[data-lane-agent="' + CSS.escape(focusedMember) + '"]');
    if (lane) { lane.focus({ preventScroll: true }); lane.scrollIntoView({ block: "nearest" }); focusPending = false; }
  });
  if (focusedEvent !== null) requestAnimationFrame(() => {
    if (!visible()) return;
    const row = host.querySelector('[data-event-seq="' + String(focusedEvent) + '"]');
    if (row) { row.focus({ preventScroll: true }); row.scrollIntoView({ block: "nearest" }); focusedEvent = null; }
  });
  requestAnimationFrame(fitTimelineMarkers);
}
function fitTimelineMarkers() {
  if (!visible()) return;
  for (const label of root().querySelectorAll("[data-time-position]")) {
    const width = label.getBoundingClientRect().width, track = label.parentElement.clientWidth;
    const at = track * Number(label.dataset.timePosition) / 100;
    label.style.left = `${Math.max(0, Math.min(track - width, at - width / 2))}px`;
  }
}
function updateClock() {
  if (!visible() || replay || !detail || !activeRun(detail.run)) return;
  for (const label of root().querySelectorAll("[data-run-clock]")) label.textContent = runDuration(detail.run, detail.events);
  const cardNode = root().querySelector(".run-timeline-card");
  if (tab === "timeline" && cardNode && !cardNode.contains(document.activeElement)) {
    const next = timelineCard(detail.run, detail.events);
    next.id = "run-view-panel"; next.setAttribute("role", "tabpanel"); next.setAttribute("aria-labelledby", "run-view-panel-tab-timeline");
    cardNode.replaceWith(next); fitTimelineMarkers();
  }
}
window.addEventListener("resize", () => requestAnimationFrame(fitTimelineMarkers));
document.fonts?.addEventListener("loadingdone", fitTimelineMarkers);
function pauseConnections() {
  clearTimeout(refreshTimer); refreshTimer = null; clearInterval(clockTimer); clockTimer = null;
  listTicket++; detailTicket++; listController?.abort(); detailController?.abort(); listController = detailController = null; queuedRefresh = {}; if (replay?.timer) { clearInterval(replay.timer); replay.timer = null; }
}
function resumeConnections() {
  if (!visible()) return;
  if (!stopEvents) stopEvents = listenWorkspaceEvents(onWorkspaceEvent);
  clearInterval(clockTimer); clockTimer = setInterval(updateClock, 1000); scheduleRefresh(0);
}
document.addEventListener("visibilitychange", () => { if (document.hidden) pauseConnections(); else if (active) resumeConnections(); });
document.addEventListener("burt:lang", () => { if (visible()) render(); });
registerView("runs", {
  show(sub) {
    active = true;
    const [id, member] = (sub || "").split(":");
    try { focusedMember = member ? decodeURIComponent(member) : null; } catch { focusedMember = null; }
    focusPending = !!focusedMember;
    if (focusedMember) tab = "timeline";
    if (id && id !== selected) openRun(id); else render();
    resumeConnections();
  },
  hide() { active = false; pauseConnections(); stopEvents?.(); stopEvents = null; stopReplay(); },
});
