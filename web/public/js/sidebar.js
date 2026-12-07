import { getJson, h, icon, ICONS, projectPrefix, PROJECT_SIDEBAR_KEY } from "./api.js";
import { t, tr, formatText } from "./i18n.js";
import { duration, usd, fill } from "./ui.js";
import { listenWorkspaceEvents } from "./workspace-events.js";
import { projectPicker } from "./project-picker.js";
import { openSpendReceipt, receiptIcon, receiptLabel } from "./spend-receipt.js";
import { localNavigation } from "./local-agents.js";

let rail, mobileNav, moreDialog, receiptDialog, receiptRequest, metadata = {}, snapshot = null, currentView = "workspace", timer, controller, generation = 0;
const projectFrame = Boolean(projectPrefix && window.frameElement);
const desktopTitleBar = projectFrame && Boolean(window.parent.burtMacDesktop);
const storageKey = projectFrame ? PROJECT_SIDEBAR_KEY : "burt-sidebar";
let showLocalPages = false;
if (projectFrame) document.documentElement.dataset.projectFrame = "";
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
  if (toggle) {
    const label = open ? tr("收起侧栏", "Collapse sidebar") : tr("展开侧栏", "Expand sidebar");
    toggle.setAttribute("aria-expanded", String(open));
    toggle.setAttribute("aria-label", label);
    toggle.title = label;
  }
  for (const link of rail.querySelectorAll(".rail-btn")) {
    if (link.dataset.localPage === "local-agents") {
      if (currentView === "agents") link.setAttribute("aria-current", "page");
      else link.removeAttribute("aria-current");
    }
    const label = link.querySelector("[data-i18n]");
    link.title = label ? t(label.dataset.i18n) : link.textContent;
    const badge = link.querySelector(".rail-count, .badge");
    link.setAttribute("aria-label", link.title + (badge && !badge.hidden ? ` (${badge.textContent})` : ""));
  }
}
function toggleLayout() {
  expandedPreference = !expanded();
  try { localStorage.setItem(storageKey, expandedPreference ? "expanded" : "collapsed"); } catch { /* This visit still honors the button. */ }
  setLayout();
}
export function sidebarRoute(view) {
  receiptRequest?.abort();
  receiptDialog?.close();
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
  const labels = { groups: tr("群聊", "Chats"), runs: tr("记录", "History"), settings: tr("设置", "Settings") };
  for (const link of mobileNav.querySelectorAll("a.mobile-nav-link")) {
    const view = link.dataset.view;
    link.querySelector(".mobile-nav-label").textContent = labels[view];
    link.setAttribute("aria-label", labels[view]);
    if (view === currentView) link.setAttribute("aria-current", "page"); else link.removeAttribute("aria-current");
  }
  const more = mobileNav.querySelector("button");
  more.setAttribute("aria-label", tr("更多页面", "More pages"));
  more.querySelector(".mobile-nav-label").textContent = tr("更多", "More");
  more.setAttribute("aria-expanded", String(Boolean(moreDialog?.open)));
  if (!["groups", "runs", "settings", "onboarding"].includes(currentView)) more.setAttribute("aria-current", "page"); else more.removeAttribute("aria-current");
}
async function printReceipt(event) {
  if (!snapshot || document.hidden || receiptRequest || receiptDialog?.open) return;
  const trigger = event.currentTarget;
  const request = receiptRequest = new AbortController();
  let spend = snapshot.spend, stale = false;
  try {
    const latest = await getJson("/api/workspace/sidebar", { signal: request.signal });
    spend = latest.spend;
    if (latest.revision >= snapshot.revision && latest.serverNow >= snapshot.serverNow) {
      snapshot = latest;
      paint();
    }
  } catch {
    stale = true;
  } finally {
    receiptRequest = null;
  }
  if (!request.signal.aborted && !document.hidden && trigger.isConnected && !trigger.closest("dialog:not([open])")) {
    try {
      if (await window.top.burtSpendReceipt?.open({ spend, project: metadata.workspace, stale })) return;
    } catch { /* Keep the receipt available in-app when a native window cannot open. */ }
    receiptDialog = openSpendReceipt(spend, metadata.workspace, trigger, stale);
  }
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
    ].filter(([route]) => !showLocalPages || route !== "agents").map(([route, zh, en]) => h("a", { class: "btn", href: `#${route}`, onclick: close }, tr(zh, en))),
    showLocalPages ? mountedLocalLinks() : null,
    h("button", { class: "btn mobile-receipt", type: "button", disabled: !snapshot, "aria-haspopup": "dialog", onclick: printReceipt }, receiptLabel())));
  document.body.append(moreDialog);
  moreDialog.showModal(); trigger.setAttribute("aria-expanded", "true");
}

function mountedLocalLinks() {
  const nav = localNavigation(currentView === "agents" ? "local-agents" : null);
  for (const anchor of nav.querySelectorAll("a")) anchor.target = "_top";
  return nav;
}
function mountMobileNav() {
  const icons = {
    groups: ["M4 4h16v12H8l-4 4V4z"],
    runs: ["M3 11a9 9 0 1 1 2 7", "M3 4v7h7", "M12 7v5l3 2"],
    settings: [{ tag: "circle", cx: 12, cy: 7, r: 3 }, "M5 21v-2a7 7 0 0 1 14 0v2"],
  };
  mobileNav = h("nav", { class: "mobile-nav", "aria-label": tr("手机导航", "Mobile navigation") }, ...["groups", "runs", "settings"].map(view =>
    h("a", { class: "mobile-nav-link", href: view === "settings" ? "#settings/general" : `#${view}`, "data-view": view },
      h("span", { class: "mobile-nav-icon" }, icon(icons[view], 21)),
      h("span", { class: "mobile-nav-label" }))));
  mobileNav.append(h("button", { type: "button", class: "mobile-nav-link", "aria-haspopup": "dialog", "aria-expanded": "false", onclick: showMore }, h("span", { class: "mobile-nav-icon" }, icon(ICONS.panel, 21)), h("span", { class: "mobile-nav-label" })));
  document.body.append(mobileNav);
}
function paint() {
  if (!rail) return;
  if (!projectFrame) {
    rail.querySelector(".rail-workspace-name").textContent = metadata.workspace || tr("当前工作区", "Current workspace");
    rail.querySelector(".rail-workspace-local").textContent = tr("本机", "Local");
  }
  rail.querySelector(".rail-active-label").textContent = tr("进行中", "In progress");
  const receipt = rail.querySelector(".rail-receipt");
  receipt.title = receiptLabel();
  receipt.setAttribute("aria-label", receipt.title);
  receipt.disabled = !snapshot;
  const mobileReceipt = moreDialog?.querySelector(".mobile-receipt");
  if (mobileReceipt) {
    mobileReceipt.textContent = receipt.title;
    mobileReceipt.disabled = !snapshot;
  }
  if (snapshot) {
    for (const [view, count] of [["tasks", snapshot.counts.needsAttentionTasks], ["runs", snapshot.counts.pendingPermissions]]) {
      const link = rail.querySelector(`[data-view="${view}"]`); let badge = link.querySelector(".rail-count");
      if (!badge) { badge = h("b", { class: "rail-count" }); link.append(badge); }
      badge.hidden = count === 0; badge.textContent = String(count);
    }
    const items = snapshot.active.slice(0, 5);
    rail.querySelector(".rail-active-list").replaceChildren(...(items.length ? items.map(item => h("a", { class: "rail-active-item", href: `#runs/${item.runId}`, title: item.title },
      h("i", { class: `rail-state ${item.status === "awaiting" ? "waiting" : "running"}`, "aria-hidden": "true" }), h("span", { class: "ellipsis" }, item.title),
      item.status === "awaiting" ? h("small", {}, tr("待确认", "Pending"))
        : h("small", { "data-run-start": item.startedAt }, duration(item.startedAt)))) : [h("span", { class: "muted small" }, tr("暂无进行中的运行", "No active runs"))]));
    const { spentToday, dailyBudgetUsd } = snapshot.spend;
    fill(rail.querySelector(".rail-budget-summary"), h("span", { class: "muted small" }, tr("今日花费", "Today’s spend")),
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
  const toggle = desktopTitleBar ? null
    : h("button", { type: "button", class: "rail-collapse console-arrow", onclick: toggleLayout }, icon(ICONS.panel, 16));
  const header = h("div", { class: "rail-header" }, logo, toggle);
  const links = h("div", { class: "rail-links" });
  for (const view of ["tasks", "groups", "agents", "runs", "memory", "skills"]) links.append(rail.querySelector(`[data-view="${view}"]`));
  const projectAgentsLink = links.querySelector('[data-view="agents"]');
  const footer = h("div", { class: "rail-footer" }, rail.querySelector('[data-view="settings"]'), rail.querySelector(".rail-theme"));
  const localLinks = h("div", { hidden: true });
  rail.replaceChildren(header, projectFrame ? localLinks : null,
    projectFrame ? projectPicker().node : h("a", { href: "#workspace", class: "rail-workspace" }, icon(ICONS.folder, 20), h("span", {}, h("b", { class: "rail-workspace-name" }), h("small", { class: "rail-workspace-local muted" }))),
    links,
    h("div", { class: "rail-active" }, h("span", { class: "rail-active-label muted small" }), h("div", { class: "rail-active-list" })),
    h("div", { class: "rail-budget" }, h("a", { href: "#settings/budget", class: "rail-budget-summary" }),
      h("button", { class: "icon-btn rail-receipt", type: "button", "aria-haspopup": "dialog", onclick: printReceipt }, icon(receiptIcon, 18))), footer);
  if (projectFrame) {
    const paintLocalLinks = () => {
      projectAgentsLink.hidden = showLocalPages;
      localLinks.hidden = !showLocalPages;
      if (showLocalPages) localLinks.replaceChildren(mountedLocalLinks());
    };
    window.addEventListener("message", event => {
      if (event.origin !== location.origin || event.source !== window.parent || event.data?.type !== "burt:projects") return;
      if (showLocalPages !== (event.data.localAgents === true)) {
        showLocalPages = event.data.localAgents === true;
        paintLocalLinks();
      }
    });
    document.addEventListener("burt:lang", paintLocalLinks);
    const mobile = matchMedia("(max-width: 760px)");
    const mode = document.getElementById("workspace-mode");
    const workspaceHeader = document.getElementById("workspace-header");
    const picker = rail.querySelector(".project-picker");
    const placeMode = () => {
      if (mobile.matches) picker.after(mode);
      else workspaceHeader.append(mode);
    };
    mode.addEventListener("click", () => { if (mobile.matches) picker.open = false; });
    mobile.addEventListener("change", placeMode);
    placeMode();
  }
  if (desktopTitleBar) {
    window.addEventListener("message", event => {
      if (event.origin !== location.origin || event.source !== window.parent) return;
      if (event.data?.type !== "burt:projects" || typeof event.data.sidebarExpanded !== "boolean" ||
          expandedPreference === event.data.sidebarExpanded) return;
      expandedPreference = event.data.sidebarExpanded;
      setLayout();
    });
  }
  listenWorkspaceEvents(event => {
    clearTimeout(timer);
    if (event.type === "pause" || document.hidden) { receiptRequest?.abort(); controller?.abort(); generation++; return; }
    timer = setTimeout(refresh, 100);
  });
  // Only elapsed labels change here. All data requests are driven by existing SSE.
  setInterval(() => {
    if (document.hidden) return;
    for (const label of rail.querySelectorAll("[data-run-start]")) {
      const next = duration(Number(label.dataset.runStart));
      if (label.textContent !== next) label.textContent = next;
    }
  }, 30_000);
  document.addEventListener("burt:lang", paint);
  paint();
}
