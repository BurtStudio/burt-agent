import { getJson, h, icon, ICONS } from "./api.js";
import { t, tr, formatText } from "./i18n.js";
import { duration, usd, fill } from "./ui.js";
import { listenWorkspaceEvents } from "./workspace-events.js";

let rail, mobileNav, moreDialog, metadata = {}, snapshot = null, currentView = "workspace", timer, clock, controller, generation = 0;
const storageKey = "burt-sidebar";
let expandedPreference;
function expanded() {
  if (expandedPreference === undefined) {
    expandedPreference = true;
    try {
      const stored = localStorage.getItem(storageKey);
      if (stored === "expanded" || stored === "collapsed") expandedPreference = stored === "expanded";
    } catch { /* Keep the manual state for this visit when storage is unavailable. */ }
  }
  return expandedPreference;
}
function setLayout() {
  const open = expanded(); rail.classList.toggle("expanded", open);
  document.documentElement.dataset.sidebar = open ? "expanded" : "collapsed";
  const toggle = rail.querySelector(".rail-collapse");
  toggle.setAttribute("aria-expanded", String(open));
  toggle.setAttribute("aria-label", open ? tr("收起侧栏", "Collapse sidebar") : tr("展开侧栏", "Expand sidebar"));
  toggle.title = toggle.getAttribute("aria-label");
  for (const link of rail.querySelectorAll(".rail-btn")) {
    const label = link.querySelector("[data-i18n]");
    link.title = label ? t(label.dataset.i18n) : link.textContent;
    const badge = link.querySelector(".rail-count, .badge");
    link.setAttribute("aria-label", link.title + (badge && !badge.hidden ? ` (${badge.textContent})` : ""));
  }
}
export function sidebarRoute(view) {
  moreDialog?.close();
  currentView = view;
  document.documentElement.dataset.view = view;
  if (rail) setLayout();
  paintMobile();
}
function paintMobile() {
  if (!mobileNav) return;
  mobileNav.hidden = currentView === "onboarding";
  mobileNav.setAttribute("aria-label", tr("手机导航", "Mobile navigation"));
  const labels = { groups: tr("群聊", "Chats"), inbox: tr("待确认", "Approvals"), runs: tr("记录", "History"), settings: tr("设置", "Settings") };
  for (const link of mobileNav.querySelectorAll("a.mobile-nav-link")) {
    const view = link.dataset.view, count = view === "inbox" ? (snapshot?.counts.pendingPermissions ?? 0) + (snapshot?.counts.pendingDrafts ?? 0) : 0;
    link.querySelector(".mobile-nav-label").textContent = labels[view];
    link.setAttribute("aria-label", labels[view] + (count ? ` (${count})` : ""));
    if (view === currentView) link.setAttribute("aria-current", "page"); else link.removeAttribute("aria-current");
    const badge = link.querySelector(".badge");
    if (badge) { badge.hidden = count === 0; badge.textContent = String(count); }
  }
  const more = mobileNav.querySelector("button");
  more.setAttribute("aria-label", tr("更多页面", "More pages"));
  more.querySelector(".mobile-nav-label").textContent = tr("更多", "More");
  more.setAttribute("aria-expanded", String(Boolean(moreDialog?.open)));
  if (!["groups", "inbox", "runs", "settings", "onboarding"].includes(currentView)) more.setAttribute("aria-current", "page"); else more.removeAttribute("aria-current");
}
function showMore() {
  moreDialog?.remove();
  const trigger = mobileNav.querySelector("button");
  const close = () => moreDialog.close();
  moreDialog = h("dialog", { class: "mobile-more", "aria-label": tr("更多页面", "More pages"), onclose: () => { trigger.setAttribute("aria-expanded", "false"); trigger.focus(); } },
    h("div", { class: "row" }, h("h2", {}, tr("更多页面", "More pages")), h("span", { class: "spacer" }), h("button", { type: "button", class: "icon-btn", "aria-label": tr("关闭", "Close"), onclick: close }, icon(ICONS.close, 20))),
    h("nav", { "aria-label": tr("工作区页面", "Workspace pages") }, ...[
      ["workspace", "工作台", "Workspace"], ["tasks", "任务", "Tasks"], ["groups", "群组", "Groups"], ["agents", "智能体", "Agents"], ["runs", "运行记录", "Runs"],
      ["memory", "记忆", "Memory"], ["skills", "技能", "Skills"], ["preview", "UI 预览", "UI preview"], ["settings/models", "模型与密钥", "Models & keys"], ["settings/policies", "沙箱与权限", "Sandbox & permissions"],
    ].map(([route, zh, en]) => h("a", { class: "btn", href: `#${route}`, onclick: close }, tr(zh, en)))));
  document.body.append(moreDialog);
  moreDialog.showModal(); trigger.setAttribute("aria-expanded", "true");
}
function mountMobileNav() {
  const icons = {
    groups: ["M4 4h16v12H8l-4 4V4z"],
    inbox: ICONS.shield,
    runs: ["M3 11a9 9 0 1 1 2 7", "M3 4v7h7", "M12 7v5l3 2"],
    settings: [{ tag: "circle", cx: 12, cy: 7, r: 3 }, "M5 21v-2a7 7 0 0 1 14 0v2"],
  };
  mobileNav = h("nav", { class: "mobile-nav", "aria-label": tr("手机导航", "Mobile navigation") }, ...["groups", "inbox", "runs", "settings"].map(view =>
    h("a", { class: `mobile-nav-link${view === "inbox" ? " inbox-btn mobile-nav-inbox" : ""}`, href: view === "settings" ? "#settings/general" : `#${view}`, "data-view": view },
      h("span", { class: "mobile-nav-icon" }, icon(icons[view], 21), view === "inbox" ? h("b", { class: "badge mobile-nav-count", hidden: true, "aria-hidden": "true" }) : null),
      h("span", { class: "mobile-nav-label" }))));
  mobileNav.append(h("button", { type: "button", class: "mobile-nav-link", "aria-haspopup": "dialog", "aria-expanded": "false", onclick: showMore }, h("span", { class: "mobile-nav-icon" }, icon(ICONS.panel, 21)), h("span", { class: "mobile-nav-label" })));
  document.body.append(mobileNav);
}
function paint() {
  if (!rail) return;
  rail.querySelector(".rail-workspace-name").textContent = metadata.workspace || tr("当前工作区", "Current workspace");
  rail.querySelector(".rail-workspace-local").textContent = tr("本机", "Local");
  rail.querySelector(".rail-nav-label").textContent = tr("工作区", "Workspace");
  rail.querySelector(".rail-active-label").textContent = tr("进行中", "In progress");
  if (snapshot) {
    for (const [view, count] of [["tasks", snapshot.counts.needsAttentionTasks], ["runs", snapshot.counts.pendingPermissions]]) {
      const link = rail.querySelector(`[data-view="${view}"]`); let badge = link.querySelector(".rail-count");
      if (!badge) { badge = h("b", { class: "rail-count" }); link.append(badge); }
      badge.hidden = count === 0; badge.textContent = String(count);
    }
    const inbox = rail.querySelector('[data-view="inbox"]');
    let inboxBadge = inbox.querySelector(".badge");
    if (!inboxBadge) { inboxBadge = h("b", { class: "badge", "aria-hidden": "true" }); inbox.append(inboxBadge); }
    const inboxCount = snapshot.counts.pendingPermissions + (snapshot.counts.pendingDrafts ?? 0);
    inboxBadge.hidden = inboxCount === 0;
    inboxBadge.textContent = String(inboxCount);
    const items = snapshot.active.slice(0, 5);
    rail.querySelector(".rail-active-list").replaceChildren(...(items.length ? items.map(item => h("a", { class: "rail-active-item", href: `#runs/${item.runId}`, title: item.title },
      h("i", { class: `rail-state ${item.status === "awaiting" ? "waiting" : "running"}`, "aria-hidden": "true" }), h("span", { class: "ellipsis" }, item.title),
      h("small", {}, item.status === "awaiting" ? tr("待确认", "Pending") : duration(item.startedAt)))) : [h("span", { class: "muted small" }, tr("暂无进行中的运行", "No active runs"))]));
    const { spentToday, dailyBudgetUsd } = snapshot.spend;
    fill(rail.querySelector(".rail-budget"), h("span", { class: "muted small" }, tr("今日花费", "Today’s spend")),
      h("div", {}, h("strong", {}, snapshot.spend.costKnown === false ? "—" : usd(spentToday)), h("span", { class: "muted small" }, dailyBudgetUsd ? ` / ${usd(dailyBudgetUsd)} ${tr("预算", "budget")}` : ` · ${tr("未设预算", "No budget set")}`)),
      dailyBudgetUsd && snapshot.spend.costKnown !== false ? h("div", { class: "tick-meter", "aria-label": formatText(tr("已用预算 {0}%", "Budget used {0}%"), [Math.round(spentToday / dailyBudgetUsd * 100)]), style: `--fill:${Math.min(100, spentToday / dailyBudgetUsd * 100)}%` }, h("i")) : null);
  }
  setLayout();
  paintMobile();
}
async function refresh() {
  if (document.hidden) return;
  controller?.abort(); controller = new AbortController(); const ticket = ++generation;
  try { const next = await getJson("/api/workspace/sidebar", { signal: controller.signal }); if (ticket === generation && !document.hidden) { snapshot = next; paint(); } }
  catch (error) { if (error.name !== "AbortError" && ticket === generation) rail.querySelector(".rail-active-list").replaceChildren(h("span", { class: "muted small" }, tr("状态暂不可用", "Status unavailable"))); }
}
export function initSidebar(meta) {
  metadata = meta; rail = document.querySelector(".rail");
  mountMobileNav();
  const logo = rail.querySelector(".rail-logo"); logo.append(h("strong", { class: "rail-wordmark" }, "Burt"));
  const toggle = h("button", { type: "button", class: "rail-collapse console-arrow", onclick: () => {
    expandedPreference = !expanded();
    try { localStorage.setItem(storageKey, expandedPreference ? "expanded" : "collapsed"); } catch { /* This visit still honors the button. */ }
    setLayout();
  } }, icon(ICONS.panel, 16));
  const header = h("div", { class: "rail-header" }, logo, toggle);
  const links = h("div", { class: "rail-links" });
  for (const view of ["workspace", "tasks", "groups", "agents", "runs", "memory", "skills", "inbox"]) links.append(rail.querySelector(`[data-view="${view}"]`));
  const footer = h("div", { class: "rail-footer" }, rail.querySelector('[data-view="settings"]'), rail.querySelector(".rail-theme"));
  rail.replaceChildren(header,
    h("a", { href: "#workspace", class: "rail-workspace" }, icon(ICONS.folder, 20), h("span", {}, h("b", { class: "rail-workspace-name" }), h("small", { class: "rail-workspace-local muted" }))),
    h("span", { class: "rail-nav-label muted small" }), links,
    h("div", { class: "rail-active" }, h("span", { class: "rail-active-label muted small" }), h("div", { class: "rail-active-list" })),
    h("a", { href: "#settings/budget", class: "rail-budget" }), footer);
  listenWorkspaceEvents(event => {
    clearTimeout(timer);
    if (event.type === "pause" || document.hidden) { controller?.abort(); generation++; return; }
    timer = setTimeout(refresh, 100);
  });
  // Only elapsed labels change here. All data requests are driven by existing SSE.
  clock = setInterval(() => { if (!document.hidden) paint(); }, 30_000);
  document.addEventListener("burt:lang", paint);
  paint();
}
