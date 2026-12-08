import { agentText, matchAgentMention } from "./agent-labels.js";
// Agent chat: streaming replies, tool activity, permission cards, token usage, history.
import { getJson, readSse, sendJson, h, icon, ICONS, projectPath, projectPrefix, workspaceStorageKey } from "./api.js";
import { t, tr, formatText, applyI18n, bindI18n, lang, translateError } from "./i18n.js";
import { confirmRemoval, reasonText, ago } from "./ui.js";
import { providerName } from "./providers.js";
import { closeChatReferencePicker, referenceAuthor, showChatReferencePicker } from "./chat-reference-picker.js";
import { tokenActivity, toolActivityGroup, toolActivityRow } from "./tool-activity.js";
import { formatChatMarkdown } from "./chat-markdown.js";
import { approvalToolName } from "./approval-data.js";
import { showWorkspaceMode } from "./workspace.js";
import { listenWorkspaceEvents } from "./workspace-events.js";

const $ = (id) => document.getElementById(id);
const SESSION_KEY = workspaceStorageKey("burt-web-session");

const sessions = new Map();
let selectedChat;
let creatingChat = false;
const chatRemovals = typeof BroadcastChannel === "function" ? new BroadcastChannel("burt:deleted-chats") : null;

function chatState(id) {
  if (!sessions.has(id)) sessions.set(id, {
    id, transcript: h("div", { class: "chat-transcript" }), draft: "", scrollTop: 0,
    loaded: false, loading: null, historyError: null, request: null, mentioning: false,
    permissionMode: "ask", modeSaving: false, modeError: false,
    references: [], relaySeen: new Set(), relayRefresh: false,
  });
  return sessions.get(id);
}

const validChatId = id => typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id);
const visible = chat => chat === selectedChat && !document.hidden && !window.frameElement?.hidden
  && !$("view-workspace").hidden && !$("agent").hidden;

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
function appendMessage(chat, node) {
  chat.transcript.append(node);
  if (chat === selectedChat) $("chat-empty").hidden = true;
}

function referenceDetails(quote) {
  return h("details", { class: "chat-reference-detail" },
    h("summary", {}, h("span", { class: "ellipsis" }, `${quote.title || t("reference.untitled")} · ${referenceAuthor(quote.role)}`)),
    h("blockquote", {}, quote.text),
    h("a", { href: `#workspace/chat/${encodeURIComponent(quote.sessionId)}`, onclick: event => {
      if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      navigateToChat(quote.sessionId);
    } }, t("reference.openSource")));
}

function chatLink(link, key) {
  return bindI18n(h("a", { class: "chat-relay-link", href: `#workspace/chat/${encodeURIComponent(link.sessionId)}`, onclick: event => {
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    navigateToChat(link.sessionId);
  } }), key, { name: link.title || t("reference.untitled") });
}

function formatMessageTime(node, date) {
  const time = new Intl.DateTimeFormat(lang(), { timeStyle: "short" }).format(date);
  const today = date.toDateString() === new Date().toDateString();
  node.textContent = today ? time : new Intl.DateTimeFormat(lang(), { dateStyle: "medium", timeStyle: "short" }).format(date);
  node.title = new Intl.DateTimeFormat(lang(), { dateStyle: "long", timeStyle: "long" }).format(date);
  node.setAttribute("aria-label", node.title);
}

function setMessageTime(host, at) {
  const date = typeof at === "number" ? new Date(at) : null;
  if (!date || !Number.isFinite(date.getTime())) {
    host.hidden = true;
    return;
  }
  host.hidden = false;
  const label = h("time", { datetime: date.toISOString() });
  formatMessageTime(label, date);
  host.replaceChildren(label);
}

function userMessage(text, references = [], link, at) {
  const stamp = h("span", { class: "msg-time" });
  setMessageTime(stamp, at);
  const bubble = h("div", { class: "chat-user-bubble" }, link ? chatLink(link, "relay.from") : null, h("div", {}, text));
  if (references.length) bubble.append(h("div", { class: "chat-reference-sent" }, references.map(referenceDetails)));
  return h("div", { class: "msg-user chat-user-message" }, bubble, stamp);
}

function renderReferenceDraft() {
  const chat = selectedChat;
  const container = $("chat-reference-draft");
  container.hidden = chat.references.length === 0;
  container.replaceChildren(...chat.references.map((quote, index) => h("div", { class: "chat-reference-draft-row" },
    referenceDetails(quote),
    h("button", { type: "button", class: "icon-btn chat-reference-remove", "aria-label": t("reference.remove"), onclick: () => {
      chat.references = chat.references.filter((_, i) => i !== index);
      renderReferenceDraft();
    } }, icon(ICONS.close, 14)))));
}

function scroll(chat) {
  if (visible(chat)) log().scrollTop = log().scrollHeight;
  else chat.scrollTop = null;
}

/** Keep replies and activity in chronological order, with turn metadata below. */
function agentBlock(model = "", at, pending = false) {
  const modelLabel = h("span", { hidden: !model }, model);
  const tokens = tokenActivity("tool.turnTokens");
  const stamp = h("span", { class: "msg-time", hidden: pending });
  if (!pending) setMessageTime(stamp, at);
  const meta = h("div", { class: "chat-reply-meta" }, stamp, modelLabel, tokens.node);
  const col = h("div", { class: "body-col" }, meta);
  const el = h("div", { class: "msg-agent chat-reply" }, col);
  let text = null;
  let tools = null;
  const typing = h("div", { class: "typing", "aria-label": "…" }, h("i"), h("i"), h("i"));
  meta.before(typing);
  const toolRows = new Map();
  function finishText() {
    if (!text) return;
    formatChatMarkdown(text);
    text = null;
  }
  function setToolState(id, state) {
    const row = toolRows.get(id);
    if (row) { row.update(state); row.group.refresh(); }
  }
  function toolStart(id, name, action, state = "preparing", detail) {
    typing.remove();
    if (!tools) { finishText(); tools = toolActivityGroup(); meta.before(tools.node); }
    const row = toolActivityRow(name, action, state, detail);
    tools.append(row.node);
    toolRows.set(id, { ...row, group: tools });
  }
  return {
    el,
    tokens,
    time(value) { if (stamp.hidden && typeof value === "number") setMessageTime(stamp, value); },
    beginModel() { typing.remove(); tokens.setCounting(true); },
    model(id) { modelLabel.hidden = !id; modelLabel.textContent = id || ""; },
    text(s, complete = false) {
      typing.remove();
      if (!text) { text = h("div", { class: "msg-text" }); meta.before(text); tools = null; }
      text.textContent += s;
      if (complete) finishText();
    },
    toolStart,
    toolExecution(id, name, action, detail) {
      const row = toolRows.get(id);
      if (row) { row.update("running", action, detail); row.group.refresh(); }
      else toolStart(id, name, action, "running", detail);
    },
    toolEnd(id, isError, denied, cancelled = false) {
      setToolState(id, cancelled ? "cancelled" : denied ? "denied" : isError ? "error" : "done");
    },
    setToolState,
    approval(id, name, card) {
      if (!toolRows.has(id)) toolStart(id, name, undefined, "waiting");
      const row = toolRows.get(id);
      row.node.dataset.approval = "";
      row.node.append(card);
      setToolState(id, "waiting");
    },
    resolveApproval(id, card, label, state) {
      const row = toolRows.get(id);
      const focused = card.contains(document.activeElement);
      card.remove();
      if (!row) return;
      delete row.node.dataset.approval;
      if (label) row.showDecision(label);
      setToolState(id, state);
      if (focused) {
        if (!row.group.toggle.hidden) row.group.toggle.focus({ preventScroll: true });
        else $("chat-input").focus({ preventScroll: true });
      }
    },
    append(node) { typing.remove(); finishText(); meta.before(node); tools = null; },
    done(cancelled = false) {
      finishText();
      typing.remove();
      tokens.setCounting(false);
      for (const [id, row] of toolRows) {
        if (["preparing", "running", "waiting"].includes(row.node.dataset.state)) setToolState(id, cancelled ? "cancelled" : "unknown");
      }
    },
    error(msg) { if (stamp.hidden) setMessageTime(stamp, Date.now()); this.append(h("div", { class: "msg-error" }, msg)); },
  };
}

function permissionCard(request, ev) {
  const memory = ev.toolName === "obsidian_memory";
  const title = memory ? "obsidian.confirm" : "perm.title";
  const tool = approvalToolName(ev.toolName);
  const headingId = "permission-heading-" + ev.requestId;
  const status = h("div", { class: "perm-status", role: "status" });
  const actions = h("div", { class: "perm-actions" });
  const card = h("div", { class: "perm chat-approval", role: "group", "data-tool-name": ev.toolName, "aria-labelledby": headingId },
    h("div", { class: "perm-head" }, icon(ICONS.shield, 16), bindI18n(h("span", { id: headingId }), title, { tool })),
    memory ? h("div", { class: "small muted" }, t(ev.impact?.kind === "file-write" ? "obsidian.create" : "obsidian.update", { path: ev.impact?.files?.[0] })) : null,
    h("code", {}, ev.summary ?? ""),
    actions,
    ev.reason ? h("details", { class: "chat-approval-reason" }, bindI18n(h("summary", {}), "perm.why"),
      h("div", { class: "perm-reason", "data-reason": ev.reason }, reasonText(ev.reason))) : null,
    status);
  const choose = async (decision, scope) => {
    for (const b of actions.querySelectorAll("button")) b.disabled = true;
    bindI18n(status, "perm.sending");
    try {
      await sendJson(`/api/permissions/${encodeURIComponent(ev.requestId)}`, { decision, scope });
    } catch (e) {
      if (!request.cards.has(ev.requestId)) return;
      if (e.status === 404 || String(e.message).includes("404") || String(e.message).includes("No pending")) bindI18n(status, "perm.expired");
      else { bindI18n(status, "perm.sendFailed", { msg: e.message }); for (const b of actions.querySelectorAll("button")) b.disabled = false; }
    }
  };
  actions.append(
    bindI18n(h("button", { type: "button", class: "btn primary small", onclick: () => choose("allow", "once") }), memory ? "obsidian.save" : "perm.allowOnce"),
  );
  if (tool && !memory && (!ev.scopes || ev.scopes.includes("session"))) actions.append(
    bindI18n(h("button", { type: "button", class: "btn small", onclick: () => choose("allow", "session") }), "perm.allowSession", { tool }));
  actions.append(bindI18n(h("button", { type: "button", class: memory ? "btn small" : "btn danger small", onclick: () => choose("deny", "once") }), memory ? "obsidian.skip" : "perm.deny"));
  request.cards.set(ev.requestId, { card, toolUseId: ev.toolUseId });
  return card;
}

function localizedObsidianResult(value) {
  const prefix = "Saved to Obsidian: ";
  if (value.startsWith(prefix)) return t("obsidian.saved", { path: value.slice(prefix.length) });
  return value.startsWith("OBSIDIAN_") ? translateError(value) : value;
}

function renderComposer() {
  const { request, loaded, mentioning, permissionMode, modeSaving, modeError } = selectedChat;
  const loading = !loaded && selectedChat.loading;
  const waiting = Boolean(request?.cards.size);
  const status = $("chat-status");
  status.toggleAttribute("data-waiting", waiting && !request.stopPromise);
  const mode = request?.permissionMode ?? permissionMode;
  const hint = mode === "auto" ? "agent.autoHint" : "agent.hint";
  bindI18n(status, request?.stopPromise ? "agent.stopping" : waiting ? "agent.waiting" : hint);
  const selector = $("chat-permission-mode");
  selector.value = permissionMode;
  selector.disabled = Boolean(loading || modeSaving);
  $("chat-permission-error").hidden = !modeError;
  $("chat-permission-next").hidden = !request || request.permissionMode === permissionMode;
  $("chat-send").hidden = Boolean(request);
  $("chat-send").disabled = Boolean(loading || mentioning || modeSaving);
  const referencesLocked = Boolean(request && !request.accepted);
  $("chat-reference-add").disabled = Boolean(loading || referencesLocked);
  $("chat-delete").disabled = Boolean(loading || request || mentioning || modeSaving);
  for (const remove of $("chat-reference-draft").querySelectorAll("button")) remove.disabled = referencesLocked;
  const stop = $("chat-stop");
  stop.hidden = !request;
  stop.disabled = Boolean(request?.stopPromise);
  stop.setAttribute("aria-label", request?.stopPromise ? t("agent.stopping") : tr("停止", "Stop"));
}

async function changePermissionMode(event) {
  const chat = selectedChat;
  const permissionMode = event.currentTarget.value;
  if ((!chat.loaded && chat.loading) || chat.modeSaving || permissionMode === chat.permissionMode) return;
  chat.modeSaving = true;
  chat.modeError = false;
  renderComposer();
  try {
    const saved = await sendJson("/api/chat/permission-mode", { sessionId: chat.id, permissionMode }, "PUT");
    chat.permissionMode = saved.permissionMode === "auto" ? "auto" : "ask";
  } catch {
    chat.modeError = true;
  } finally {
    chat.modeSaving = false;
    if (chat === selectedChat) renderComposer();
  }
}

function resolveCard(request, ev) {
  const { cards, deniedTools, block } = request;
  const c = cards.get(ev.requestId);
  if (!c) return;
  let state = "unknown", label = "perm.interrupted";
  if (ev.cancelled) {
    state = "cancelled";
    label = undefined;
  } else if (ev.decision === "allow") {
    state = "preparing";
    const labels = { once: "perm.allowedOnce", run: "perm.allowedRun", session: "perm.allowedSession" };
    label = labels[ev.scope] || labels.once;
  } else if (ev.decision === "deny") {
    state = "denied";
    label = undefined;
    deniedTools.add(c.toolUseId);
  }
  cards.delete(ev.requestId);
  block.resolveApproval(c.toolUseId, c.card, label, state);
}

let mentionAgents = [];
async function stopReply() {
  const chat = selectedChat;
  const request = chat.request;
  if (!request || request.stopPromise) return;
  request.stopNote = request.relay ? bindI18n(h("div", { class: "msg-note", role: "status" }), "agent.stopping")
    : h("div", { class: "msg-note", role: "status" }, tr("正在停止，等待命令退出…", "Stopping; waiting for commands to exit…"));
  request.block.append(request.stopNote);
  // Keep reading the reply until the server delivers final tool results and releases its session.
  request.stopPromise = sendJson("/api/chat/cancel", { sessionId: chat.id, requestId: request.id }).catch(error => {
    if (chat.request !== request) return;
    request.stopNote.remove();
    request.stopNote = null;
    request.block.error(formatText(tr("停止失败：{0}", "Could not stop: {0}"), [translateError(error.message)]));
    request.stopPromise = null;
    if (chat === selectedChat) renderComposer();
  });
  renderComposer();
}

/** "@Name do X" hands the request to that agent as a task on its own branch. */
async function sendMention(chat, text) {
  if (!text.trimStart().startsWith("@")) return false;
  if (!mentionAgents.length) { try { mentionAgents = (await getJson("/api/agents")).agents.filter((a) => a.enabled); } catch {} }
  const mention = matchAgentMention(text, mentionAgents);
  if (!mention) return false;
  const { agent, prompt } = mention;
  appendMessage(chat, userMessage(text, [], undefined, Date.now()));
  const note = h("div", { class: "msg-note" });
  appendMessage(chat, note);
  try {
    const r = await sendJson("/api/tasks", { prompt, title: prompt.slice(0, 60), agentId: agent.id });
    note.append(formatText(tr("已交给 {0}，在独立分支 ", "Handed to {0} on branch "), [agentText(agent, "name")]), h("code", {}, r.task?.branch ?? ""), tr(" 上进行。", "."), " ", h("a", { href: "#tasks" }, tr("看任务", "Open tasks")));
  } catch (e) { note.classList.add("msg-error"); note.textContent = e.message; }
  scroll(chat);
  return true;
}

const relayErrors = {
  CHAT_RELAY_MISSING: "relay.missing", CHAT_RELAY_SELF: "relay.self", CHAT_RELAY_QUESTION: "relay.question",
  CHAT_RELAY_CYCLE: "relay.cycle", CHAT_RELAY_FAILED: "relay.failed", CHAT_RELAY_TIMEOUT: "relay.timeout", CHAT_RELAY_BUDGET: "relay.budget",
};

function prepareDraft(chat, text) {
  if (chat === selectedChat && !$("chat-input").value) $("chat-input").value = text;
  else if (chat !== selectedChat && !chat.draft) chat.draft = text;
}

async function send(chat, text, targetChatId) {
  const references = chat.references;
  if (!references.length && text.trim().startsWith("@")) {
    chat.mentioning = true;
    renderComposer();
    try { if (await sendMention(chat, text)) return; }
    finally {
      chat.mentioning = false;
      if (chat === selectedChat) renderComposer();
    }
  }
  const block = agentBlock("", undefined, true);
  const request = { id: crypto.randomUUID(), permissionMode: chat.permissionMode, accepted: false,
    block, stopPromise: null, stopNote: null, cards: new Map(), deniedTools: new Set() };
  chat.request = request;
  if (chat === selectedChat) { closeHistory(); renderComposer(); }
  let stopped = false, turnTokens = 0, choosing = false, relayStatus = null, relayFailed = false;
  const submitted = userMessage(text, references, undefined, Date.now());
  appendMessage(chat, submitted);
  appendMessage(chat, block.el);
  scroll(chat);
  try {
    const res = await fetch(projectPath("/api/chat"), {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: chat.id, requestId: request.id, text, expectedPermissionMode: request.permissionMode,
        targetChatId,
        references: references.map(({ sessionId, id, start, end }) => ({ sessionId, id, start, end })) }),
    });
    if (res.status === 410) { forgetChat(chat.id); return; }
    if (res.status === 409) {
      const failure = await res.json().catch(() => ({}));
      if (failure.code === "CHAT_RELAY_CHOOSE" && Array.isArray(failure.candidates)) {
        choosing = true;
        const options = h("div", { class: "chat-relay-options" },
          h("p", { class: "msg-note" }, t("relay.choose")), ...failure.candidates.map(candidate => {
            const updated = new Date(candidate.updatedAt).toLocaleString();
            const choice = h("button", { type: "button", class: "btn small", onclick: () => {
              if (chat.request) return;
              options.closest(".msg-agent")?.remove();
              submitted.remove();
              void send(chat, text, candidate.id);
            } }, t("relay.ask", { name: candidate.title }));
            return h("div", {}, choice, chatLink({ sessionId: candidate.id, title: updated }, "relay.inspect"));
          }));
        block.append(options);
        return;
      }
      if (failure.code === "CHAT_REFERENCE_CHANGED") { block.error(t("reference.changed")); return; }
      if (failure.code === "CHAT_PERMISSION_MODE_CHANGED" || failure.code === "CHAT_BUSY") {
        if (failure.code === "CHAT_PERMISSION_MODE_CHANGED") {
          if (!chat.modeSaving && chat.permissionMode === request.permissionMode) chat.permissionMode = failure.permissionMode === "auto" ? "auto" : "ask";
          block.error(t("agent.modeChanged"));
        } else block.error(tr("这个对话仍在回复中，请等待完成或先停止。", "This chat still has a reply in progress. Wait for it to finish or stop it."));
        if (chat === selectedChat && !$("chat-input").value) $("chat-input").value = text;
        else if (chat !== selectedChat && !chat.draft) chat.draft = text;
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
      const failure = await res.text().catch(() => "");
      let code;
      try { code = JSON.parse(failure).code; } catch {}
      if (relayErrors[code]) { relayFailed = true; block.error(t(relayErrors[code])); return; }
      const invalidReference = code === "CHAT_REFERENCE_INVALID";
      block.error(invalidReference ? t("reference.invalid") : t("agent.failed", { status: res.status, msg: failure.slice(0, 200) }));
      return;
    }
    await readSse(res, (ev) => {
      switch (ev.type) {
        case "command_accepted":
          request.accepted = true;
          setMessageTime(submitted.querySelector(".msg-time"), ev.userCreatedAt);
          break;
        case "obsidian_result": block.text(localizedObsidianResult(ev.result), true); break;
        case "obsidian_sources":
          block.append(h("details", { class: "chat-reference-detail obsidian-sources" },
            h("summary", {}, t("obsidian.sources", { n: ev.paths.length })),
            h("ul", { class: "small muted" }, ev.paths.map(path => h("li", {}, path)))));
          break;
        case "model":
          if (typeof ev.userCreatedAt === "number") setMessageTime(submitted.querySelector(".msg-time"), ev.userCreatedAt);
          request.accepted = true;
          if (references.length && !request.relay) chat.references = [];
          block.model(ev.model);
          if (chat === selectedChat) {
            renderReferenceDraft();
            renderComposer();
            setChatModel(ev);
            document.dispatchEvent(new CustomEvent("burt:model", { detail: ev }));
          }
          break;
        case "stream_start": block.time(ev.createdAt); block.beginModel(); break;
        case "chat_relay":
          request.relay = true;
          if (!relayStatus) { relayStatus = h("div", { class: "msg-note", role: "status" }); block.append(relayStatus); }
          bindI18n(relayStatus, ev.phase === "waiting" ? "relay.waiting" : "relay.asking", { name: ev.link.title });
          break;
        case "chat_relay_result": {
          relayStatus?.remove();
          block.append(chatLink(ev.link, "relay.answer"));
          chat.relaySeen.add(ev.link.exchangeId);
          if (references.length) {
            chat.references = [];
            if (chat === selectedChat) renderReferenceDraft();
          }
          const target = sessions.get(ev.link.sessionId);
          if (target) refreshRelay(target);
          break;
        }
        case "chat_relay_error":
          relayFailed = true;
          relayStatus?.remove();
          block.error(t(relayErrors[ev.code] ?? "relay.failed"));
          break;
        case "text_delta": if (typeof ev.text === "string") block.text(ev.text); break;
        case "tool_use_start": block.toolStart(ev.toolUseId, ev.toolName); break;
        case "tool_execution": block.toolExecution(ev.toolUseId, ev.toolName, ev.action, ev.detail); break;
        case "tool_execution_result": block.toolEnd(ev.toolUseId, ev.isError, request.deniedTools.has(ev.toolUseId), ev.cancelled); break;
        case "tool_result": block.toolEnd(ev.toolUseId, ev.isError, ev.isError && request.deniedTools.delete(ev.toolUseId), ev.isError && typeof ev.result === "string" && /cancelled|canceled/i.test(ev.result)); break;
        case "stopped":
          stopped = true;
          relayStatus?.remove();
          if (request.stopNote) request.stopNote.textContent = tr("已停止", "Stopped");
          else block.append(h("div", { class: "msg-note" }, tr("已停止", "Stopped")));
          break;
        case "permission_request":
          block.approval(ev.toolUseId, ev.toolName === "obsidian_memory" ? "Obsidian" : ev.toolName, permissionCard(request, ev));
          if (chat === selectedChat) renderComposer();
          break;
        case "permission_resolved":
          resolveCard(request, ev);
          if (chat === selectedChat) renderComposer();
          break;
        case "message_complete":
          block.tokens.setCounting(false);
          block.time(ev.message?.createdAt);
          if (ev.message?.model) block.model(ev.message.model);
          if (ev.usage) {
            const input = (ev.usage.inputTokens ?? 0) + (ev.usage.cacheReadTokens ?? 0) + (ev.usage.cacheWriteTokens ?? 0);
            const output = ev.usage.outputTokens ?? 0;
            turnTokens += input + output;
            block.tokens.setCount(turnTokens);
          }
          break;
        case "error": block.error(translateError(ev.error?.message ?? "Error")); break;
        default: break;
      }
      scroll(chat);
    });
  } catch (e) {
    if (e.name === "AbortError") { stopped = true; block.append(h("div", { class: "msg-note" }, tr("已停止", "Stopped"))); }
    else block.error(t("agent.network", { msg: e.message }));
  } finally {
    for (const requestId of request.cards.keys()) resolveCard(request, { requestId, cancelled: stopped });
    block.done(stopped);
    chat.request = null;
    if (!request.accepted && references.length && !choosing) {
      submitted.remove();
      prepareDraft(chat, text);
    }
    if (relayFailed || (stopped && request.relay)) prepareDraft(chat, text);
    if (chat === selectedChat) renderComposer();
    scroll(chat);
    if (chat.relayRefresh && visible(chat)) loadHistory(chat, true);
  }
}

function refreshRelay(chat) {
  chat.relayRefresh = true;
  if (visible(chat)) loadHistory(chat, true);
}

function loadHistory(chat, checkRelay = false) {
  if ((chat.loaded && !checkRelay) || chat.loading || chat.request) return;
  chat.relayRefresh = false;
  const isRefresh = chat.loaded;
  chat.historyError?.remove();
  chat.loading = getJson(`/api/chat/history?sessionId=${encodeURIComponent(chat.id)}`).then(({ messages = [], permissionMode }) => {
    if (isRefresh && !messages.some(message => message.chatLink && !chat.relaySeen.has(message.chatLink.exchangeId))) return;
    if (isRefresh && chat.request) { chat.relayRefresh = true; return; }
    if (isRefresh) chat.transcript.replaceChildren();
    if (!isRefresh) chat.permissionMode = permissionMode === "auto" ? "auto" : "ask";
    let block, blockModel;
    for (const m of messages) {
      if (m.chatLink) chat.relaySeen.add(m.chatLink.exchangeId);
      if (m.role === "user") { block?.done(); block = null; blockModel = ""; }
      if (m.role === "user" && m.text.startsWith("[Summary of the earlier conversation]")) { appendMessage(chat, h("div", { class: "msg-note" }, tr("较早的对话已压缩成摘要，可在「记忆」里查看。", "Earlier messages were compacted into a summary; see Memory."), " ", h("a", { href: "#memory" }, tr("查看", "View")))); continue; }
      if (m.role === "assistant" && m.text === "Understood — continuing from this summary." && !m.tools.length) continue;
      if (m.role === "user") { appendMessage(chat, userMessage(m.text, m.references, m.chatLink, m.createdAt)); continue; }
      const model = m.model || blockModel || "";
      if (!block || blockModel !== model) {
        block?.done();
        block = agentBlock(model, m.createdAt);
        blockModel = model;
        appendMessage(chat, block.el);
      }
      block.time(m.createdAt);
      if (m.chatLink) block.append(chatLink(m.chatLink, "relay.answer"));
      if (m.text) block.text(localizedObsidianResult(m.text), true);
      (m.toolStates || m.tools.map((name, i) => ({ id: `h${i}`, name, status: "unknown" })))
        .forEach(tool => block.toolStart(tool.id, tool.name, tool.action, tool.status, tool.detail));
    }
    block?.done();
    chat.loaded = true;
    scroll(chat);
  }).catch(error => {
    if (error.status === 410) { forgetChat(chat.id); return; }
    if (isRefresh) return;
    chat.historyError = h("div", { class: "msg-error" }, tr("对话加载失败，请在历史对话中重新打开。", "Could not load this chat. Reopen it from History to retry."));
    appendMessage(chat, chat.historyError);
  }).finally(() => {
    chat.loading = null;
    if (chat === selectedChat) renderComposer();
    if (chat.relayRefresh && visible(chat)) loadHistory(chat, true);
  });
}

export async function createConversation(projectId = null) {
  const root = projectId ? `/projects/${projectId}` : projectPrefix;
  const response = await fetch(root + "/api/chat/sessions", { method: "POST" });
  if (!response.ok) throw new Error(t("agent.createFailed"));
  const { id } = await response.json();
  if (!validChatId(id)) throw new Error(t("agent.createFailed"));
  return id;
}

export function confirmChatDeletion(trigger, id, projectId = null) {
  confirmRemoval(trigger, {
    title: tr("删除这段聊天？", "Delete this chat?"),
    body: tr("这会永久删除聊天消息和运行内容。用量统计和其他聊天中已保存的引用会保留。", "Chat messages and run content will be permanently deleted. Usage totals and quotes already saved in other chats will be kept."),
    label: t("agent.delete"),
    async remove() {
      const root = projectId ? `/projects/${projectId}` : projectPrefix;
      const response = await fetch(`${root}/api/chat/sessions?sessionId=${encodeURIComponent(id)}`, { method: "DELETE" });
      if (response.status === 409) throw new Error(tr("请先停止这段聊天的回复，再删除。", "Stop the reply before deleting this chat."));
      if (!response.ok) throw new Error(tr("无法删除聊天，请重试。", "Could not delete the chat. Try again."));
      if (root === projectPrefix) forgetChat(id);
      chatRemovals?.postMessage({ root, id });
    },
  });
}

function forgetChat(id) {
  if (!selectedChat) return;
  const active = selectedChat.id === id;
  sessions.delete(id);
  for (const chat of sessions.values()) chat.references = chat.references.filter(quote => quote.sessionId !== id);
  closeHistory();
  closeChatReferencePicker();
  if (active) {
    const next = crypto.randomUUID();
    switchSession(next);
    if (visible(selectedChat)) navigateToChat(next);
    else if (location.hash === `#workspace/chat/${id}`) history.replaceState(history.state, "", "#workspace");
  } else renderReferenceDraft();
}

function navigateToChat(id) {
  closeHistory();
  const route = `workspace/chat/${id}`;
  if (projectPrefix && window.frameElement) {
    window.parent.postMessage({ type: "burt:project-open", id: projectPrefix.split("/").at(-1), route }, location.origin);
  } else if (location.hash !== "#" + route) location.hash = route;
  else openProjectChat(id);
}

async function newChat() {
  if (creatingChat) return;
  const previous = selectedChat;
  creatingChat = true;
  $("chat-new").disabled = true;
  try {
    const id = await createConversation();
    if (visible(previous)) navigateToChat(id);
  } catch {
    appendMessage(previous, h("div", { class: "msg-error" }, t("agent.createFailed")));
  } finally {
    creatingChat = false;
    $("chat-new").disabled = false;
  }
}

function switchSession(id) {
  const next = chatState(id);
  if (selectedChat && selectedChat !== next) {
    $("chat-actions").open = false;
    closeChatReferencePicker();
    selectedChat.draft = $("chat-input").value;
    if (visible(selectedChat)) selectedChat.scrollTop = log().scrollTop;
    document.getElementById("mention-pop")?.remove();
  }
  if (next !== selectedChat) {
    selectedChat = next;
    try { localStorage.setItem(SESSION_KEY, id); } catch {}
    const empty = $("chat-empty");
    empty.hidden = next.transcript.childElementCount > 0;
    applyI18n(next.transcript);
    log().replaceChildren(empty, next.transcript);
    log().scrollTop = next.scrollTop ?? log().scrollHeight;
    $("chat-input").value = next.draft;
    renderReferenceDraft();
  }
  loadHistory(next, next.relayRefresh);
  renderComposer();
}

export function openProjectChat(id) {
  if (!validChatId(id)) return;
  const changing = selectedChat.id !== id || $("agent").hidden;
  showWorkspaceMode("chat");
  switchSession(id);
  if (changing && visible(selectedChat) && !selectedChat.request && !matchMedia("(max-width: 760px)").matches) {
    $("chat-input").focus();
  }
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
  pop.replaceChildren(...(sessions.length ? sessions.map(s => h("button", { type: "button", role: "menuitem", "aria-current": String(s.id === selectedChat.id), onclick: () => navigateToChat(s.id) },
    h("span", { class: "ellipsis" }, s.title || t("agent.new")),
    h("span", { class: "muted small" }, `${ago(s.updatedAt)}${s.id === selectedChat.id ? " · " + tr("当前", "Current") : ""}`)))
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
  const chat = selectedChat;
  const show = (list) => {
    if (chat !== selectedChat || input.value !== m[0]) return;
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
  const label = $("agent-model");
  const provider = providerName({ providerId: meta.provider, providerName: meta.providerName || meta.provider });
  const name = meta.model ? [meta.model, provider].filter(Boolean).join(" · ") : "";
  label.textContent = name;
  label.title = name;
  label.hidden = !name;
}

export function initChat(meta) {
  setChatModel(meta);
  const input = $("chat-input");
  $("composer").addEventListener("submit", event => {
    event.preventDefault();
    const chat = selectedChat;
    if (chat.request || (!chat.loaded && chat.loading) || chat.mentioning || chat.modeSaving || !input.value.trim()) return;
    const text = input.value;
    input.value = "";
    void send(chat, text);
  });
  input.addEventListener("keydown", (e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); $("composer").requestSubmit(); } });
  $("chat-new").addEventListener("click", newChat);
  $("chat-history").addEventListener("click", toggleHistory);
  const actions = $("chat-actions");
  actions.addEventListener("toggle", () => { if (actions.open) closeHistory(); });
  $("chat-history").addEventListener("click", () => { actions.open = false; });
  $("chat-permission-mode").addEventListener("change", changePermissionMode);
  $("chat-reference-add").addEventListener("click", () => {
    actions.open = false;
    const chat = selectedChat;
    showChatReferencePicker(chat.id, chat.references, references => {
      chat.references = references;
      if (chat === selectedChat) renderReferenceDraft();
    });
  });
  $("chat-delete").addEventListener("click", () => {
    actions.open = false;
    confirmChatDeletion(actions.querySelector("summary"), selectedChat.id);
  });
  chatRemovals?.addEventListener("message", ({ data }) => {
    if (data?.root === projectPrefix && validChatId(data.id)) forgetChat(data.id);
  });
  document.addEventListener("keydown", event => {
    if (event.key === "Escape" && actions.open) {
      actions.open = false;
      actions.querySelector("summary").focus();
    }
  });
  document.addEventListener("click", event => {
    if (actions.open && !actions.contains(event.target)) actions.open = false;
  });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && document.getElementById("chat-history-pop")) { closeHistory(); $("chat-history").focus(); } });
  document.addEventListener("click", (e) => { const pop = document.getElementById("chat-history-pop"); if (pop && !pop.contains(e.target) && !$("chat-history").contains(e.target)) closeHistory(); });
  const stop = h("button", { type: "button", class: "send stop", id: "chat-stop", hidden: true, "aria-label": tr("停止", "Stop"), onclick: stopReply }, h("i"));
  $("chat-send").before(stop);
  input.addEventListener("input", () => mentionHint(input));
  document.addEventListener("burt:workspace-mode", event => {
    if (event.detail === "chat" && selectedChat.scrollTop === null) scroll(selectedChat);
  });
  const mobile = matchMedia("(max-width: 760px)");
  const updatePlaceholder = () => { input.placeholder = mobile.matches ? tr("发消息给 Burt…", "Message Burt…") : t("agent.placeholder"); };
  mobile.addEventListener("change", updatePlaceholder);
  updatePlaceholder();
  document.addEventListener("burt:lang", () => {
    updatePlaceholder();
    closeHistory();
    actions.open = false;
    closeChatReferencePicker();
    renderReferenceDraft();
    renderComposer();
    for (const chat of sessions.values()) for (const time of chat.transcript.querySelectorAll(".msg-time time")) formatMessageTime(time, new Date(time.dateTime));
    for (const el of document.querySelectorAll(".perm-reason[data-reason]")) el.textContent = reasonText(el.dataset.reason);
    for (const card of document.querySelectorAll(".perm[data-tool-name]")) card.setAttribute("aria-label", t("perm.title", { tool: card.dataset.toolName }));
  });
  const routed = /^#workspace\/chat\/([A-Za-z0-9_-]{1,128})$/.exec(location.hash)?.[1];
  switchSession(routed || loadSessionId());
  listenWorkspaceEvents(event => {
    if (event.type === "chat_history") {
      const chat = sessions.get(event.sessionId);
      if (chat) refreshRelay(chat);
    } else if (event.type === "resync" && !event.fallback && selectedChat) {
      refreshRelay(selectedChat);
    }
  });
}
