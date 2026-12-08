import { getJson, h, icon, ICONS, sendJson } from "./api.js";
import { lang, t, tr } from "./i18n.js";
import { agentAvatar, duration } from "./ui.js";
import { formatChatMarkdown } from "./chat-markdown.js";
import { localSetupLabel, showLocalAgentSetup } from "./local-agent-setup.js";

export const localPages = {
  "local-agents": { label: () => tr("智能体", "Agents"), icon: ["M9 3v4", { tag: "rect", x: 4, y: 7, width: 16, height: 12, rx: 3 }, "M8 12h2m4 0h2"] },
  schedules: { label: () => tr("定时任务", "Schedules"), icon: ["M8 3v4m8-4v4M4 10h16", { tag: "rect", x: 4, y: 5, width: 16, height: 15, rx: 3 }] },
};

const BASE = "/api/local-agents";
const CHAT_ROUTE = /^local-agents\/([0-9a-f-]{36})$/;
const sources = { openclaw: "OpenClaw", hermes: "Hermes", mac: null };
const keyName = group => sources[group] || tr("本机", "This Mac");
const refreshLabel = () => tr("刷新", "Refresh");
const optionalTime = value => value ? new Intl.DateTimeFormat(lang(), {
  month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
}).format(value) : tr("未提供", "Unavailable");
const nodeTitle = title => h("h1", { id: "local-page-title" }, title);

export function localRoute(hash) {
  const route = hash.slice(1);
  return Object.hasOwn(localPages, route) || route === "local-agents/setup" || CHAT_ROUTE.test(route) ? route : null;
}

export function localNavigation(route) {
  return h("nav", { class: "local-navigation", "aria-label": tr("应用导航", "App navigation") },
    ...Object.entries(localPages).map(([key, page]) => h("a", {
      href: "/#" + key, class: "rail-btn", title: page.label(), "aria-label": page.label(),
      "data-local-page": key,
      "aria-current": route?.split("/")[0] === key ? "page" : null,
    }, icon(page.icon, 18), h("span", {}, page.label()))));
}

const roleProjectFocusKey = "burt-focus-role-project";
const projectRolesHash = id => `#project/${id}/agents`;

export function updateAgentSections(slot, section, project, projects = []) {
  const key = JSON.stringify([section, lang(), project?.id, project?.name, projects.map(({ id, name }) => [id, name])]);
  if (slot.dataset.projects !== key) {
    slot.dataset.projects = key;
    slot.hidden = !project;
    const hadPickerFocus = document.activeElement?.matches(".agent-project-select") && slot.contains(document.activeElement);
    slot.replaceChildren();
    if (project) {
      const picker = projects.length > 1 ? h("select", {
        class: "input agent-project-select", "aria-label": t("agents.roleProject"),
        onchange: event => {
          const select = event.currentTarget;
          const id = select.value;
          select.value = project.id;
          if (id === project.id) return;
          try { sessionStorage.setItem(roleProjectFocusKey, id); } catch {}
          window.top.location.hash = projectRolesHash(id);
        },
      }, ...projects.map(item => h("option", { value: item.id, selected: item.id === project.id }, item.name))) : null;
      slot.append(h("div", { class: "agent-sections" },
        h("nav", { "aria-label": t("agents.sections"), class: "agent-section-links" },
          h("a", { href: "/#local-agents", target: "_top", "aria-current": section === "local" ? "page" : null }, t("agents.local")),
          h("a", { href: section === "project" ? "#agents" : "/" + projectRolesHash(project.id), "aria-current": section === "project" ? "page" : null }, t("agents.project"))),
        section === "project" ? h("div", { class: "agent-project-choice" }, icon(ICONS.folder, 15), picker || h("span", { title: project.name, class: "ellipsis" }, project.name)) : null));
      if (hadPickerFocus) picker?.focus({ preventScroll: true });
    }
  }
  if (section !== "project" || !project || slot.closest("main")?.hidden || window.frameElement?.hidden) return;
  const picker = slot.querySelector(".agent-project-select");
  if (!picker) return;
  try {
    if (sessionStorage.getItem(roleProjectFocusKey) === project.id) {
      sessionStorage.removeItem(roleProjectFocusKey);
      picker.focus({ preventScroll: true });
    }
  } catch {}
}

function statusText(status) {
  switch (status) {
    case "running": return tr("运行中", "Running");
    case "done": case "success": return tr("成功", "Success");
    case "failed": return tr("失败", "Failed");
    case "stopped": return tr("已停止", "Stopped");
    case "skipped": return tr("已跳过", "Skipped");
    default: return tr("空闲", "Idle");
  }
}
const status = value => h("span", { class: "local-status", "data-status": value }, statusText(value));
const errorMessage = code => {
  switch (code) {
    case "LOCAL_AUTHENTICATION": return tr("连接需要认证。", "The connection requires authentication.");
    case "LOCAL_BUSY": return tr("这个聊天还在回复。", "This chat is still replying.");
    case "LOCAL_FULL": return tr("当前同时运行的聊天已满。", "All concurrent chat slots are in use.");
    case "LOCAL_TIMEOUT": return t("localChat.timeout");
    case "LOCAL_AGENT_FAILED": return tr("智能体没有返回可用回复。", "The agent did not return a usable reply.");
    default: return tr("暂时无法连接本机服务。", "The local service is temporarily unavailable.");
  }
};

const drafts = new Map();
let visibleRoute, renderVersion = 0, poll;

export function paintLocalPage(root, route, reload = false, project = null) {
  if (visibleRoute === route && !reload) {
    if (route === "local-agents") updateAgentSections(root.querySelector(".local-agent-sections"), "local", project);
    return;
  }
  const routeChanged = visibleRoute !== route;
  visibleRoute = route;
  clearTimeout(poll);
  const version = ++renderVersion;
  root.hidden = !route;
  if (!route) return;
  const current = () => version === renderVersion;
  const later = action => {
    if (current()) poll = setTimeout(() => { if (current()) void action(); }, 1_250);
  };
  if (route === "schedules") showSchedules(root, current);
  else if (route === "local-agents/setup") showLocalAgentSetup(root, current);
  else if (route === "local-agents") {
    showAgents(root, current, later);
    updateAgentSections(root.querySelector(".local-agent-sections"), "local", project);
  }
  else showChat(root, CHAT_ROUTE.exec(route)[1], current, later);
  if (routeChanged) root.scrollTop = 0;
}

function showAgents(root, current, later) {
  const connections = h("div", { class: "local-connections" });
  const chats = h("div", { class: "local-chat-list" });
  const heading = h("h2", {}, tr("最近聊天", "Recent chats"));
  const error = h("p", { class: "local-error", role: "status", hidden: true });
  const refresh = h("button", { type: "button", class: "btn small", onclick: () => void loadConnections(true) }, refreshLabel());
  root.replaceChildren(h("div", { class: "local-page-pad local-agents-index" },
    h("header", { class: "agent-hub-head" }, nodeTitle(localPages["local-agents"].label()), h("div", { class: "local-agent-sections" })),
    h("div", { class: "local-page-actions local-agents-actions" }, refresh, h("a", { class: "btn small", href: "#local-agents/setup" }, localSetupLabel())),
    error, connections, heading, chats));
  async function create(agent, button) {
    button.disabled = true;
    try {
      const chat = await sendJson(BASE + "/chats", { agent });
      if (current()) location.hash = "local-agents/" + chat.id;
    } catch (cause) {
      if (current()) { error.textContent = errorMessage(cause.message); error.hidden = false; }
    } finally { button.disabled = false; }
  }
  async function loadConnections(force = false) {
    refresh.disabled = true;
    try {
      const values = await getJson(BASE + "/connections" + (force ? "?refresh=1" : ""));
      if (!current()) return;
      error.hidden = true;
      connections.replaceChildren(...values.map(({ agent, state }) => {
        const name = keyName(agent);
        const description = state === "ready" ? tr("可用", "Available")
          : state === "authentication" ? tr("需要认证", "Authentication required") : tr("暂不可用", "Unavailable");
        return h("div", { class: "local-connection" },
          agentAvatar({ name, icon: agent }, 32), h("div", { class: "local-connection-name" },
            h("strong", {}, name), h("span", { class: "muted small" }, description)),
          h("button", { type: "button", class: "btn", disabled: state !== "ready", "data-agent": agent,
            "aria-label": name + " · " + tr("新建聊天", "New chat"), onclick: event => void create(agent, event.currentTarget),
          }, tr("新建聊天", "New chat")));
      }));
    } catch (cause) {
      if (current()) { error.textContent = errorMessage(cause.message); error.hidden = false; }
    } finally { refresh.disabled = false; }
  }
  let last, stillRunning = false;
  async function loadChats() {
    try {
      const rows = await getJson(BASE + "/chats");
      if (!current()) return;
      stillRunning = rows.some(row => row.status === "running");
      const snapshot = JSON.stringify(rows);
      if (last === snapshot) return;
      last = snapshot;
      const activeId = document.activeElement?.dataset.localChat;
      chats.replaceChildren(...(rows.length ? rows.map(row => h("a", {
        href: "#local-agents/" + row.id, class: "local-chat-link", "data-local-chat": row.id,
      }, agentAvatar({ name: keyName(row.agent), icon: row.agent }, 26),
      h("div", { class: "local-chat-label" }, h("strong", {}, row.title || tr("新聊天", "New chat")),
        h("span", { class: "muted small" }, keyName(row.agent))), status(row.status))) :
        [h("p", { class: "muted" }, tr("还没有独立聊天。", "No standalone chats yet."))]));
      if (activeId) chats.querySelector(`[data-local-chat="${activeId}"]`)?.focus({ preventScroll: true });
    } catch (cause) {
      if (current()) { error.textContent = errorMessage(cause.message); error.hidden = false; }
    } finally { if (stillRunning) later(loadChats); }
  }
  void loadConnections();
  void loadChats();
}

function showChat(root, id, current, later) {
  const title = nodeTitle(tr("新聊天", "New chat"));
  const agentLabel = h("span", { class: "composer-model" });
  const log = h("div", { class: "local-chat-log", role: "log", "aria-label": tr("聊天记录", "Chat history") });
  const progress = h("p", { class: "local-chat-progress muted", role: "status" });
  const elapsed = h("span", { class: "local-chat-elapsed muted", "aria-hidden": "true" });
  const error = h("p", { class: "local-error", role: "status", hidden: true });
  const input = h("textarea", { rows: 2, maxlength: 16000, value: drafts.get(id)?.text || "",
    placeholder: tr("写消息…", "Write a message…"), "aria-label": tr("消息", "Message") });
  const send = h("button", { type: "submit", class: "btn primary", disabled: true }, tr("发送", "Send"));
  const stop = h("button", { type: "button", class: "btn", hidden: true }, tr("停止", "Stop"));
  const form = h("form", { class: "local-composer" }, agentLabel, input,
    h("div", { class: "local-composer-actions" }, h("div", { class: "local-chat-feedback" },
      h("div", { class: "local-chat-wait" }, progress, elapsed), error), send, stop));
  const back = h("a", { class: "btn small", href: "#local-agents" }, tr("返回智能体", "Back to Agents"));
  root.replaceChildren(h("section", { class: "local-chat" }, h("header", { class: "local-page-head" }, title, back), log, form));
  let sending = false, busy = false, response, last, waitingSince = 0;
  let renderedMessages = [];
  let requestError, readError;
  const updateComposer = () => {
    send.disabled = sending || !response || busy || !input.value.trim();
    stop.hidden = !busy;
    const displayAgent = response ? keyName(response.agent) : "";
    const phase = sending ? t("localChat.sending")
      : busy ? t(Date.now() - waitingSince >= 30_000 ? "localChat.slow" : "localChat.waiting", { agent: displayAgent })
      : !response && !readError ? t("localChat.loading") : "";
    if (progress.textContent !== phase) progress.textContent = phase;
    const waitTime = busy && waitingSince ? duration(waitingSince) : "";
    if (elapsed.textContent !== waitTime) elapsed.textContent = waitTime;
    const code = requestError || readError || (!sending && !busy && response?.error);
    const message = code ? errorMessage(code) : "";
    if (error.textContent !== message) error.textContent = message;
    error.hidden = !message;
  };
  input.addEventListener("input", () => { drafts.set(id, { text: input.value }); updateComposer(); });
  input.addEventListener("keydown", event => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.isComposing) {
      event.preventDefault(); if (!send.disabled) form.requestSubmit();
    }
  });
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (send.disabled) return;
    sending = true;
    const text = input.value.trim();
    const existing = drafts.get(id);
    const turn = existing?.turn && existing.text.trim() === text ? existing.turn : crypto.randomUUID();
    drafts.set(id, { text: input.value, turn });
    requestError = null;
    updateComposer();
    try {
      await sendJson(`${BASE}/chats/${id}/turns`, { text, turn });
      if (drafts.get(id)?.turn === turn) drafts.delete(id);
      if (current()) {
        if (input.value.trim() === text) input.value = "";
        busy = true;
        waitingSince = Date.now();
      }
    } catch (cause) {
      if (current()) requestError = cause.message;
    } finally {
      if (current()) { sending = false; updateComposer(); if (busy) void load(); }
    }
  });
  stop.addEventListener("click", async () => {
    stop.disabled = true;
    try { await sendJson(`${BASE}/chats/${id}/stop`, {}); }
    catch (cause) { if (current()) { requestError = cause.message; updateComposer(); } }
    finally { stop.disabled = false; }
  });
  async function load() {
    try {
      const result = await fetch(BASE + "/chats/" + id, { headers: { Accept: "application/json" } });
      const chat = await result.json().catch(() => null);
      // A failed turn is still a successful read of the persisted chat.
      if (!result.ok || !chat) throw Error(chat?.error || "LOCAL_UNAVAILABLE");
      if (!current()) return;
      response = chat;
      readError = null;
      busy = chat.status === "running";
      if (busy) waitingSince = chat.updatedAt;
      title.textContent = chat.title || tr("新聊天", "New chat");
      agentLabel.textContent = keyName(chat.agent);
      const transcript = JSON.stringify([chat.messages, chat.draft, chat.status]);
      if (transcript !== last) {
        const messages = chat.draft ? [...chat.messages, { role: "assistant", text: chat.draft }] : chat.messages;
        // Keep earlier messages in place while a reply streams, including any focused links.
        let keep = 0;
        while (keep < messages.length && keep < renderedMessages.length) {
          const before = renderedMessages[keep], after = messages[keep];
          if (before.text !== after.text || before.role !== after.role || before.time !== after.time) break;
          keep++;
        }
        const additions = await Promise.all(messages.slice(keep).map(async msg => {
          const body = h("div", { class: "msg-text" }, h("p", { class: "local-message-plain" }, msg.text));
          if (msg.role === "assistant") await formatChatMarkdown(body);
          return h("article", { class: "local-bubble", "data-role": msg.role },
            msg.role === "assistant" ? h("strong", {}, keyName(chat.agent)) : null, body,
            msg.time ? h("time", { datetime: new Date(msg.time).toISOString() }, optionalTime(msg.time)) : null);
        }));
        if (!current()) return;
        const stick = last === undefined || log.scrollHeight - log.scrollTop - log.clientHeight < 80;
        while (log.childElementCount > keep) log.lastElementChild.remove();
        log.append(...additions);
        renderedMessages = messages;
        if (!messages.length) log.append(h("p", { class: "local-chat-empty muted" }, tr("发一条消息，开始聊天。", "Send a message to start the chat.")));
        if (chat.status === "stopped") log.append(h("div", { class: "local-turn-status" }, status("stopped")));
        if (stick) log.scrollTop = log.scrollHeight;
        last = transcript;
      }
      updateComposer();
    } catch (cause) { if (current()) { readError = cause.message; updateComposer(); } }
    finally { if (busy) later(load); }
  }
  updateComposer();
  void load();
}

let scheduleSnapshot, scheduleRequest;
function readSchedules() {
  return scheduleRequest ??= getJson(BASE + "/schedules").then(groups => {
    const key = JSON.stringify(groups);
    scheduleSnapshot = { key, groups: scheduleSnapshot?.key === key ? scheduleSnapshot.groups : groups, updatedAt: Date.now() };
    return scheduleSnapshot;
  }).finally(() => { scheduleRequest = undefined; });
}

function showSchedules(root, current) {
  const source = h("select", { class: "input", "aria-label": tr("任务来源", "Schedule source") },
    h("option", { value: "" }, tr("全部来源", "All sources")),
    ...Object.keys(sources).map(key => h("option", { value: key }, keyName(key))));
  const enabled = h("select", { class: "input", "aria-label": tr("任务状态", "Schedule status") },
    h("option", { value: "enabled" }, tr("已启用", "Enabled")),
    h("option", { value: "all" }, tr("全部状态", "All states")),
    h("option", { value: "paused" }, tr("已停用", "Disabled")));
  const refresh = h("button", { class: "btn small", type: "button", onclick: () => void load() }, refreshLabel());
  const availability = h("p", { class: "muted small local-availability", role: "status" });
  const list = h("div", { class: "schedule-list" });
  const labels = [tr("任务", "Task"), tr("来源", "Source"), tr("下次运行", "Next run"), tr("上次结果", "Last result")];
  const clock = h("p", { class: "muted small schedule-time" });
  const head = h("div", { class: "schedule-grid schedule-labels", "aria-hidden": "true" }, labels.map(label => h("span", {}, label)));
  root.replaceChildren(h("div", { class: "local-page-pad" },
    h("header", { class: "local-page-head" }, nodeTitle(localPages.schedules.label())), clock,
    h("div", { class: "schedule-toolbar" }, source, enabled, h("span", { class: "spacer" }), refresh),
    head, availability, list));
  let groups = scheduleSnapshot?.groups;
  const open = new Set();
  function announce(filtered) {
    const inaccessible = filtered.filter(group => !group.available).map(group => keyName(group.source));
    availability.textContent = inaccessible.length ? tr("暂不可读", "Unavailable") + " · " + inaccessible.join(", ") : "";
    availability.hidden = !availability.textContent;
  }
  function paint() {
    if (!groups) return;
    const filtered = groups.filter(group => !source.value || group.source === source.value);
    announce(filtered);
    const rows = filtered.flatMap(group => group.jobs).filter(job => enabled.value === "all" || (enabled.value === "enabled") === job.enabled);
    rows.sort((a, b) => (a.next ?? Infinity) - (b.next ?? Infinity) || a.name.localeCompare(b.name));
    list.replaceChildren(...(rows.length ? rows.map(job => {
      const ref = job.source + "/" + job.id;
      const isMac = job.source === "mac";
      const next = isMac && !job.next ? tr("由 macOS 调度", "Scheduled by macOS") : optionalTime(job.next);
      const unknownResult = isMac ? tr("未读取结果", "Result not collected") : tr("未提供", "Unavailable");
      const detail = h("details", { class: "schedule-job", open: open.has(ref),
        ontoggle: event => { if (event.currentTarget.open) open.add(ref); else open.delete(ref); },
      }, h("summary", { class: "schedule-grid" },
        h("strong", { class: "schedule-name" }, icon(ICONS.file, 17), h("span", {}, job.name)),
        h("span", { class: "schedule-source" }, keyName(job.source)),
        h("span", { class: "schedule-next" }, h("span", { class: "sr-only" }, labels[2] + " "), next),
        h("span", { class: "schedule-result" }, h("span", { class: "sr-only" }, labels[3] + " "),
          job.result ? status(job.result) : h("span", { class: "muted" }, unknownResult)),
        icon(ICONS.chevron, 14)),
      h("dl", { class: "schedule-detail" },
        h("dt", {}, tr("任务状态", "Schedule status")), h("dd", {}, job.running ? statusText("running") : job.enabled ? tr("已启用", "Enabled") : tr("已停用", "Disabled")),
        h("dt", {}, tr("上次运行", "Last run")), h("dd", {}, isMac && !job.last ? tr("未读取运行时间", "Run time not collected") : optionalTime(job.last)),
        job.rule ? [h("dt", {}, tr("执行频率", "Frequency")), h("dd", {}, job.rule)] : null));
      return detail;
    }) : [h("p", { class: "muted schedule-empty" }, tr("没有符合条件的定时任务。", "No schedules match these filters."))]));
  }
  source.addEventListener("change", paint);
  enabled.addEventListener("change", paint);
  if (scheduleSnapshot) {
    clock.textContent = tr("更新时间", "Updated") + " · " + optionalTime(scheduleSnapshot.updatedAt);
    paint();
  }
  async function load() {
    refresh.disabled = true;
    if (!groups) {
      availability.hidden = false;
      availability.textContent = tr("正在读取定时任务…", "Loading schedules…");
    }
    try {
      const snapshot = await readSchedules();
      if (!current()) return;
      clock.textContent = tr("更新时间", "Updated") + " · " + optionalTime(snapshot.updatedAt);
      if (groups !== snapshot.groups) {
        groups = snapshot.groups;
        paint();
      } else announce(groups.filter(group => !source.value || group.source === source.value));
    } catch (cause) {
      if (current()) { availability.hidden = false; availability.textContent = errorMessage(cause.message); }
    }
    finally { refresh.disabled = false; }
  }
  void load();
}
