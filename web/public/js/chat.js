import { agentText, matchAgentMention } from "./agent-labels.js";
// Agent chat: streaming replies, tool activity, permission cards, token usage, history.
import { getJson, readSse, sendJson, h, icon, ICONS } from "./api.js";
import { t, tr, formatTokens, formatText, bindI18n, translateError } from "./i18n.js";
import { usd, reasonText, ago } from "./ui.js";
import { providerName } from "./providers.js";

const $ = (id) => document.getElementById(id);
const SESSION_KEY = "burt-web-session";

let sessionId = loadSessionId();
let busy = false;
let sessionGeneration = 0;
let replyFinished = Promise.resolve(), finishReply;
let currentRequest = null, newChatPending = false;
const drafts = new Map();
const usage = { input: 0, output: 0 };

function loadSessionId() {
  try {
    let id = localStorage.getItem(SESSION_KEY);
    if (!id || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) { id = crypto.randomUUID(); localStorage.setItem(SESSION_KEY, id); }
    return id;
  } catch {
    // Storage can be blocked; this visit still needs a distinct conversation.
    return crypto.randomUUID();
  }
}

const log = () => $("chat-log");
function scroll() { const el = log(); el.scrollTop = el.scrollHeight; }
function hideEmpty() { $("chat-empty").hidden = true; }

/** Top-bar chip: how full the last call's context window was. */
async function updateContextChip() {
  const id = sessionId, generation = sessionGeneration;
  try {
    const { context: c, session } = await getJson(`/api/context?sessionId=${encodeURIComponent(id)}`);
    if (id !== sessionId || generation !== sessionGeneration) return;
    sessionCost = session?.usd ?? 0;
    if (session && !busy) { usage.input = session.input ?? 0; usage.output = session.output ?? 0; }
    renderUsage();
    const chip = $("ctx-chip");
    if (!chip) return;
    if (!c) { chip.hidden = true; chip.textContent = ""; return; }
    const total = Object.values(c.parts).reduce((s, n) => s + n, 0);
    chip.hidden = false;
    chip.textContent = `${tr("上下文", "Context")} ${Math.max(1, Math.round((total / c.contextWindow) * 100))}% · ${formatTokens(total)}`;
    chip.title = tr("点开看上下文构成", "Open the context breakdown");
  } catch {}
}

let sessionCost = 0;
function renderUsage() {
  const chip = $("usage-chip");
  const total = usage.input + usage.output;
  chip.hidden = total === 0 && !sessionCost;
  chip.textContent = t("usage.tokens", { n: formatTokens(total) }) + (sessionCost ? ` · ${usd(sessionCost)}` : "");
  chip.title = t("usage.detail", { in: formatTokens(usage.input), out: formatTokens(usage.output) }) + (sessionCost ? ` · ${tr("本次对话花费", "this chat cost")} ${usd(sessionCost)}` : "");
}

/** One assistant turn: avatar + name + model, then text segments, tool boxes and permission cards. */
function agentBlock(model = "") {
  const who = h("div", { class: "who" }, h("b", {}, "Burt"), model ? ` · ${model}` : "");
  const col = h("div", { class: "body-col" }, who);
  const el = h("div", { class: "msg-agent" }, h("img", { class: "avatar", src: "./favicon.svg", alt: "" }), col);
  let text = null;
  let tools = null;
  const typing = h("div", { class: "typing", "aria-label": "…" }, h("i"), h("i"), h("i"));
  col.append(typing);
  const toolRows = new Map();
  return {
    el,
    model(id) { who.replaceChildren(h("b", {}, "Burt"), id ? ` · ${id}` : ""); },
    text(s) {
      typing.remove();
      if (!text) { text = h("div", { class: "msg-text" }); col.append(text); tools = null; }
      text.textContent += s;
    },
    toolStart(id, name) {
      typing.remove();
      if (!tools) { tools = h("div", { class: "tools" }); col.append(tools); text = null; }
      const row = h("div", { class: "tool-row" }, h("span", { class: "tname" }, name), bindI18n(h("span", { class: "tstat" }), "tool.running"));
      row.dataset.state = "running";
      tools.append(row);
      toolRows.set(id, row);
    },
    toolEnd(id, isError, denied, cancelled = false) {
      const row = toolRows.get(id);
      if (!row) return;
      row.classList.add(isError ? "err" : "ok");
      row.dataset.state = cancelled ? "cancelled" : denied ? "denied" : isError ? "error" : "done";
      bindI18n(row.querySelector(".tstat"), cancelled ? "tool.cancelled" : denied ? "tool.denied" : isError ? "tool.error" : "tool.ok");
    },
    toolHistory(id, state) {
      const row = toolRows.get(id); if (!row) return;
      row.dataset.state = state;
      row.classList.toggle("ok", state === "done");
      row.classList.toggle("err", ["error", "denied", "cancelled"].includes(state));
      bindI18n(row.querySelector(".tstat"), state === "done" ? "tool.ok" : state === "denied" ? "tool.denied" : state === "cancelled" ? "tool.cancelled" : state === "error" ? "tool.error" : "tool.unknown");
    },
    append(node) { typing.remove(); col.append(node); text = null; tools = null; },
    done(cancelled = false) { typing.remove(); for (const [id, row] of toolRows) if (row.dataset.state === "running") this.toolHistory(id, cancelled ? "cancelled" : "unknown"); },
    error(msg) { typing.remove(); col.append(h("div", { class: "msg-error" }, msg)); },
  };
}

const cards = new Map();
const deniedTools = new Set();

function permissionCard(ev) {
  const status = h("div", { class: "perm-status" });
  const actions = h("div", { class: "perm-actions" });
  const card = h("div", { class: "perm", role: "group", "data-tool-name": ev.toolName, "aria-label": t("perm.title", { tool: ev.toolName }) },
    h("div", { class: "perm-head" }, icon(ICONS.shield, 16), bindI18n(h("span", {}), "perm.title", { tool: ev.toolName })),
    h("code", {}, ev.summary ?? ""),
    ev.reason ? h("div", { class: "perm-reason", "data-reason": ev.reason }, reasonText(ev.reason)) : null,
    actions, status);
  const choose = async (decision, scope) => {
    for (const b of actions.querySelectorAll("button")) b.disabled = true;
    bindI18n(status, "perm.sending");
    try {
      await sendJson(`/api/permissions/${encodeURIComponent(ev.requestId)}`, { decision, scope });
    } catch (e) {
      if (e.status === 404 || String(e.message).includes("404") || String(e.message).includes("No pending")) bindI18n(status, "perm.expired");
      else { bindI18n(status, "perm.sendFailed", { msg: e.message }); for (const b of actions.querySelectorAll("button")) b.disabled = false; }
    }
  };
  actions.append(
    bindI18n(h("button", { type: "button", class: "btn primary small", onclick: () => choose("allow", "once") }), "perm.allowOnce"),
    bindI18n(h("button", { type: "button", class: "btn small", onclick: () => choose("allow", "session") }), "perm.allowSession"),
    bindI18n(h("button", { type: "button", class: "btn danger small", onclick: () => choose("deny", "once") }), "perm.deny"),
  );
  cards.set(ev.requestId, { card, actions, status, toolName: ev.toolName });
  return card;
}

function resolveCard(ev) {
  const c = cards.get(ev.requestId);
  if (!c) return;
  for (const b of c.actions.querySelectorAll("button")) b.disabled = true;
  c.actions.hidden = true;
  c.card.classList.add("done");
  if (ev.decision !== "allow") { c.card.classList.add("denied"); deniedTools.add(c.toolName); }
  bindI18n(c.status, ev.decision === "allow" ? (ev.scope === "session" ? "perm.allowedSession" : "perm.allowedOnce") : "perm.denied");
  cards.delete(ev.requestId);
}

let controller = null;
let mentionAgents = [];

function setBusy(on) {
  busy = on;
  $("chat-send").hidden = on;
  $("chat-stop").hidden = !on;
  if (!on) { $("chat-stop").disabled = false; $("chat-stop").setAttribute("aria-label", tr("停止", "Stop")); }
  // Switching chats mid-reply would mix the streaming answer into another conversation.
  for (const id of ["chat-history"]) {
    const button = $(id); if (!button) continue;
    button.disabled = on;
    button.title = on ? tr("回复完成或停止后才能切换对话", "Wait for the reply to finish, or stop it, before switching chats") : "";
  }
  bindI18n($("chat-new"), on ? "agent.stopNew" : "agent.new");
  if (on) closeHistory();
}

async function stopReply() {
  const request = currentRequest;
  if (!busy || !request) return true;
  if (request.stopPromise) return request.stopPromise;
  $("chat-stop").disabled = true;
  $("chat-stop").setAttribute("aria-label", tr("停止中…", "Stopping…"));
  request.stopNote = h("div", { class: "msg-note", role: "status" }, tr("正在停止，等待命令退出…", "Stopping; waiting for commands to exit…"));
  request.block.append(request.stopNote);
  // Keep reading SSE: the server sends final tool results only after cleanup.
  // Closing the reader first would falsely enable Send while it still owns the chat.
  request.stopPromise = sendJson("/api/chat/cancel", { sessionId: request.sessionId, requestId: request.id }).then(() => true).catch(error => {
    request.stopNote.remove();
    request.block.error(formatText(tr("停止失败：{0}", "Could not stop: {0}"), [translateError(error.message)]));
    request.stopPromise = null;
    if (currentRequest === request) { $("chat-stop").disabled = false; $("chat-stop").setAttribute("aria-label", tr("停止", "Stop")); }
    return false;
  });
  return request.stopPromise;
}

/** "@Name do X" hands the request to that agent as a task on its own branch. */
async function sendMention(text) {
  if (!text.trimStart().startsWith("@")) return false;
  if (!mentionAgents.length) { try { mentionAgents = (await getJson("/api/agents")).agents.filter((a) => a.enabled); } catch {} }
  const mention = matchAgentMention(text, mentionAgents);
  if (!mention) return false;
  const { agent, prompt } = mention;
  hideEmpty();
  log().append(h("div", { class: "msg-user" }, text));
  const note = h("div", { class: "msg-note" });
  log().append(note);
  try {
    const r = await sendJson("/api/tasks", { prompt, title: prompt.slice(0, 60), agentId: agent.id });
    note.append(formatText(tr("已交给 {0}，在独立分支 ", "Handed to {0} on branch "), [agentText(agent, "name")]), h("code", {}, r.task?.branch ?? ""), tr(" 上进行。", "."), " ", h("a", { href: "#tasks" }, tr("看任务", "Open tasks")));
  } catch (e) { note.classList.add("msg-error"); note.textContent = e.message; }
  scroll();
  return true;
}

async function send(text) {
  if (!text.trim() || busy) return;
  if (text.trim().startsWith("@") && (await sendMention(text))) return;
  setBusy(true);
  replyFinished = new Promise(resolve => { finishReply = resolve; });
  controller = new AbortController();
  hideEmpty();
  log().append(h("div", { class: "msg-user" }, text));
  const block = agentBlock();
  const request = { id: crypto.randomUUID(), sessionId, block, stopPromise: null, stopNote: null };
  currentRequest = request;
  let stopped = false;
  log().append(block.el);
  scroll();
  try {
    const res = await fetch("/api/chat", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sessionId: request.sessionId, requestId: request.id, text }), signal: controller.signal });
    if (res.status === 409) {
      const failure = await res.json().catch(() => ({}));
      if (failure.code === "CHAT_BUSY") {
        block.error(tr("这个对话仍在回复中，请等待完成或先停止。", "This chat still has a reply in progress. Wait for it to finish or stop it."));
        if (!$("chat-input").value) $("chat-input").value = text;
        return;
      }
      block.append(h("div", { class: "msg-error" }, t("agent.needsSetup"), " ", h("a", { href: "#settings/models" }, t("agent.openSettings"))));
      return;
    }
    if (res.status === 402) {
      block.append(h("div", { class: "msg-error" }, tr("今日预算已用完，新的请求暂停。", "Today's budget is used up; new requests are paused."), " ", h("a", { href: "#settings/budget" }, tr("调整预算", "Adjust the budget"))));
      return;
    }
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      block.error(t("agent.failed", { status: res.status, msg: body.slice(0, 200) }));
      return;
    }
    await readSse(res, (ev) => {
      switch (ev.type) {
        case "model":
          block.model(ev.model);
          setChatModel(ev);
          document.dispatchEvent(new CustomEvent("burt:model", { detail: ev }));
          break;
        case "text_delta": if (typeof ev.text === "string") block.text(ev.text); break;
        case "tool_use_start": block.toolStart(ev.toolUseId, ev.toolName); break;
        case "tool_result": block.toolEnd(ev.toolUseId, ev.isError, ev.isError && deniedTools.has(ev.toolName), ev.isError && typeof ev.result === "string" && /cancelled|canceled/i.test(ev.result)); deniedTools.delete(ev.toolName); break;
        case "stopped":
          stopped = true;
          if (request.stopNote) request.stopNote.textContent = tr("已停止", "Stopped");
          else block.append(h("div", { class: "msg-note" }, tr("已停止", "Stopped")));
          break;
        case "permission_request": block.append(permissionCard(ev)); break;
        case "permission_resolved": resolveCard(ev); break;
        case "message_complete":
          if (ev.message?.model) block.model(ev.message.model);
          if (ev.usage) { usage.input += (ev.usage.inputTokens ?? 0) + (ev.usage.cacheReadTokens ?? 0) + (ev.usage.cacheWriteTokens ?? 0); usage.output += ev.usage.outputTokens ?? 0; renderUsage(); }
          break;
        case "error": block.error(translateError(ev.error?.message ?? "Error")); break;
        default: break;
      }
      scroll();
    });
  } catch (e) {
    if (e.name === "AbortError") { stopped = true; block.append(h("div", { class: "msg-note" }, tr("已停止", "Stopped"))); }
    else block.error(t("agent.network", { msg: e.message }));
  } finally {
    block.done(stopped);
    setBusy(false);
    if (currentRequest === request) currentRequest = null;
    controller = null;
    finishReply?.(); finishReply = null;
    updateContextChip();
    $("chat-input").focus();
    scroll();
  }
}

async function loadHistory() {
  const id = sessionId, generation = sessionGeneration;
  try {
    const { messages = [] } = await getJson(`/api/chat/history?sessionId=${encodeURIComponent(id)}`);
    if (id !== sessionId || generation !== sessionGeneration) return;
    if (!messages.length) return;
    hideEmpty();
    for (const m of messages) {
      if (m.role === "user" && m.text.startsWith("[Summary of the earlier conversation]")) { log().append(h("div", { class: "msg-note" }, tr("较早的对话已压缩成摘要，可在「记忆」里查看。", "Earlier messages were compacted into a summary; see Memory."), " ", h("a", { href: "#memory" }, tr("查看", "View")))); continue; }
      if (m.role === "assistant" && m.text === "Understood — continuing from this summary." && !m.tools.length) continue;
      if (m.role === "user") { log().append(h("div", { class: "msg-user" }, m.text)); continue; }
      const block = agentBlock(m.model || "");
      if (m.text) block.text(m.text);
      (m.toolStates || m.tools.map((name, i) => ({ id: `h${i}`, name, status: "unknown" }))).forEach(tool => { block.toolStart(tool.id, tool.name); block.toolHistory(tool.id, tool.status); });
      block.done();
      log().append(block.el);
    }
    scroll();
  } catch {
    if (id === sessionId && generation === sessionGeneration) log().append(h("div", { class: "msg-error" }, tr("对话加载失败，请在历史对话中重新打开。", "Could not load this chat. Reopen it from History to retry.")));
  }
}

function resetLog() {
  sessionGeneration++;
  cards.clear(); deniedTools.clear();
  usage.input = 0; usage.output = 0; sessionCost = 0;
  renderUsage();
  for (const n of [...log().children]) if (n.id !== "chat-empty") n.remove();
  $("chat-empty").hidden = false;
  $("ctx-chip").hidden = true;
  $("ctx-chip").textContent = "";
}

async function newChat() {
  if (newChatPending) return;
  newChatPending = true;
  try {
    if (busy) { if (!await stopReply()) return; await replyFinished; }
    closeHistory();
    drafts.set(sessionId, $("chat-input").value);
    sessionId = crypto.randomUUID();
    try { localStorage.setItem(SESSION_KEY, sessionId); } catch {}
    resetLog();
    $("chat-input").value = "";
    $("chat-input").focus();
  } finally { newChatPending = false; }
}

/** Reopen an earlier conversation; its saved messages continue from where they stopped. */
async function switchSession(id) {
  if (busy || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) return;
  closeHistory();
  drafts.set(sessionId, $("chat-input").value);
  try { localStorage.setItem(SESSION_KEY, id); } catch {}
  sessionId = id;
  resetLog();
  $("chat-input").value = drafts.get(id) || "";
  await loadHistory();
  updateContextChip();
  $("chat-input").focus();
}

function closeHistory() {
  document.getElementById("chat-history-pop")?.remove();
  $("chat-history")?.setAttribute("aria-expanded", "false");
}

async function toggleHistory() {
  if (document.getElementById("chat-history-pop")) { closeHistory(); return; }
  const button = $("chat-history");
  const pop = h("div", { class: "chat-history-pop", id: "chat-history-pop", role: "menu", "aria-label": tr("历史对话", "History") },
    h("span", { class: "muted small" }, tr("加载中…", "Loading…")));
  button.closest(".agent-head").append(pop);
  button.setAttribute("aria-expanded", "true");
  let sessions = [];
  try { ({ sessions = [] } = await getJson("/api/chat/sessions")); }
  catch { pop.replaceChildren(h("span", { class: "muted small" }, tr("历史对话加载失败", "Could not load chat history"))); return; }
  if (document.getElementById("chat-history-pop") !== pop) return;
  pop.replaceChildren(...(sessions.length ? sessions.map(s => h("button", { type: "button", role: "menuitem", "aria-current": String(s.id === sessionId), onclick: () => switchSession(s.id) },
    h("span", { class: "ellipsis" }, s.title || tr("（无标题）", "(Untitled)")),
    h("span", { class: "muted small" }, `${ago(s.updatedAt)}${s.id === sessionId ? " · " + tr("当前", "Current") : ""}`)))
    : [h("span", { class: "muted small" }, tr("还没有保存的对话", "No saved chats yet"))]));
  pop.querySelector("button")?.focus();
  pop.addEventListener("keydown", event => {
    const buttons = [...pop.querySelectorAll('button[role="menuitem"]')];
    const at = buttons.indexOf(document.activeElement);
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key) || !buttons.length) return;
    event.preventDefault();
    const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 : (at + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
    buttons[next].focus();
  });
}

function mentionHint(input) {
  let pop = document.getElementById("mention-pop");
  const m = /^@(\S*)$/.exec(input.value);
  if (!m) { pop?.remove(); return; }
  const show = (list) => {
    pop?.remove();
    const items = list.filter((a) => agentText(a, "name").toLowerCase().startsWith(m[1].toLowerCase())).slice(0, 6);
    if (!items.length) return;
    pop = h("div", { class: "mention-pop", id: "mention-pop", role: "listbox" }, ...items.map((a) => h("button", { type: "button", role: "option", onclick: () => { input.value = `@${a.id} `; pop.remove(); input.focus(); } },
      h("b", {}, `@${agentText(a, "name")}`), h("span", { class: "muted small" }, agentText(a, "role")))),
      h("div", { class: "muted small mention-tip" }, tr("@ 某个智能体 = 交给它作为任务，在独立分支上做", "@agent hands the request to it as a task on its own branch")));
    $("composer").append(pop);
  };
  if (mentionAgents.length) show(mentionAgents);
  else getJson("/api/agents").then((r) => { mentionAgents = r.agents.filter((a) => a.enabled); show(mentionAgents); }).catch(() => {});
}

export function setChatModel(meta) {
  $("agent-model").textContent = meta.model ? `${meta.model} · ${providerName({ providerId: meta.provider, providerName: meta.providerName || meta.provider })}` : "";
}

export function initChat(meta) {
  setChatModel(meta);
  const input = $("chat-input");
  $("composer").addEventListener("submit", (e) => { e.preventDefault(); const v = input.value; if (busy || !v.trim()) return; input.value = ""; send(v); });
  input.addEventListener("keydown", (e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); $("composer").requestSubmit(); } });
  $("chat-new").addEventListener("click", newChat);
  $("chat-history").addEventListener("click", toggleHistory);
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && document.getElementById("chat-history-pop")) { closeHistory(); $("chat-history").focus(); } });
  document.addEventListener("click", (e) => { const pop = document.getElementById("chat-history-pop"); if (pop && !pop.contains(e.target) && !$("chat-history").contains(e.target)) closeHistory(); });
  const stop = h("button", { type: "button", class: "send stop", id: "chat-stop", hidden: true, "aria-label": tr("停止", "Stop"), onclick: stopReply }, h("i"));
  $("chat-send").before(stop);
  input.addEventListener("input", () => mentionHint(input));
  $("toggle-agent").addEventListener("click", () => {
    const agent = $("agent");
    agent.hidden = !agent.hidden;
    $("toggle-agent").setAttribute("aria-pressed", String(!agent.hidden));
  });
  $("chat-close").addEventListener("click", () => { $("agent").hidden = true; $("toggle-agent").setAttribute("aria-pressed", "false"); $("toggle-agent").focus(); });
  // The narrow chat drawer is opt-in so it does not cover inline reviews.
  const narrow = matchMedia("(max-width: 1100px)");
  let wideVisible = !$("agent").hidden;
  const responsiveChat = () => {
    $("agent").hidden = narrow.matches || !wideVisible;
    $("toggle-agent").setAttribute("aria-pressed", String(!$("agent").hidden));
  };
  narrow.addEventListener("change", () => {
    if (narrow.matches) wideVisible = !$("agent").hidden;
    responsiveChat();
  });
  responsiveChat();
  document.addEventListener("burt:lang", () => {
    closeHistory();
    renderUsage(); updateContextChip();
    for (const el of document.querySelectorAll(".perm-reason[data-reason]")) el.textContent = reasonText(el.dataset.reason);
    for (const card of document.querySelectorAll(".perm[data-tool-name]")) card.setAttribute("aria-label", t("perm.title", { tool: card.dataset.toolName }));
  });
  loadHistory();
  updateContextChip();
}
