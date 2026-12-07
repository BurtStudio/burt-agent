import { agentText, proposalChoices } from "./agent-labels.js";
import { getJson, sendJson, h, icon, ICONS } from "./api.js";
import { tr, formatText } from "./i18n.js";
import { registerView } from "./views.js";
import { agentAvatar, statusPill, transcript, messageBody, field, emptyState, fill } from "./ui.js";
import { listenWorkspaceEvents } from "./workspace-events.js";
import { groupChannelCard, integrationLifecycle } from "./channels.js";
import { mergeRunEvents, messagesWithModels, pendingForRun, activeGroupRun } from "./mobile-chat-data.js";

const root = () => document.getElementById("view-groups");
const phone = window.matchMedia("(max-width: 760px)");
const drafts = new Map(), prompts = new Map(), scrolls = new Map();
let groups = [], agents = [], pending = [];
let selectedId = null, draft = null, routeId = "", mobilePane = "list";
let live = { runId: null, run: null, events: [], after: 0, loaded: false, prompt: "" };
let status = null, loadError = "", query = "", active = false, action = null;
let controller = null, ticket = 0, timer, refreshWanted = false, metadataWanted = false;
let renderedEditorKey = null;
const PERM = { readonly: ["只读", "Read-only"], confirm: ["写需确认", "Asks to write"], auto: ["自动", "Auto"] };
const MODES = {
  leader: ["主持人调度", "Leader", "一位拆任务、派活", "One lead plans and delegates", "主持人把任务拆成子任务分派给成员，收齐结果后验收、汇总；适合目标明确的开发任务。", "The lead splits the work, assigns members, then reviews and summarizes. Good for well-defined work."],
  debate: ["并行辩论", "Debate", "各自提案再投票", "Propose, challenge, vote", "每位成员先独立给方案，看过彼此方案后交叉质询，再按阈值投票；适合选型、评审这类没有唯一答案的问题。", "Members propose independently, challenge each other, then vote against a threshold. Good for design choices and reviews."],
  pipeline: ["流水线", "Pipeline", "按顺序接力", "Relay in order", "成员按固定顺序接力，上一步的产出就是下一步的输入；适合规划→实现→审查这种稳定流程。", "Members run in a fixed order; each step's output feeds the next. Good for plan → build → review."],
  free: ["自由群聊", "Free chat", "像群聊一样讨论", "Talk it through", "所有成员轮流发言，每轮一次；有人写 [DONE] 或到达轮数上限时结束；适合调研、头脑风暴。", "Members take turns, once per round, until someone says [DONE] or rounds run out. Good for research and brainstorming."],
};


const visible = () => active && !document.hidden && !root().hidden;
const promptKey = () => selectedId || "new";
const currentGroup = () => groups.find(group => group.id === selectedId) || draft;
const wantsChat = () => !!selectedId && (!phone.matches || mobilePane === "chat");

function capturePrompt() {
  const input = document.getElementById("group-prompt");
  if (input) prompts.set(input.dataset.groupKey || promptKey(), input.value);
}
function captureScroll() {
  const log = document.querySelector("#group-chat .chat-log");
  if (!log || !log.dataset.runId || !log.getClientRects().length) return;
  scrolls.set(log.dataset.runId, { top: log.scrollTop, pinned: log.scrollHeight - log.clientHeight - log.scrollTop < 48 });
}
function rememberDraft() { if (draft) drafts.set(draft.id || "new", draft); }
function abortReads() {
  controller?.abort(); controller = null; ticket++;
  clearTimeout(timer); timer = null;
}
function chooseGroup(id) {
  if (id === selectedId && draft) return false;
  capturePrompt(); captureScroll(); rememberDraft();
  selectedId = id;
  draft = id ? drafts.get(id) || structuredClone(groups.find(group => group.id === id)) : null;
  live = { runId: null, run: null, events: [], after: 0, loaded: false, prompt: "" };
  renderedEditorKey = null;
  return true;
}
function applyPane() {
  root().dataset.mobilePane = mobilePane;
  root().classList.toggle("group-chat-page", phone.matches && mobilePane === "chat");
}
function openChat(id) {
  capturePrompt(); captureScroll(); mobilePane = "chat";
  if (location.hash !== `#groups/${id}`) location.hash = `#groups/${id}`;
  else { applyPane(); renderChat(); requestRefresh(false, true); }
}
function backToGroups() {
  capturePrompt(); captureScroll(); rememberDraft(); mobilePane = "list";
  if (location.hash !== "#groups") location.hash = "#groups";
  else { applyPane(); renderList(); }
}
function editGroup() { capturePrompt(); captureScroll(); if (phone.matches) abortReads(); mobilePane = "settings"; renderEditor(); applyPane(); }
function backFromEditor() { if (draft?.id) openChat(draft.id); else backToGroups(); }

function requestRefresh(full = false, immediate = false) {
  refreshWanted = true; metadataWanted ||= full;
  if (!visible() || controller) return;
  clearTimeout(timer); timer = setTimeout(refresh, immediate ? 0 : 100);
}
async function refresh() {
  if (!visible() || controller) return;
  const full = metadataWanted || !groups.length;
  refreshWanted = false; metadataWanted = false;
  const request = new AbortController(); controller = request;
  const generation = ++ticket, requestedRoute = routeId;
  const current = () => visible() && !request.signal.aborted && controller === request && generation === ticket && requestedRoute === routeId;
  try {
    if (full) {
      const [g, a, inbox] = await Promise.all([getJson("/api/groups", { signal: request.signal }), getJson("/api/agents", { signal: request.signal }), getJson("/api/inbox", { signal: request.signal })]);
      if (!current()) return;
      groups = g.groups; agents = a.agents; pending = inbox.pending;
      const editingNew = draft && !draft.id;
      let id = editingNew ? null : routeId && groups.some(group => group.id === routeId) ? routeId : selectedId && groups.some(group => group.id === selectedId) ? selectedId : null;
      if (!editingNew && !id && !phone.matches) id = groups[0]?.id || null;
      const changed = chooseGroup(id);
      if (routeId && !groups.some(group => group.id === routeId)) { mobilePane = "list"; loadError = tr("找不到这个群组", "Group not found"); }
      renderList(); renderPageHeader();
      if (changed || renderedEditorKey !== (draft?.id || (draft ? "new" : null))) renderEditor();
      applyPane();
    }
    if (!current()) return;
    if (wantsChat()) {
      const groupId = selectedId;
      const [latest, inbox] = await Promise.all([
        getJson(`/api/groups/${encodeURIComponent(groupId)}/latest-run`, { signal: request.signal }),
        full ? Promise.resolve({ pending }) : getJson("/api/inbox", { signal: request.signal }),
      ]);
      if (!current() || selectedId !== groupId) return;
      pending = inbox.pending;
      const runId = latest.run?.id || null;
      if (runId !== live.runId) {
        captureScroll();
        live = { runId, run: latest.run, events: [], after: 0, loaded: !runId, prompt: latest.prompt || "" };
      } else { live.run = latest.run; live.prompt = latest.prompt || ""; if (!runId) live.loaded = true; }
      renderChat();
      if (runId) {
        let after = live.after;
        for (;;) {
          const page = await getJson(`/api/runs/${encodeURIComponent(runId)}?after=${after}`, { signal: request.signal });
          if (!current() || selectedId !== groupId || live.runId !== runId) return;
          if (page.run?.id !== runId || !Array.isArray(page.events)) throw new Error(tr("运行记录响应无效", "Invalid run response"));
          const events = mergeRunEvents(live.events, page.events, runId);
          const next = events.at(-1)?.seq || after;
          if (page.hasMore && (!Number.isSafeInteger(page.nextAfter) || page.nextAfter <= after || !page.events.length)) throw new Error(tr("运行事件分页未前进", "Run event pagination did not advance"));
          live = { ...live, run: page.run, events, after: next, loaded: !page.hasMore };
          renderChat();
          if (!page.hasMore) break;
          after = page.nextAfter;
        }
      } else renderChat();
    }
    if (!routeId || groups.some(group => group.id === routeId)) loadError = "";
    renderStatus();
  } catch (error) {
    if (current() && error.name !== "AbortError") { loadError = error.message; renderStatus(); }
  } finally {
    request.abort();
    if (controller === request) {
      controller = null;
      if (refreshWanted && visible()) requestRefresh(metadataWanted);
    }
  }
}

function ensureShell() {
  if (document.getElementById("group-list")) return;
  fill(root(), h("header", { class: "page-head wrap group-page-head" }), h("div", { id: "group-status", class: "group-status", "aria-live": "polite" }),
    h("div", { class: "three-col group-layout" },
      h("aside", { class: "list-col group-list-panel" }, h("input", { class: "input", id: "group-search", type: "search", value: query, oninput: event => { query = event.target.value; renderList(); } }), h("div", { class: "list-col", id: "group-list" })),
      h("section", { class: "main-col", id: "group-editor" }), h("aside", { class: "side-col chat-col", id: "group-chat" })));
}
function renderPageHeader() {
  const head = root().querySelector(".group-page-head");
  if (!head) return;
  fill(head, h("div", { class: "col" }, h("h1", {}, tr("智能体群组", "Agent groups")), h("span", { class: "muted" }, tr("把多个智能体编成一个团队，在同一个群聊里分工、讨论、投票，再把结果交回给你。", "Turn several agents into a team that splits work, debates and votes, then hands you the result."))),
    h("div", { class: "spacer" }), h("div", { class: "menu-host" }, h("button", { type: "button", class: "btn", onclick: templateMenu }, tr("从模板创建", "From template"))), h("button", { type: "button", class: "btn primary", onclick: newGroup }, tr("新建群组", "New group")));
}
function renderStatus() {
  const host = document.getElementById("group-status"); if (!host) return;
  fill(host, loadError ? h("div", { class: "status err", role: "alert" }, loadError) : status ? h("div", { class: `status ${status.ok ? "ok" : "err"}`, role: status.ok ? "status" : "alert" }, status.text) : null);
}
function renderList() {
  const box = document.getElementById("group-list"); if (!box) return;
  const search = document.getElementById("group-search");
  search.placeholder = tr("搜索群组", "Search groups"); search.setAttribute("aria-label", search.placeholder);
  const focused = document.activeElement?.closest("[data-group-id]")?.dataset.groupId;
  const shown = groups.filter(group => !query.trim() || group.name.toLowerCase().includes(query.trim().toLowerCase()));
  fill(box, ...shown.map(group => h("button", { type: "button", class: "list-item stacked", "data-group-id": group.id, "aria-pressed": String(group.id === selectedId), onclick: () => openChat(group.id) },
    h("b", {}, group.name), h("span", { class: "row small muted" }, h("span", { class: "av-stack" }, ...group.members.slice(0, 4).map(member => agentAvatar(agents.find(agent => agent.id === member.agentId), 20))),
      `${group.members.length} · ${tr(...(MODES[group.mode] || MODES.free).slice(0, 2))}`))),
    !shown.length ? emptyState(query.trim() ? tr("没有匹配的群组", "No matching groups") : tr("还没有群组", "No groups yet"), "") : null);
  if (focused) [...box.querySelectorAll("[data-group-id]")].find(item => item.dataset.groupId === focused)?.focus({ preventScroll: true });
}
function groupStatus() {
  if (!live.run) return h("span", { class: "small muted" }, live.loaded ? tr("还没开始", "Not started") : tr("正在加载对话…", "Loading conversation…"));
  if (!activeGroupRun(live.run) && ["running", "awaiting"].includes(live.run.status) && live.run.endedAt == null) return h("span", { class: "small muted" }, tr("已中断", "Interrupted"));
  return statusPill(live.run.status);
}
function groupTranscript(amap) {
  const result = [];
  for (const { event, model } of messagesWithModels(live.events)) {
    if (event.type === "message" && event.agentId !== "user") {
      const agent = amap[event.agentId];
      result.push(h("div", { class: "msg-agent", "data-event-seq": event.seq }, agentAvatar(agent || { id: event.agentId, name: event.agentId }, 26),
        h("div", { class: "body-col" }, h("div", { class: "who" }, h("b", {}, agent ? agentText(agent, "name") : event.agentId), agent && agentText(agent, "role") ? ` · ${agentText(agent, "role")}` : "",
          h("span", { class: "group-message-model", title: model || tr("模型未知", "Unknown model") }, model || tr("模型未知", "Unknown model"))), messageBody(event.text, event.data?.a2a === true))));
    } else {
      for (const node of transcript([event], amap, live.events)) { node.dataset.eventSeq = String(event.seq); result.push(node); }
    }
  }
  return result;
}
function createChatShell(box) {
  const input = h("textarea", { class: "input", id: "group-prompt", rows: 2, oninput: event => prompts.set(event.target.dataset.groupKey, event.target.value) });
  fill(box, h("div", { class: "group-mobile-chat-head" }), h("div", { class: "row chat-head group-desktop-chat-head" }),
    h("div", { class: "chat-log", tabindex: "0", "aria-label": tr("群聊消息", "Group messages") }, h("div", { class: "group-chat-messages" }), h("div", { class: "group-chat-results" })),
    h("div", { class: "group-pending-host" }),
    h("div", { class: "composer-mini group-composer" }, input, h("div", { class: "row group-composer-actions" })));
}
function renderChat() {
  const box = document.getElementById("group-chat"); if (!box) return;
  capturePrompt(); captureScroll();
  if (!box.querySelector("#group-prompt")) createChatShell(box);
  const input = box.querySelector("#group-prompt"), key = promptKey();
  if (input.dataset.groupKey !== key) { input.dataset.groupKey = key; input.value = prompts.get(key) || ""; }
  const activeRun = activeGroupRun(live.run), busy = action?.groupId === selectedId;
  input.placeholder = activeRun ? tr("插话：说点什么，或 @某位成员", "Chime in, or @ a member") : tr("写一个议题或任务…", "A topic or task…");
  input.setAttribute("aria-label", tr("群聊输入", "Group message"));
  const group = currentGroup(), amap = Object.fromEntries(agents.map(agent => [agent.id, agent]));
  const language = document.documentElement.lang;
  const agentKey = agents.map(agent => [agent.id, agent.name, agent.role, agent.icon, agent.color]);
  const headerKey = JSON.stringify([selectedId, group?.name, group?.members?.map(member => member.agentId), agentKey, live.runId, live.run?.status, live.run?.live, live.run?.endedAt, live.loaded, busy, language]);
  if (box.dataset.headerKey !== headerKey) {
    box.dataset.headerKey = headerKey;
    fill(box.querySelector(".group-mobile-chat-head"),
      h("button", { type: "button", class: "icon-btn group-back", onclick: backToGroups, "aria-label": tr("返回群组列表", "Back to groups") }, icon(["M15 18l-6-6 6-6"], 20)),
      h("span", { class: "av-stack group-header-avatars", "aria-hidden": "true" }, ...(group?.members || []).slice(0, 3).map(member => agentAvatar(amap[member.agentId], 26))),
      h("div", { class: "group-chat-title" }, h("b", { title: group?.name || "" }, group?.name || tr("群聊", "Group chat")), groupStatus()),
      activeRun ? h("button", { type: "button", class: "btn danger group-mobile-stop", disabled: busy, onclick: stopRun }, tr("停止", "Stop")) : null,
      h("button", { type: "button", class: "icon-btn group-settings-button", onclick: editGroup, "aria-label": tr("群组设置", "Group settings") }, icon(["M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12", { tag: "circle", cx: 16, cy: 6, r: 2 }, { tag: "circle", cx: 10, cy: 12, r: 2 }, { tag: "circle", cx: 18, cy: 18, r: 2 }], 20)));
    fill(box.querySelector(".group-desktop-chat-head"), h("span", { class: `live-dot ${activeRun ? "on" : ""}` }), h("b", {}, tr("群聊实况", "Live chat")), h("div", { class: "spacer" }),
      live.run ? groupStatus() : null, live.runId ? h("a", { class: "btn small", href: `#runs/${live.runId}` }, tr("运行记录", "Run")) : null);
  }
  const log = box.querySelector(".chat-log");
  log.setAttribute("aria-label", tr("群聊消息", "Group messages"));
  const messageKey = JSON.stringify([live.runId, live.events.length, live.events.at(-1)?.seq, live.loaded, agentKey, language]);
  if (box.dataset.messageKey !== messageKey) {
    box.dataset.messageKey = messageKey;
    fill(box.querySelector(".group-chat-messages"), ...(live.events.length ? groupTranscript(amap) : [emptyState(live.runId && !live.loaded ? tr("正在加载对话…", "Loading conversation…") : tr("还没开始", "Not started"), tr("在下面写一个议题，群组会按当前模式讨论（讨论只读，不改文件）。", "Write a topic below; the group discusses it in the current mode (read-only)."))]));
    log.dataset.runId = live.runId || "";
    const position = scrolls.get(live.runId);
    if (log.getClientRects().length) {
      if (!position || position.pinned) log.scrollTop = log.scrollHeight;
      else log.scrollTop = position.top;
    }
  }
  const vote = live.events.find(event => event.type === "vote"), winner = vote?.data?.winner;
  const winnerId = Object.values(amap).find(agent => agent.name === winner)?.id;
  const choices = proposalChoices(vote?.data?.votes, live.events, amap);
  const resultKey = JSON.stringify([vote?.seq, winner, live.run?.status, busy, agentKey, language]);
  if (box.dataset.resultKey !== resultKey) {
    box.dataset.resultKey = resultKey;
    fill(box.querySelector(".group-chat-results"),
      winnerId && live.run?.status === "done" ? h("button", { type: "button", class: "btn primary", disabled: busy, onclick: () => implement(winnerId, amap) }, tr("确认执行（交给 Burt 作为任务）", "Confirm & implement as a task")) : null,
      vote && !winner && live.run?.status === "done" ? h("div", { class: "col gap" }, h("span", { class: "small" }, tr("没达到阈值。我来定：", "No threshold reached. I decide:")),
        h("div", { class: "row wrap" }, ...choices.map(choice => h("button", { type: "button", class: "btn", disabled: busy, onclick: () => implement(choice.id, amap) }, formatText(tr("采用 {0} 的方案", "Use {0}'s plan"), [choice.label]))))) : null);
  }
  const count = pendingForRun(pending, live.runId).length;
  const pendingKey = JSON.stringify([live.runId, count, language]);
  if (box.dataset.pendingKey !== pendingKey) {
    box.dataset.pendingKey = pendingKey;
    fill(box.querySelector(".group-pending-host"), count ? h("a", { class: "group-pending-link", href: `#runs/${encodeURIComponent(live.runId)}`, "data-run-id": live.runId, "data-count": count }, icon(ICONS.shield, 18),
      h("span", {}, formatText(tr("{0} 个操作等你确认", "{0} actions need your approval"), [count])), h("span", { class: "spacer" }), h("span", {}, tr("查看", "View"))) : null);
  }
  const composerKey = JSON.stringify([key, draft?.id, live.runId, activeRun, busy, language]);
  if (box.dataset.composerKey !== composerKey) {
    box.dataset.composerKey = composerKey;
    fill(box.querySelector(".group-composer-actions"),
      h("button", { type: "button", class: "btn group-as-task", disabled: busy, onclick: asTask }, tr("作为任务执行", "Run as task")), h("div", { class: "spacer" }),
      activeRun ? h("button", { type: "button", class: "btn danger group-desktop-stop", disabled: busy, onclick: stopRun }, tr("停止", "Stop")) : null,
      h("button", { type: "button", class: "btn primary group-send", disabled: busy || !draft?.id, onclick: activeRun ? chimeIn : discuss }, activeRun ? tr("插话", "Chime in") : tr("开始讨论", "Discuss")),
      live.runId ? h("a", { class: "group-mobile-run btn", href: `#runs/${live.runId}` }, tr("运行记录", "Run")) : null);
  }
  if (log.getClientRects().length) {
    const saved = scrolls.get(live.runId);
    log.scrollTop = saved && !saved.pinned ? saved.top : log.scrollHeight;
  }
}
function render() {
  ensureShell(); renderPageHeader(); renderStatus(); renderList(); renderEditor(); renderChat(); applyPane();
}

function newGroup() {
  capturePrompt(); captureScroll(); rememberDraft(); abortReads();
  selectedId = null;
  draft = { id: "", name: tr("新群组", "New group"), mode: "leader", leaderId: "planner", members: [{ agentId: "planner", duty: tr("主持与规划", "Lead & plan") }, { agentId: "burt", duty: tr("编码", "Code") }, { agentId: "tester", duty: tr("测试", "Test") }],
    rules: { maxRounds: 4, threshold: "two_thirds", budgetTokens: 400000, onStall: "leader", share: { workspace: true, history: true, memory: false, proposals: true } } };
  drafts.set("new", draft); status = null; mobilePane = "settings";
  live = { runId: null, run: null, events: [], after: 0, loaded: true, prompt: "" };
  render();
}
async function save() {
  if (!draft || action) return;
  capturePrompt();
  const original = draft, submitted = JSON.stringify(draft), previousPromptKey = promptKey();
  action = { groupId: selectedId, kind: "save" };
  try {
    const body = { name: original.name, mode: original.mode, leaderId: original.leaderId, members: original.members, rules: { ...original.rules, schedule: original.rules.schedule ?? null } };
    const response = original.id ? await sendJson(`/api/groups/${original.id}`, body, "PUT") : await sendJson("/api/groups", body);
    const changedDuringSave = JSON.stringify(original) !== submitted;
    if (changedDuringSave) original.id = response.group.id;
    drafts.set(response.group.id, changedDuringSave ? original : structuredClone(response.group));
    groups = [...groups.filter(group => group.id !== response.group.id), response.group];
    if (draft === original) {
      capturePrompt();
      if (previousPromptKey !== response.group.id && prompts.has(previousPromptKey)) {
        prompts.set(response.group.id, prompts.get(previousPromptKey)); prompts.delete(previousPromptKey);
        const input = document.getElementById("group-prompt");
        if (input?.dataset.groupKey === previousPromptKey) input.dataset.groupKey = response.group.id;
      }
      if (previousPromptKey === "new" && drafts.get("new") === original) drafts.delete("new");
      abortReads(); routeId = response.group.id;
      selectedId = response.group.id; draft = drafts.get(selectedId); status = { ok: true, text: changedDuringSave ? tr("已保存，后续编辑仍未保存", "Saved; newer edits are still unsaved") : tr("已保存", "Saved") };
      if (phone.matches) mobilePane = "chat";
      if (active) location.hash = `#groups/${selectedId}`;
      render(); requestRefresh(true, true);
    }
  } catch (error) { if (draft === original) { status = { ok: false, text: error.message }; renderStatus(); } }
  finally { action = null; renderChat(); }
}
async function remove() {
  if (!draft?.id || action || !window.confirm(formatText(tr("删除群组「{0}」？", "Delete group \"{0}\"?"), [draft.name]))) return;
  const id = draft.id; action = { groupId: id, kind: "delete" };
  try {
    await sendJson(`/api/groups/${id}`, {}, "DELETE"); drafts.delete(id); prompts.delete(id);
    if (selectedId === id) { selectedId = null; draft = null; mobilePane = "list"; location.hash = "#groups"; render(); }
    requestRefresh(true, true);
  } catch (error) { status = { ok: false, text: error.message }; renderStatus(); }
  finally { action = null; }
}
function submittedPrompt() { capturePrompt(); return { key: promptKey(), raw: prompts.get(promptKey()) || "", groupId: draft?.id }; }
function clearSubmitted(input) {
  if (prompts.get(input.key) !== input.raw) return;
  prompts.set(input.key, "");
  const field = document.getElementById("group-prompt");
  if (field?.dataset.groupKey === input.key && field.value === input.raw) field.value = "";
}
async function discuss() {
  const input = submittedPrompt();
  if (!input.groupId) { status = { ok: false, text: tr("先保存群组", "Save the group first") }; renderStatus(); return; }
  if (!input.raw.trim() || action) return;
  action = { groupId: input.groupId, kind: "discuss" }; renderChat();
  try {
    await sendJson(`/api/groups/${input.groupId}/run`, { prompt: input.raw.trim() }); clearSubmitted(input);
    if (active && selectedId === input.groupId) { status = null; if (phone.matches) openChat(input.groupId); requestRefresh(false, true); }
  } catch (error) { if (selectedId === input.groupId) status = { ok: false, text: error.message }; }
  finally { action = null; renderStatus(); renderChat(); }
}
async function chimeIn() {
  const input = submittedPrompt(), runId = live.runId;
  if (!input.raw.trim() || !runId || !activeGroupRun(live.run) || action) return;
  action = { groupId: selectedId, kind: "interject" }; renderChat();
  try { await sendJson(`/api/runs/${runId}/interject`, { text: input.raw.trim() }); clearSubmitted(input); if (live.runId === runId) { status = null; requestRefresh(false, true); } }
  catch (error) { if (live.runId === runId) status = { ok: false, text: error.message }; }
  finally { action = null; renderStatus(); renderChat(); }
}
async function asTask() {
  const input = submittedPrompt();
  if (!input.groupId || !input.raw.trim()) { status = { ok: false, text: tr("先保存群组并写下任务", "Save the group and describe the task") }; renderStatus(); return; }
  if (action) return;
  action = { groupId: input.groupId, kind: "task" }; renderChat();
  try {
    await sendJson("/api/tasks", { prompt: input.raw.trim(), title: input.raw.trim().slice(0, 60), groupId: input.groupId }); clearSubmitted(input);
    if (phone.matches) {
      if (active && selectedId === input.groupId) { status = { ok: true, text: tr("任务已加入队列", "Task queued") }; openChat(input.groupId); requestRefresh(false, true); }
    } else if (active && selectedId === input.groupId) location.hash = "#tasks";
  } catch (error) { if (selectedId === input.groupId) status = { ok: false, text: error.message }; }
  finally { action = null; renderStatus(); renderChat(); }
}
async function stopRun() {
  const runId = live.runId;
  if (!runId || !activeGroupRun(live.run) || action) return;
  action = { groupId: selectedId, kind: "stop" }; renderChat();
  try { await sendJson(`/api/runs/${runId}/stop`, {}); if (live.runId === runId) requestRefresh(false, true); }
  catch (error) { if (live.runId === runId) status = { ok: false, text: error.message }; }
  finally { action = null; renderStatus(); renderChat(); }
}
async function implement(agentId, amap) {
  if (!amap[agentId] || action) return;
  const groupId = selectedId;
  const name = agentText(amap[agentId]);
  const proposal = live.events.find(event => event.type === "message" && event.agentId === agentId)?.text || "";
  action = { groupId: selectedId, kind: "implement" }; renderChat();
  try { await sendJson("/api/tasks", { title: formatText(tr("执行 {0} 的方案", "Implement {0}'s proposal"), [name]), prompt: `${tr("按这个方案实现：", "Implement this plan:")}\n${proposal}`, agentId: "burt" }); if (active && selectedId === groupId) location.hash = "#tasks"; }
  catch (error) { if (selectedId === groupId) { status = { ok: false, text: error.message }; renderStatus(); } }
  finally { action = null; renderChat(); }
}

const TEMPLATES = [
  { name: ["代码评审团", "Code review panel"], hint: ["并行辩论 · 各自审查再投票", "Debate · review and vote"], mode: "debate", leaderId: "planner", members: [["planner", "架构与可维护性", "Architecture"], ["burt", "正确性与测试", "Correctness & tests"], ["auditor", "鉴权与注入风险", "Auth & injection"]] },
  { name: ["全栈小队", "Full-stack squad"], hint: ["主持人调度 · 拆分、实现、验收", "Leader · split, build, review"], mode: "leader", leaderId: "planner", members: [["planner", "拆分与验收", "Plan & review"], ["burt", "实现", "Build"], ["tester", "测试", "Test"]] },
  { name: ["发布流水线", "Release pipeline"], hint: ["流水线 · 规划 → 实现 → 测试 → 审查", "Pipeline · plan → build → test → audit"], mode: "pipeline", leaderId: "planner", members: [["planner", "规划", "Plan"], ["burt", "实现", "Build"], ["tester", "测试", "Test"], ["auditor", "安全审查", "Security review"]] },
  { name: ["技术调研组", "Research group"], hint: ["自由群聊 · 轮流发言", "Free chat · take turns"], mode: "free", leaderId: "planner", members: [["planner", "调研", "Research"], ["burt", "可行性", "Feasibility"]] },
];

function fromTemplate(index) {
  const t = TEMPLATES[index];
  newGroup();
  draft.name = tr(...t.name); draft.mode = t.mode; draft.leaderId = t.leaderId;
  draft.members = t.members.filter(([id]) => agents.some((a) => a.id === id)).map(([agentId, zh, en]) => ({ agentId, duty: tr(zh, en) }));
  status = { ok: true, text: tr("模板已填好，检查后点保存。", "Template filled in. Review and save.") };
  render();
}

function templateMenu(ev) {
  document.getElementById("tpl-pop")?.remove();
  const pop = h("div", { class: "menu-pop", id: "tpl-pop", role: "menu" }, ...TEMPLATES.map((t, index) => h("button", { type: "button", role: "menuitem", onclick: () => { pop.remove(); fromTemplate(index); } }, h("b", {}, tr(...t.name)), h("span", { class: "muted small" }, tr(...t.hint)))));
  ev.currentTarget.parentElement.append(pop);
  setTimeout(() => document.addEventListener("click", () => pop.remove(), { once: true }), 0);
}

function scheduleCard(d) {
  const s = d.rules.schedule ?? (d.rules.schedule = { enabled: false, time: "02:00", days: [0, 1, 2, 3, 4, 5, 6], prompt: "" });
  const on = h("input", { type: "checkbox" }); on.checked = s.enabled; on.addEventListener("change", () => { s.enabled = on.checked; render(); });
  const time = h("input", { class: "input mono", type: "time", value: s.time }); time.addEventListener("input", () => { s.time = time.value; });
  const prompt = h("textarea", { class: "input", rows: 2, value: s.prompt, placeholder: tr("每次要做什么，比如：修复 CI 里失败的测试", "What to do each time, e.g. fix failing CI tests") }); prompt.addEventListener("input", () => { s.prompt = prompt.value; });
  const DAYS = [[1, "一", "Mon"], [2, "二", "Tue"], [3, "三", "Wed"], [4, "四", "Thu"], [5, "五", "Fri"], [6, "六", "Sat"], [0, "日", "Sun"]];
  return h("div", { class: "card" }, h("h3", {}, tr("触发方式", "Triggers")),
    h("label", { class: "check" }, h("input", { type: "checkbox", checked: true, disabled: true }), tr("在工作台或这里手动发起", "Start by hand here or in the workspace")),
    h("label", { class: "check" }, on, tr("定时运行（作为任务，在独立分支上）", "Run on a schedule (as a task, on its own branch)")),
    s.enabled ? h("div", { class: "col gap" },
      h("div", { class: "row wrap" }, time, ...DAYS.map(([n, zh, en]) => h("button", { type: "button", class: "tool-chip", "aria-pressed": String(s.days.includes(n)), onclick: () => { s.days = s.days.includes(n) ? s.days.filter((x) => x !== n) : [...s.days, n]; render(); } }, tr(zh, en)))),
      prompt,
      h("span", { class: "muted small" }, tr("按这台电脑的本地时间触发，Burt 需要在运行。每天最多触发一次。", "Uses this computer's local time while Burt is running. Fires at most once a day."))) : null);
}


function flow(mode, members) {
  const node = (label, cls = "") => h("span", { class: `flow-node ${cls}` }, label);
  const arrow = () => h("span", { class: "flow-arrow", "aria-hidden": "true" }, "→");
  const names = members.map((m) => agentText(agents.find((a) => a.id === m.agentId), "name") ?? m.agentId);
  const leader = agentText(agents.find((a) => a.id === draft.leaderId), "name") ?? names[0];
  const stack = (items) => h("span", { class: "flow-stack" }, ...items.map((n) => node(n)));
  if (mode === "leader") return [node(tr("你", "You")), arrow(), node(`${leader} · ${tr("拆分", "plan")}`, "strong"), arrow(), stack(names.filter((n) => n !== leader)), arrow(), node(`${leader} · ${tr("验收", "review")}`)];
  if (mode === "debate") return [node(tr("议题", "Topic")), arrow(), stack(names.map((n) => `${n} ${tr("提案", "proposes")}`)), arrow(), node(tr("交叉质询", "Challenge"), "dashed"), arrow(), node(tr("投票", "Vote"), "strong")];
  if (mode === "pipeline") return names.flatMap((n, i) => (i ? [arrow(), node(`${i + 1} ${n}`)] : [node(`1 ${n}`)]));
  return [stack(names), node(formatText(tr("最多 {0} 轮", "Up to {0} rounds"), [draft.rules.maxRounds]), "dashed")];
}

function renderEditor() {
  const box = document.getElementById("group-editor");
  renderedEditorKey = draft?.id || (draft ? "new" : null);
  if (!draft) { box.replaceChildren(emptyState(tr("还没有群组", "No groups yet"), tr("把几个智能体编成一个团队，在同一个群聊里分工、讨论、投票。", "Put agents into a team that splits work, discusses and votes in one chat."), h("button", { type: "button", class: "btn primary", onclick: newGroup }, tr("新建群组", "New group")))); return; }
  const d = draft;
  const agentOptions = (val) => agents.filter((a) => a.enabled).map((a) => h("option", { value: a.id, selected: a.id === val }, agentText(a, "name")));
  const memberRows = d.members.map((m, i) => {
    const sel = h("select", { class: "input", "aria-label": formatText(tr("成员 {0} 的智能体", "Agent for member {0}"), [i + 1]) }, ...agentOptions(m.agentId)); sel.addEventListener("change", (e) => { m.agentId = e.target.value; render(); });
    const duty = h("input", { class: "input", value: m.duty ?? "", "aria-label": formatText(tr("成员 {0} 的职责", "Duty for member {0}"), [i + 1]), placeholder: tr("职责", "Duty"), oninput: (e) => { m.duty = e.target.value; } });
    const ag = agents.find((a) => a.id === m.agentId);
    const perm = ag ? (ag.adapter === "builtin" ? tr(...(PERM[ag.permission] ?? PERM.confirm)) : tr("外部", "External")) : "";
    return h("div", { class: "member-row" }, agentAvatar(ag, 28), sel, duty, h("span", { class: "pill nowrap", title: tr("这个成员的执行权限（在智能体库里改）", "This member's permission (change it in Agents)") }, perm),
      h("button", { type: "button", class: "icon-btn small", "aria-label": tr("移除成员", "Remove member"), onclick: () => { d.members.splice(i, 1); render(); } }, "×"));
  });
  const leaderSel = h("select", { class: "input" }, ...agentOptions(d.leaderId)); leaderSel.addEventListener("change", (e) => { d.leaderId = e.target.value; render(); });
  const num = (key, min, max) => h("input", { class: "input", type: "number", min, max, value: d.rules[key], oninput: (e) => { d.rules[key] = Number(e.target.value); } });
  const sel = (key, opts) => { const s = h("select", { class: "input" }, ...opts.map(([v, l]) => h("option", { value: v, selected: d.rules[key] === v }, l))); s.addEventListener("change", (e) => { d.rules[key] = e.target.value; }); return s; };
  const share = (key, label) => { const c = h("input", { type: "checkbox" }); c.checked = !!d.rules.share[key]; c.addEventListener("change", () => { d.rules.share[key] = c.checked; }); return h("label", { class: "check" }, c, label); };
  fill(box,
    h("div", { class: "group-mobile-editor-head" }, h("button", { type: "button", class: "icon-btn", onclick: backFromEditor, "aria-label": tr("返回", "Back") }, icon(["M15 18l-6-6 6-6"], 20)), h("h2", {}, tr("群组设置", "Group settings"))),
    h("div", { class: "row wrap" }, h("input", { class: "input title-input", value: d.name, "aria-label": tr("群组名称", "Group name"), oninput: (e) => { d.name = e.target.value; } }), h("div", { class: "spacer" }),
      d.id ? h("button", { type: "button", class: "btn danger", onclick: remove }, tr("删除", "Delete")) : null, h("button", { type: "button", class: "btn primary", onclick: save }, tr("保存", "Save"))),
    h("div", { class: "label" }, tr("协作模式", "Collaboration mode")),
    h("div", { class: "mode-grid", role: "radiogroup" }, ...Object.entries(MODES).map(([k, m]) => h("button", { type: "button", role: "radio", class: "mode-opt", "aria-checked": String(d.mode === k), onclick: () => { d.mode = k; render(); } },
      h("b", {}, tr(m[0], m[1])), h("span", { class: "muted small" }, tr(m[2], m[3]))))),
    h("div", { class: "card" }, h("span", { class: "small" }, tr(MODES[d.mode][4], MODES[d.mode][5])), h("div", { class: "flow" }, ...flow(d.mode, d.members))),
    h("div", { class: "grid-2" },
      h("div", { class: "card" }, h("div", { class: "row" }, h("h3", {}, tr("成员与职责", "Members")), h("div", { class: "spacer" }),
        h("button", { type: "button", class: "btn small", onclick: () => { d.members.push({ agentId: agents[0]?.id, duty: "" }); render(); } }, tr("+ 添加成员", "+ Add member"))),
        ...memberRows, field(tr("主持人 / 裁决人", "Lead / tie-breaker"), leaderSel)),
      h("div", { class: "card" }, h("h3", {}, tr("协作规则", "Rules")),
        h("div", { class: "grid-2 tight" }, field(tr("最大轮数", "Max rounds"), num("maxRounds", 1, 10)),
          field(tr("通过阈值", "Threshold"), sel("threshold", [["two_thirds", tr("2/3 多数", "Two thirds")], ["majority", tr("简单多数", "Majority")], ["unanimous", tr("全体一致", "Unanimous")]])),
          field(tr("单次预算（tokens）", "Budget (tokens)"), num("budgetTokens", 0, 10000000)),
          field(tr("僵持时", "On deadlock"), sel("onStall", [["leader", tr("主持人裁决", "Lead decides")], ["ask", tr("停下来问我", "Ask me")]]))),
        h("span", { class: "muted small" }, tr("共享给全体成员", "Shared with members")),
        h("div", { class: "row wrap" }, share("workspace", tr("工作区文件", "Workspace")), share("history", tr("群聊历史", "Chat history")), share("memory", tr("长期记忆", "Memory")), share("proposals", tr("彼此的提案", "Proposals"))))),
    scheduleCard(d), groupChannelCard(d, rememberDraft));
}


registerView("groups", {
  init() {
    listenWorkspaceEvents(event => {
      if (event.type === "pause") { capturePrompt(); captureScroll(); abortReads(); return; }
      if (!visible()) return;
      if (event.type === "resync" || ["groups", "agents"].includes(event.reason)) { requestRefresh(true); return; }
      if (!wantsChat()) return;
      if (event.type === "run_event") { if (event.runId === live.runId) requestRefresh(); return; }
      if (event.type === "activity" && [undefined, "run", "tasks", "member", "permission"].includes(event.reason)) requestRefresh();
    });
  },
  show(sub) {
    active = true; integrationLifecycle("show");
    const nextRoute = sub || "";
    const routeChanged = nextRoute !== routeId;
    if (routeChanged) { capturePrompt(); captureScroll(); abortReads(); routeId = nextRoute; mobilePane = nextRoute ? "chat" : "list"; }
    else if (phone.matches && !nextRoute && mobilePane !== "settings") mobilePane = "list";
    if (nextRoute && (routeChanged || !draft || draft.id) && groups.some(group => group.id === nextRoute)) chooseGroup(nextRoute);
    ensureShell(); render(); requestRefresh(true, true);
  },
  hide() { capturePrompt(); captureScroll(); rememberDraft(); active = false; abortReads(); integrationLifecycle("hide"); },
});
phone.addEventListener("change", () => {
  capturePrompt(); captureScroll(); abortReads();
  if (phone.matches) mobilePane = routeId ? "chat" : draft && !draft.id ? "settings" : "list";
  if (active) { render(); requestRefresh(true, true); }
});
document.addEventListener("burt:lang", () => { if (active) { capturePrompt(); render(); } });
