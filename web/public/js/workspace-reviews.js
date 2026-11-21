import { agentText } from "./agent-labels.js";
import { getJson, sendJson, h, icon, ICONS } from "./api.js";
import { tr, formatText } from "./i18n.js";
import { agentAvatar } from "./ui.js";
import { registerView } from "./views.js";
import { listenWorkspaceEvents } from "./workspace-events.js";
import { reviewCountForPath } from "./review-data.js";

const STATUS = { idle: ["等待开始", "Queued"], running: ["进行中", "Working"], awaiting: ["等待授权", "Waiting for approval"], done: ["已完成", "Completed"], tested: ["测试通过", "Tests passed"], failed: ["失败", "Failed"], stopped: ["已停止", "Stopped"] };

export function initWorkspaceReviews({ getEditor, getTab, isSplit = () => false }) {
  let reviews = [], agents = [], counts = [], selectedRun = "", active = false, activity = null;
  let stopEvents = null, summaryTimer, fileTimer, revision = -1, generation = 0;
  let loadedKey = "", fileRequest = 0, summaryRequest = 0, nextCursor = null;
  let zoneEditor = null, zoneIds = [], zones = [], signature = "", closeMenu = () => {};
  const assignees = new Map();
  const sidebar = document.getElementById("workspace-members"), outside = document.getElementById("reviews-outside-diff"), pager = document.getElementById("review-pagination");
  const currentFile = () => { const tab = getTab(); return tab?.diff ? tab.path.slice(5) : tab?.path; };
  const scope = () => selectedRun || activity?.run.id || "";
  const visible = () => active && !document.hidden;
  function markFiles() {
    for (const row of document.querySelectorAll(".tree-row[data-path]")) {
      const n = reviewCountForPath(counts, row.dataset.path, row.dataset.kind === "dir");
      let badge = row.querySelector(".review-file-mark");
      if (!n) { badge?.remove(); continue; }
      if (!badge) { badge = h("span", { class: "review-file-mark" }); row.append(badge); }
      const label = formatText(tr("{0} 条待处理评审意见", "{0} open review comments"), [n]);
      if (badge.textContent !== String(n)) badge.textContent = String(n);
      badge.title = label; badge.setAttribute("aria-label", label);
    }
  }
  function assigneeMenu(button, selected, choose) {
    closeMenu();
    const menu = h("div", { class: "review-agent-menu", role: "menu", "aria-label": tr("选择处理意见的智能体", "Choose an agent for this review") });
    const close = () => { menu.remove(); button.setAttribute("aria-expanded", "false"); document.removeEventListener("pointerdown", outsideClick); document.removeEventListener("keydown", key); window.removeEventListener("resize", close); };
    const outsideClick = event => { if (!menu.contains(event.target) && !button.contains(event.target)) close(); };
    const key = event => {
      const items = [...menu.querySelectorAll("button")], i = items.indexOf(document.activeElement);
      if (event.key === "Escape") { event.preventDefault(); close(); button.focus(); }
      if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
        event.preventDefault(); items[event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : (i + (event.key === "ArrowUp" ? -1 : 1) + items.length) % items.length]?.focus();
      }
    };
    for (const agent of agents.filter(a => a.enabled)) menu.append(h("button", { type: "button", role: "menuitemradio", "aria-checked": String(agent.id === selected), onclick: () => { choose(agent.id); close(); button.focus(); } }, agentAvatar(agent, 20), agentText(agent, "name")));
    document.body.append(menu);
    const rect = button.getBoundingClientRect();
    menu.style.left = `${Math.max(8, Math.min(rect.left, innerWidth - menu.offsetWidth - 8))}px`;
    menu.style.top = `${rect.bottom + menu.offsetHeight < innerHeight - 8 ? rect.bottom + 4 : Math.max(8, rect.top - menu.offsetHeight - 4)}px`;
    button.setAttribute("aria-expanded", "true");
    document.addEventListener("pointerdown", outsideClick); document.addEventListener("keydown", key); window.addEventListener("resize", close);
    menu.querySelector('[aria-checked="true"]')?.focus(); closeMenu = close;
  }
  function card(review) {
    const reviewer = agents.find(a => a.id === review.agentId) ?? { name: review.agentId };
    const applied = review.status === "applied", dismissed = review.status === "dismissed";
    const details = h("details", { class: `review-card review-${review.severity}`, "data-review-id": review.id, open: !dismissed });
    const state = applied ? tr("已交给任务", "Handed to task") : dismissed ? tr("已忽略 · 展开", "Dismissed · expand") : tr("评审意见", "Review comment");
    details.append(h("summary", { class: "review-heading" }, agentAvatar(reviewer, 24), h("b", {}, reviewer.name), h("span", { class: "muted" }, `· ${state}`), h("span", { class: "review-location mono" }, `L${review.line}`)));
    const body = h("div", { class: "review-content" }, h("p", {}, review.text)), actions = h("div", { class: "review-actions" }), feedback = h("div", { class: "review-feedback", role: "status" });
    const update = async fn => {
      closeMenu(); const buttons = [...body.querySelectorAll("button")]; buttons.forEach(b => b.disabled = true);
      try { await fn(); await loadFile(true); } catch (e) { feedback.textContent = tr("操作失败：", "Action failed: ") + e.message; buttons.forEach(b => b.disabled = false); }
    };
    if (applied) actions.append(h("a", { class: "btn small", href: "#tasks" }, tr("查看任务", "Open task")), h("a", { class: "muted small", href: `#runs/${review.runId}` }, tr("来源运行", "Source run")));
    else if (dismissed) actions.append(h("button", { type: "button", class: "btn small", onclick: () => update(() => sendJson(`/api/reviews/${review.id}`, { status: "open" }, "PUT")) }, tr("重新打开", "Reopen")));
    else {
      let assignee = assignees.get(review.id) || "burt";
      if (!agents.some(a => a.id === assignee && a.enabled)) assignee = agents.find(a => a.enabled)?.id || "";
      const apply = h("button", { type: "button", class: "btn small review-apply", disabled: !assignee, onclick: () => update(() => sendJson(`/api/reviews/${review.id}/apply`, { agentId: assignee })) });
      const label = () => { const name = agentText(agents.find(a => a.id === assignee), "name") ?? "Burt"; apply.textContent = formatText(tr("让 {0} 修改", "Ask {0} to fix"), [name]); }; label();
      const choose = h("button", { type: "button", class: "btn small review-choose", "aria-haspopup": "menu", "aria-expanded": "false", "aria-label": tr("选择智能体", "Choose agent"), onclick: () => assigneeMenu(choose, assignee, id => { assignee = id; assignees.set(review.id, id); label(); }) }, icon(ICONS.chevron, 12));
      actions.append(h("div", { class: "review-assign" }, apply, choose), h("button", { type: "button", class: "btn small review-dismiss", onclick: () => update(() => sendJson(`/api/reviews/${review.id}`, { status: "dismissed" }, "PUT")) }, tr("忽略", "Dismiss")));
    }
    body.append(actions, feedback); details.append(body); details.addEventListener("toggle", () => requestAnimationFrame(layoutZones)); return details;
  }
  function clearZones() {
    if (zoneEditor) zoneEditor.changeViewZones(accessor => zoneIds.forEach(id => accessor.removeZone(id)));
    zoneIds = []; zones = []; zoneEditor = null;
  }
  function layoutZones() {
    if (!zoneEditor || zoneEditor !== getEditor()) return;
    zoneEditor.changeViewZones(accessor => zones.forEach((zone, i) => {
      zone.domNode.style.maxWidth = `${zoneEditor.getLayoutInfo().contentWidth}px`;
      zone.heightInPx = Math.ceil(zone.domNode.firstElementChild.getBoundingClientRect().height) + 16; accessor.layoutZone(zoneIds[i]);
    }));
  }
  function draw(force = false) {
    markFiles(); const editor = getEditor(), tab = getTab();
    const next = JSON.stringify([tab?.path, reviews, agents, !!editor, isSplit()]);
    if (!force && next === signature && zoneEditor === editor) return;
    signature = next; closeMenu(); clearZones(); outside.replaceChildren(); outside.hidden = true;
    pager.replaceChildren(); pager.hidden = !nextCursor;
    if (nextCursor) pager.append(h("button", { type: "button", class: "btn small", onclick: () => loadFile(false, true).catch(() => {}) }, tr("加载更多评审意见", "Load more review comments")));
    if (!tab) return;
    const model = editor?.getModel();
    for (const review of reviews) {
      if (!model || (tab.diff && (!tab.versions.modifiedExists || isSplit()))) { outside.hidden = false; outside.append(card(review)); continue; }
      const domNode = h("div", { class: "review-zone" }, card(review));
      // Monaco's diff mouse handler expects HTML targets; SVG button icons are interactive UI.
      for (const event of ["mousedown", "mouseup", "click", "dblclick"]) domNode.addEventListener(event, e => e.stopPropagation());
      const zone = { afterLineNumber: Math.min(review.line, model.getLineCount()), heightInPx: review.status === "dismissed" ? 52 : 152, domNode, suppressMouseDown: false };
      zoneEditor = editor; zones.push(zone); editor.changeViewZones(accessor => zoneIds.push(accessor.addZone(zone)));
    }
    requestAnimationFrame(layoutZones);
  }
  function renderMembers() {
    sidebar.hidden = !activity; sidebar.replaceChildren(); if (!activity) return;
    const { group, run, states } = activity, members = [...group.members];
    if (!members.some(m => m.agentId === group.leaderId)) members.unshift({ agentId: group.leaderId, duty: tr("主持", "Lead") });
    sidebar.append(h("div", { class: "label members-label" }, tr("群组成员", "Group members")), h("div", { class: "members-group", title: run.title }, group.name), ...members.map(member => {
      const agent = agents.find(a => a.id === member.agentId); if (!agent) return null;
      const state = states[agent.id] || "idle";
      return h("a", { class: "workspace-member", href: `#runs/${run.id}:${encodeURIComponent(agent.id)}`, "data-member-id": agent.id, "data-state": state }, agentAvatar(agent, 28), h("span", { class: "member-meta" }, h("b", {}, agentText(agent, "name")), h("span", {}, `${member.duty || agentText(agent, "role")} · ${tr(...STATUS[state])}`)), h("i", { class: `member-dot ${state}`, "aria-hidden": "true" }));
    }));
  }
  async function loadFile(force = false, append = false) {
    const file = currentFile(), key = `${scope()}|${file || ""}`;
    if (!file) { loadedKey = key; reviews = []; nextCursor = null; draw(true); return; }
    if (!visible() || (!force && !append && loadedKey === key)) { draw(); return; }
    const request = ++fileRequest, gen = generation;
    const query = new URLSearchParams({ file, limit: "50" }); if (scope()) query.set("runId", scope()); if (append && nextCursor) query.set("cursor", nextCursor);
    const data = await getJson(`/api/reviews?${query}`);
    if (gen !== generation || request !== fileRequest || key !== `${scope()}|${currentFile() || ""}` || !visible()) return;
    reviews = append ? [...reviews, ...data.reviews.filter(r => !reviews.some(old => old.id === r.id))] : data.reviews;
    nextCursor = data.nextCursor; loadedKey = key; draw(true);
  }
  async function summary(forceFile = false) {
    if (!visible()) return;
    const request = ++summaryRequest, gen = generation;
    const data = await getJson(`/api/workspace/activity${selectedRun ? "?runId=" + encodeURIComponent(selectedRun) : ""}`);
    if (gen !== generation || request !== summaryRequest || !visible()) return;
    const changed = revision !== data.revision, previousScope = scope(); revision = data.revision;
    agents = data.agents; activity = data.activity; counts = data.openCounts; renderMembers(); markFiles();
    await loadFile(forceFile || changed || previousScope !== scope());
  }
  function onEvent(event) {
    if (!visible()) return;
    if (event.type === "resync" || event.type === "activity") {
      clearTimeout(summaryTimer); summaryTimer = setTimeout(() => summary(event.type === "resync" && !event.fallback).catch(() => {}), 100);
    } else if (["review_comment", "review_status"].includes(event.type) && (!scope() || event.runId === scope())) {
      counts = counts.filter(item => item.file !== event.file);
      const count = scope() ? event.runOpenCount : event.openCount; if (count) counts.push({ file: event.file, count }); markFiles();
      if (event.file === currentFile()) { clearTimeout(fileTimer); fileTimer = setTimeout(() => loadFile(true).catch(() => {}), 100); }
    }
  }
  registerView("workspace", {
    show(runId) {
      const nextRun = runId || "";
      if (active && selectedRun === nextRun) { draw(true); renderMembers(); return; }
      generation++; selectedRun = nextRun; active = true; loadedKey = ""; revision = -1; reviews = []; counts = []; activity = null; nextCursor = null; draw(true); renderMembers();
      stopEvents?.(); stopEvents = listenWorkspaceEvents(onEvent);
    },
    hide() { generation++; active = false; clearTimeout(summaryTimer); clearTimeout(fileTimer); stopEvents?.(); stopEvents = null; closeMenu(); },
  });
  document.addEventListener("burt:lang", () => { draw(true); renderMembers(); });
  const observer = new MutationObserver(records => {
    if (records.some(r => [...r.addedNodes, ...r.removedNodes].some(n => n.nodeType === 1 && !n.classList.contains("review-file-mark")))) markFiles();
  });
  observer.observe(document.getElementById("tree"), { childList: true, subtree: true });
  return { modelChanged() { loadedKey = ""; reviews = []; nextCursor = null; draw(true); loadFile(true).catch(() => {}); }, beforeEditorChange: clearZones, layout() { draw(); layoutZones(); } };
}
