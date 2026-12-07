// Burt web UI entry (ES module, no build step, no third-party framework).
import { getJson } from "./js/api.js";
import { applyI18n } from "./js/i18n.js";
import { toggleTheme } from "./js/theme.js";
import { initWorkspace } from "./js/workspace.js";
import { initChat, openProjectChat, setChatModel } from "./js/chat.js";
import { initSettings, showSettingsTab, updateSettingsMeta } from "./js/settings.js";
import { initProviders, providerRevisionKey } from "./js/providers.js";
import { showOnboarding, needsSetup } from "./js/onboarding.js";
import { VIEWS } from "./js/views.js";
import { initSidebar, sidebarRoute } from "./js/sidebar.js";
import { initPanels, panelRoute } from "./js/panels.js";
import { initChoiceKeyboard } from "./js/ui.js";
import "./js/tasks.js";
import "./js/runs.js";
import "./js/groups.js";
import "./js/agents.js";
import "./js/memory.js";
import "./js/skills.js";
import "./js/preview.js";
import "./js/policies.js";
import "./js/budget.js";
import "./js/codex-view.js";

let meta = {};
let current = null;

async function refreshMeta() {
  try { meta = await getJson("/api/meta"); } catch { meta = {}; }
  setChatModel(meta);
  updateSettingsMeta(meta);
}

async function syncProjectModel() {
  if (document.hidden || window.frameElement?.hidden) return;
  await refreshMeta();
  if (current === "onboarding" && meta.model) location.hash = "#workspace";
}

function route() {
  const [head, sub, detail] = location.hash.replace(/^#/, "").split("/");
  if (head === "inbox") {
    location.replace("#tasks");
    return;
  }
  const view = head === "agents" && sub === "codex" ? "codex"
    : head === "settings" || head === "onboarding" || head !== "codex" && VIEWS[head] ? head : "workspace";
  if (current && current !== view) VIEWS[current]?.hide?.();
  current = view;
  for (const el of document.querySelectorAll("main.view")) el.hidden = el.id !== `view-${view}`;
  const nav = view === "onboarding" ? null : view === "panels" ? "skills" : view === "codex" ? "agents" : view;
  for (const a of document.querySelectorAll(".rail-btn")) {
    if (a.dataset.view === nav) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  }
  document.querySelector(".rail").hidden = view === "onboarding" && !document.documentElement.hasAttribute("data-project-frame");
  sidebarRoute(nav || view, sub);
  if (view === "settings") showSettingsTab(sub);
  if (view === "onboarding") showOnboarding(async () => { await refreshMeta(); location.hash = "#workspace"; });
  if (view === "workspace" && sub === "chat" && detail) {
    VIEWS[view]?.show?.();
    openProjectChat(detail);
  } else VIEWS[view]?.show?.(view === "codex" ? detail : sub);
  panelRoute(view, sub);
}

async function main() {
  applyI18n();
  initChoiceKeyboard();
  document.getElementById("theme-toggle").addEventListener("click", toggleTheme);
  try { meta = await getJson("/api/meta"); } catch {}
  initWorkspace(meta);
  initChat(meta);
  initPanels();
  initSettings(meta);
  initProviders(refreshMeta);
  document.addEventListener("burt:model", event => {
    meta = { ...meta, model: event.detail.model, provider: event.detail.provider, providerName: event.detail.providerName };
    updateSettingsMeta(meta);
  });
  for (const v of Object.values(VIEWS)) v.init?.(meta);
  initSidebar(meta);
  await refreshMeta();

  if (!location.hash.startsWith("#settings") && !/^#(?:agents|memory)(?:\/|$)/.test(location.hash)) {
    if (await needsSetup()) location.hash = "#onboarding";
    else if (location.hash === "#onboarding") location.hash = "#workspace";
  }
  route();
  window.addEventListener("hashchange", route);
  document.addEventListener("burt:lang", () => { route(); void refreshMeta(); });
  if (window.frameElement && document.documentElement.hasAttribute("data-project-frame")) {
    window.addEventListener("message", event => {
      if (event.origin !== location.origin || event.source !== window.parent || window.frameElement.hidden) return;
      if (event.data?.type === "burt:project-route" && location.hash === `#${event.data.route}`) route();
    });
    new MutationObserver(() => { void syncProjectModel(); })
      .observe(window.frameElement, { attributes: true, attributeFilter: ["hidden"] });
    document.addEventListener("visibilitychange", () => { void syncProjectModel(); });
    window.addEventListener("storage", event => {
      if (event.key === providerRevisionKey) void syncProjectModel();
    });
  }
}

main();
