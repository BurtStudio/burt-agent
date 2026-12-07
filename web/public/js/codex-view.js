import { getJson, h, projectPath, sendJson } from "./api.js";
import { t, tr } from "./i18n.js";
import { registerView } from "./views.js";
import { chatOrdering } from "./chat-order.js";
import { tokenActivity, toolActivityRow } from "./tool-activity.js";
import { codexLogo } from "./ui.js";

const base = "/api/codex/threads";
const endpoint = id => `${base}/${encodeURIComponent(id)}`;
const onCodexRoute = () => /^#agents\/codex(?:\/|$)/.test(location.hash);
const untitled = () => tr("未命名聊天", "Untitled chat");
function statusLabel(status) {
  if (status?.type === "active") {
    if (status.activeFlags?.includes("waitingOnApproval")) return t("tool.waiting");
    if (status.activeFlags?.includes("waitingOnUserInput")) return tr("等待回复", "Needs input");
    return t("tool.running");
  }
  if (status?.type === "systemError") return t("tool.error");
  if (status?.type === "notLoaded") return tr("已保存", "Stored");
  return tr("空闲", "Idle");
}
function errorText(error) {
  switch (error.message) {
    case "CODEX_BUSY": return tr("这段聊天正在运行。", "This chat is already running.");
    case "CODEX_MODEL_UNAVAILABLE": return tr("模型或推理强度已不可用。请重新选择。", "This model or reasoning effort is unavailable. Select again.");
    case "CODEX_THREAD_MISSING": return tr("该聊天已不在当前账号的列表中。", "This chat is unavailable in the current account.");
    case "CODEX_APPROVAL_CHANGED": return t("perm.expired");
    case "CODEX_TURN_CHANGED": return tr("本轮已结束或已切换。", "This turn ended or changed.");
    default: return tr("Codex 请求未完成。请重试。", "The Codex request failed. Try again.");
  }
}
function savedModel(id) {
  try { return JSON.parse(localStorage.getItem(`burt-codex-model:${id}`) || "null"); }
  catch { return null; }
}
function saveModel(id, selection) {
  try { localStorage.setItem(`burt-codex-model:${id}`, JSON.stringify(selection)); } catch { /* Choice still applies in this window. */ }
}

export function codexView(root, { projects, openThread, goBack }) {
  let connected = false, mode, listed = new Map(), active, activeId, archived = false, stream, visible = false;
  let latestList = 0, latestThread = 0, moreThreads, olderTurns, models = [], busy = false, submitting = false, canContinue = false;
  const drafts = new Map();
  const items = new Map();
  const usageByThread = new Map();
  let waitingItems = new Set();
  const $ = id => root.querySelector(`#${id}`);
  const makeButton = (id, title, action, extra = "") => h("button", { type: "button", id, class: `btn ${extra}`, onclick: action }, title);
  const status = h("p", { id: "codex-connection", class: "small muted", role: "status" });
  const list = h("nav", { class: "codex-list", "aria-label": tr("Codex 聊天", "Codex chats") });
  const order = chatOrdering(list, paintList);
  const scope = () => archived ? "codex:archived" : "codex:current";
  const accountView = h("select", { class: "input", "aria-label": tr("聊天范围", "Chat list filter"), onchange: event => {
    order.cancel();
    archived = event.target.value === "archived";
    ++latestThread; activeId = undefined; resetChat();
    void refreshList();
  } }, h("option", { value: "current" }, tr("聊天", "Chats")), h("option", { value: "archived" }, tr("已归档", "Archived")));
  const directory = h("select", { class: "input", id: "codex-project", "aria-label": tr("新聊天的项目", "Project for new chat") });
  const newChat = makeButton("codex-new", t("agent.new"), async () => {
    newChat.disabled = true;
    try {
      const { thread } = await sendJson(base, { projectId: directory.value });
      archived = false; accountView.value = "current";
      listed.set(thread.id, thread);
      paintList();
      openThread(thread.id);
    } catch (error) { announce(errorText(error)); }
    finally { newChat.disabled = !connected; }
  });
  const threadLabel = h("h2", {});
  const threadState = h("span", { class: "status", role: "status" });
  const tokens = tokenActivity("tool.threadTokens");
  const history = h("div", { id: "codex-history", class: "codex-history", role: "log", "aria-live": "polite" });
  const approvals = h("div", { class: "codex-approvals" });
  const feedback = h("p", { class: "small codex-feedback", role: "status" });
  const handoff = makeButton("codex-handoff", tr("接续这段聊天", "Continue this chat"), () => void takeOver());
  const input = h("textarea", { id: "codex-input", class: "input", rows: 3, placeholder: tr("发消息给 Codex…", "Message Codex…"), "aria-label": tr("发消息给 Codex…", "Message Codex…") });
  const model = h("select", { id: "codex-model", class: "input" });
  const effort = h("select", { id: "codex-effort", class: "input" });
  const send = h("button", { class: "btn primary", id: "codex-send", type: "submit" }, t("agent.send"));
  const stop = makeButton("codex-stop", tr("停止本轮", "Stop turn"), () => void stopTurn());
  const compose = h("form", { class: "codex-compose", onsubmit: event => { event.preventDefault(); void sendTurn(); } }, input,
    h("div", { class: "codex-controls" }, h("label", {}, t("settings.model"), model), h("label", {}, tr("推理强度", "Reasoning effort"), effort), send, stop));
  const showOlder = makeButton("codex-older", tr("更早的消息", "Older messages"), () => void loadHistory(true));
  const showMore = makeButton("codex-more", tr("更多聊天", "More chats"), () => void refreshList(true));
  const catalog = h("details", { class: "codex-catalog", open: true },
    h("summary", {}, tr("Codex 聊天", "Codex chats")),
    h("div", { class: "codex-catalog-head" }, accountView), list, order.announcement, showMore);
  const activePanel = h("div", { class: "codex-conversation", hidden: true },
    h("header", { class: "codex-thread-head" }, threadLabel, tokens.node, threadState), showOlder, history, approvals,
    h("div", { class: "codex-handoff" }, handoff), compose);
  root.replaceChildren(h("header", { class: "codex-top" }, makeButton("codex-back", t("nav.agents"), goBack),
    h("h1", {}, codexLogo(28), "Codex"), status, makeButton("codex-reload", t("side.refresh"), () => retry())),
  h("div", { class: "codex-new-row" }, directory, newChat),
  feedback,
  h("div", { class: "codex-main" }, catalog,
    h("section", { class: "codex-pane" }, h("p", { id: "codex-empty", class: "muted" }, tr("选择一段聊天，或在项目中创建新聊天。", "Select a chat or create one in a project.")), activePanel)));
  let chatStatus;

  function announce(text = "") { feedback.textContent = text; }
  function paintConnection() {
    status.textContent = connected
      ? mode === "shared" ? tr("连接到共享 Codex 服务", "Connected to shared Codex service")
        : tr("独立本机服务 · 原窗口正在运行的聊天请在 Codex 处理", "Local service · Active chats in the original window stay in Codex")
      : tr("Codex 连接中断或尚未连接", "Codex disconnected or connecting");
    newChat.disabled = !connected || !directory.options.length;
    paintControls();
  }
  function paintControls() {
    compose.hidden = !canContinue;
    handoff.hidden = archived || canContinue;
    handoff.disabled = !connected || submitting;
    stop.hidden = !busy;
    stop.disabled = !connected || !active || submitting;
    input.readOnly = submitting;
    send.disabled = !connected || busy || submitting || !input.value.trim();
    model.disabled = !connected || submitting;
    effort.disabled = model.disabled || !model.value || !effort.options.length;
    threadState.textContent = statusLabel(chatStatus);
    paintTokens();
  }
  function paintTokens() {
    tokens.setCount(usageByThread.get(activeId));
    tokens.setCounting(connected && busy && !waitingItems.size && !chatStatus?.activeFlags?.includes("waitingOnApproval") &&
      !chatStatus?.activeFlags?.includes("waitingOnUserInput") && ![...items.values()].some(item => item.turnId === active && item.state === "running"));
  }
  function paintList() {
    if (order.defer()) {
      for (const link of list.querySelectorAll(".codex-chat-link")) {
        const thread = listed.get(link.dataset.chat);
        if (!thread) continue;
        const state = link.querySelector(".codex-chat-state");
        state.dataset.status = thread.status?.type ?? "";
        state.textContent = statusLabel(thread.status);
      }
      return;
    }
    const focused = list.contains(document.activeElement) ? document.activeElement : null;
    const focusId = focused?.closest("[data-order-chat]")?.dataset.orderChat;
    const focusGrip = focused?.classList.contains("chat-order-grip");
    const rows = order.sort(scope(), [...listed.values()]);
    list.dataset.chatOrder = scope();
    list.replaceChildren(...rows.map(thread => {
      const title = thread.name || untitled();
      const link = h("a", {
        class: "codex-chat-link", href: `#agents/codex/${thread.id}`, "data-chat": thread.id, title: `Codex · ${title}`,
        "aria-current": thread.id === activeId ? "page" : undefined,
        onclick: event => { event.preventDefault(); openThread(thread.id); },
      }, codexLogo(18), h("span", { class: "codex-chat-label" }, h("strong", { class: "ellipsis" }, title),
        h("small", { class: "muted ellipsis" }, thread.cwd)), h("small", { class: "codex-chat-state", "data-status": thread.status?.type }, statusLabel(thread.status)));
      return order.row(thread.id, title, link, {}, rows.length > 1);
    }));
    if (!listed.size) list.append(h("span", { class: "muted small" }, tr("没有聊天", "No chats")));
    if (focusId) [...list.children].find(node => node.dataset.orderChat === focusId)
      ?.querySelector(focusGrip && rows.length > 1 ? ".chat-order-grip" : "a")?.focus({ preventScroll: true });
    showMore.hidden = !moreThreads;
  }

  async function refreshList(more = false) {
    const count = ++latestList;
    const query = new URLSearchParams({ archived: archived ? "1" : "0" });
    if (more && moreThreads) query.set("cursor", moreThreads);
    try {
      const result = await getJson(`${base}?${query}`);
      if (count !== latestList || !visible) return;
      // Restore manually sorted chats from later pages without moving the normal catalog cursor.
      if (!more) {
        const present = new Set(result.threads.map(thread => thread.id));
        const missing = order.ids(scope()).filter(id => !present.has(id));
        for (let offset = 0; offset < missing.length; offset += 40) {
          const savedQuery = new URLSearchParams(query);
          savedQuery.set("ids", missing.slice(offset, offset + 40).join(","));
          try {
            const saved = await getJson(`${base}?${savedQuery}`);
            if (count !== latestList || !visible) return;
            result.threads.push(...saved.threads.filter(thread => !present.has(thread.id)));
          } catch { break; }
        }
        if (count !== latestList || !visible) return;
      }
      mode = result.mode; connected = true;
      if (!more) listed.clear();
      for (const thread of result.threads) listed.set(thread.id, thread);
      moreThreads = result.nextCursor;
      const prior = directory.value;
      directory.replaceChildren(...projects().map(project => h("option", { value: project.id }, project.name)));
      if ([...directory.options].some(option => option.value === prior)) directory.value = prior;
      paintList(); paintConnection();
    } catch (error) {
      if (count === latestList && visible) { connected = false; paintConnection(); announce(errorText(error)); }
    }
  }

  function resetChat() {
    items.clear(); waitingItems.clear(); history.replaceChildren(); approvals.replaceChildren(); olderTurns = undefined; showOlder.hidden = true;
    active = undefined; busy = false; canContinue = false; submitting = false; chatStatus = undefined; models = []; model.replaceChildren(); effort.replaceChildren();
    activePanel.hidden = !activeId;
    $("codex-empty").hidden = Boolean(activeId);
    threadLabel.textContent = listed.get(activeId)?.name || (activeId ? untitled() : "");
    input.value = drafts.get(activeId) || "";
    announce(); paintControls();
  }

  function paintItem(item, insertAbove, turnId, turnStatus) {
    let entry = items.get(item.id);
    if (!entry) {
      const title = item.type === "userMessage" ? tr("你", "You") : "Codex";
      const text = h("div", { class: "codex-item-text" });
      const tool = item.type === "commandExecution" || item.type === "fileChange"
        ? toolActivityRow("Codex", item.action ?? (item.type === "commandExecution" ? "command" : "write")) : undefined;
      const node = h("article", { class: "codex-item", "data-kind": item.type }, tool?.node ?? h("strong", {}, title), text);
      entry = { node, text, tool, turnId };
      items.set(item.id, entry);
      history.insertBefore(node, insertAbove ?? null);
    }
    if (item.text != null) entry.text.textContent = item.text;
    if (entry.tool) {
      const status = { completed: "done", failed: "error", declined: "denied", inProgress: "running", interrupted: "cancelled" }[item.status] ?? "unknown";
      entry.state = status !== "running" || !turnStatus || turnStatus === "inProgress" ? status
        : turnStatus === "interrupted" ? "cancelled" : "unknown";
      entry.tool.update(entry.state === "running" && waitingItems.has(item.id) ? "waiting" : entry.state, item.action);
    }
    return entry;
  }
  function nearBottom() { return history.scrollHeight - history.scrollTop - history.clientHeight < 72; }
  function showHistory(turns, older) {
    const first = older ? history.firstChild : null;
    for (const turn of [...turns].reverse()) for (const item of turn.items) paintItem(item, first, turn.id, turn.status);
    if (!older) history.scrollTop = history.scrollHeight;
  }

  function paintApprovals(requests) {
    const pending = new Set(requests.map(request => request.itemId).filter(Boolean));
    for (const id of new Set([...waitingItems, ...pending])) {
      const entry = items.get(id);
      if (entry?.state === "running") entry.tool.update(pending.has(id) ? "waiting" : "running");
    }
    waitingItems = pending;
    approvals.replaceChildren(...requests.map(request => {
      const title = t("perm.title", { tool: request.type === "commandExecution" ? tr("命令", "Command")
        : request.type === "fileChange" ? tr("文件改动", "File changes") : tr("额外权限", "Additional permissions") });
      const detail = request.network || request.permissions ? JSON.stringify(request.network || request.permissions, null, 2)
        : [request.cwd, request.command, ...request.changes ?? []].filter(Boolean).join("\n");
      return h("article", { class: "perm", "data-approval": request.key }, h("strong", {}, title), request.reason && h("p", {}, request.reason),
        detail && h("code", {}, detail), h("div", { class: "perm-actions" },
          h("button", { class: "btn primary", type: "button", onclick: event => void decide(event.currentTarget, request.key, "allow") }, t("perm.allowOnce")),
          h("button", { class: "btn", type: "button", onclick: event => void decide(event.currentTarget, request.key, "deny") }, t("perm.deny"))));
    }));
    paintTokens();
  }
  async function decide(button, key, decision) {
    const id = activeId;
    const controls = [...button.closest(".perm").querySelectorAll("button")];
    for (const control of controls) control.disabled = true;
    try { await sendJson(`${endpoint(id)}/approval`, { key, decision }); }
    catch (error) { if (id === activeId) announce(errorText(error)); }
    finally { for (const control of controls) control.disabled = false; }
  }

  async function loadHistory(older = false, listen = false) {
    if (!activeId) return;
    const id = activeId, count = ++latestThread;
    const query = new URLSearchParams({ archived: archived ? "1" : "0" });
    if (older && olderTurns) query.set("cursor", olderTurns);
    try {
      const result = await getJson(`${endpoint(id)}?${query}`);
      if (!visible || count !== latestThread) return;
      if (!older) {
        threadLabel.textContent = result.thread.name || untitled();
        active = result.active; chatStatus = result.thread.status;
        busy = chatStatus?.type === "active";
        canContinue = result.canContinue;
        paintApprovals(result.approvals);
        if (listen && canContinue && busy && mode === "shared") {
          await sendJson(`${endpoint(id)}/open`, {});
          if (!visible || count !== latestThread) return;
        }
      }
      showHistory(result.turns, older);
      olderTurns = result.nextCursor;
      showOlder.hidden = !olderTurns;
      paintControls();
      if (listen && !archived) void loadModels(id, result.thread);
    } catch (error) { if (count === latestThread) announce(errorText(error)); }
  }

  function paintEffort(selected) {
    const available = models.find(choice => choice.id === model.value);
    effort.replaceChildren(...(available?.efforts || []).map(value => h("option", { value }, value)));
    if (available?.efforts.includes(selected)) effort.value = selected;
    else if (available?.efforts.includes(available.effort)) effort.value = available.effort;
    paintControls();
  }
  async function loadModels(id, thread) {
    try {
      const data = await getJson(`${endpoint(id)}/models`);
      if (id !== activeId || !visible) return;
      models = data.models;
      const saved = savedModel(id);
      model.replaceChildren(h("option", { value: "" }, tr("沿用 Codex 设置", "Use Codex setting")),
        ...models.map(choice => h("option", { value: choice.id }, choice.label)));
      const current = saved?.model ?? thread.model;
      if (models.some(choice => choice.id === current)) model.value = current;
      paintEffort(saved?.effort ?? thread.reasoningEffort);
    } catch (error) { if (id === activeId) announce(errorText(error)); }
  }
  model.addEventListener("change", () => { paintEffort(); saveModel(activeId, { model: model.value, effort: effort.value }); });
  effort.addEventListener("change", () => saveModel(activeId, { model: model.value, effort: effort.value }));
  input.addEventListener("input", () => { drafts.set(activeId, input.value); paintControls(); });
  input.addEventListener("keydown", event => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); compose.requestSubmit(); }
  });

  async function sendTurn() {
    if (!activeId || !canContinue || busy || submitting || !input.value.trim()) return;
    const id = activeId;
    const text = input.value;
    submitting = true; announce(); paintControls();
    try {
      await sendJson(`${endpoint(id)}/turns`, { text, model: model.value || undefined, effort: effort.value || undefined });
      if (drafts.get(id) === text) drafts.delete(id);
      if (activeId === id && input.value === text) input.value = "";
    } catch (error) { if (activeId === id) announce(errorText(error)); }
    finally { if (activeId === id) { submitting = false; paintControls(); } }
  }

  async function stopTurn() {
    if (!activeId || !canContinue || !active || submitting) return;
    const id = activeId;
    submitting = true; paintControls();
    try { await sendJson(`${endpoint(id)}/stop`, { turnId: active }); }
    catch (error) { if (activeId === id) { announce(errorText(error)); void loadHistory(); } }
    finally { if (activeId === id) { submitting = false; paintControls(); } }
  }

  async function takeOver() {
    const id = activeId;
    if (!id || submitting || !window.confirm(tr("请先确认这段聊天已在原 Codex 窗口结束运行。要在 Burt 中接续它吗？", "Confirm this chat has stopped in the original Codex window before continuing in Burt."))) return;
    submitting = true; paintControls();
    try { await sendJson(`${endpoint(id)}/open`, { handoff: true }); if (activeId === id) await loadHistory(false, true); }
    catch (error) { if (activeId === id) announce(errorText(error)); }
    finally { if (activeId === id) { submitting = false; paintControls(); } }
  }

  function onEvent(event) {
    if (event.type === "connected") { void refreshList(); void loadHistory(false, true); return; }
    if (event.type === "disconnected") { stream?.close(); stream = null; connected = false; paintConnection(); approvals.replaceChildren(); announce(tr("Codex 已断开，请刷新重连。", "Codex disconnected. Refresh to reconnect.")); return; }
    if (event.type === "catalog") { void refreshList(); return; }
    const row = listed.get(event.threadId);
    if (event.type === "status" && row) { row.status = event.status; paintList(); }
    if (event.type === "tokens") usageByThread.set(event.threadId, event.total);
    if (event.threadId !== activeId) return;
    if (event.type === "tokens") paintTokens();
    if (event.type === "status") { chatStatus = event.status; busy = chatStatus.type === "active"; paintControls(); }
    if (event.type === "approvals") paintApprovals(event.approvals);
    if (event.type === "unsupported") announce(tr("本轮遇到暂未支持的 Codex 请求。", "This turn encountered an unsupported Codex request."));
    if (event.type === "started") {
      active = event.turnId; busy = true; chatStatus = { type: "active" }; paintControls();
    }
    if (event.type === "completed") {
      if (active === event.turnId) { active = undefined; busy = false; chatStatus = { type: "idle" }; }
      if (event.status === "failed") announce(t("tool.error"));
      else if (event.status === "interrupted") announce(t("tool.cancelled"));
      for (const [id, entry] of items) if (entry.turnId === event.turnId && entry.state === "running") {
        entry.state = event.status === "interrupted" ? "cancelled" : "unknown";
        entry.tool.update(entry.state);
        waitingItems.delete(id);
      }
      paintControls(); void loadHistory();
    }
    if (event.type === "item" || event.type === "delta") {
      const scroll = nearBottom();
      if (event.type === "item") paintItem(event.item, null, event.turnId);
      else paintItem({ id: event.itemId, type: "agentMessage" }, null, event.turnId).text.append(event.delta);
      paintTokens();
      if (scroll) history.scrollTop = history.scrollHeight;
    }
  }
  function connect() {
    if (stream || !visible || document.hidden || window.frameElement?.hidden) return;
    stream = new EventSource(projectPath("/api/codex/events"));
    stream.onmessage = event => onEvent(JSON.parse(event.data));
    stream.onerror = () => { connected = false; paintConnection(); };
  }
  function retry() { announce(); connect(); void refreshList(); void loadHistory(false, true); }
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) { stream?.close(); stream = null; }
    else if (visible) retry();
  });
  resetChat(); paintConnection(); showMore.hidden = true;
  return {
    show(id) {
      visible = true;
      if (activeId !== id) {
        ++latestThread; activeId = id;
        resetChat(); paintList();
        if (id && matchMedia("(max-width: 760px)").matches) catalog.open = false;
        void loadHistory(false, true);
      }
      if (!stream) retry();
    },
    hide() { visible = false; order.cancel(); stream?.close(); stream = null; },
    refreshProjects: () => { if (visible) void refreshList(); },
  };
}

let view, available = false, projectList = [];
registerView("codex", {
  init() {
    if (!window.frameElement) return;
    window.addEventListener("message", event => {
      if (event.origin !== location.origin || event.source !== window.parent || event.data?.type !== "burt:projects") return;
      const wasAvailable = available;
      available = event.data.codex === true;
      const changed = JSON.stringify(projectList.map(project => project.id)) !== JSON.stringify(event.data.projects.map(project => project.id));
      projectList = event.data.projects;
      if (!wasAvailable && available && onCodexRoute()) this.show(location.hash.split("/")[2]);
      else if (changed) view?.refreshProjects();
    });
    new MutationObserver(() => {
      if (window.frameElement.hidden) view?.hide();
      else if (onCodexRoute()) this.show(location.hash.split("/")[2]);
    }).observe(window.frameElement, { attributes: true, attributeFilter: ["hidden"] });
  },
  show(id) {
    if (!available) return;
    view ??= codexView(document.getElementById("view-codex"), { projects: () => projectList,
      openThread: threadId => { location.hash = `#agents/codex/${threadId}`; },
      goBack: () => { location.hash = "#agents"; },
    });
    view.show(id);
  },
  hide() { view?.hide(); },
});
