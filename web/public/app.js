// Burt web UI entry (ES module, no build step, no third-party framework).
import { getJson } from "./js/api.js";
import { applyI18n, t } from "./js/i18n.js";
import { toggleTheme } from "./js/theme.js";
import { initWorkspace, attachEditor, editorUnavailable } from "./js/workspace.js";
import { initChat, setChatModel } from "./js/chat.js";
import { initSettings, showSettingsTab, updateSettingsMeta } from "./js/settings.js";
import { initProviders, providerName } from "./js/providers.js";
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
import "./js/inbox.js";
import "./js/preview.js";
import "./js/policies.js";
import "./js/budget.js";

const MONACO_BASE = "https://cdn.jsdelivr.net/npm/monaco-editor@0.52.0/min";
let meta = {};
let current = null;

async function refreshMeta() {
  try { meta = await getJson("/api/meta"); } catch { meta = {}; }
  const chip = document.getElementById("model-chip");
  chip.hidden = !meta.model;
  chip.textContent = meta.model ? `${meta.model} · ${providerName({ providerId: meta.provider, providerName: meta.providerName || meta.provider })}` : "";
  setChatModel(meta);
  updateSettingsMeta(meta);
}

function route() {
  const [head, sub] = location.hash.replace(/^#/, "").split("/");
  const view = head === "settings" || head === "onboarding" || VIEWS[head] ? head : "workspace";
  if (current && current !== view) VIEWS[current]?.hide?.();
  current = view;
  for (const el of document.querySelectorAll("main.view")) el.hidden = el.id !== `view-${view}`;
  const nav = view === "onboarding" ? null : view === "panels" ? "skills" : view;
  for (const a of document.querySelectorAll(".rail-btn")) {
    if (a.dataset.view === nav) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  }
  document.querySelector(".rail").hidden = view === "onboarding";
  sidebarRoute(view === 'panels' ? 'skills' : view, sub);
  if (view === "settings") showSettingsTab(sub);
  if (view === "onboarding") showOnboarding(async () => { await refreshMeta(); location.hash = "#workspace"; });
  VIEWS[view]?.show?.(sub);
  panelRoute(view, sub);
}

function loadMonaco() {
  return new Promise((resolve, reject) => {
    const amd = window.require;
    if (!amd?.config) { reject(new Error("monaco loader missing")); return; }
    window.MonacoEnvironment = {
      getWorkerUrl(_id, _label) {
        // This is the AMD distribution. Its worker bootstrap loads the requested module;
        // the per-language *.worker.js entry points belong to the ESM distribution.
        const src = `self.MonacoEnvironment={baseUrl:"${MONACO_BASE}/"};importScripts("${MONACO_BASE}/vs/base/worker/workerMain.js");`;
        return `data:text/javascript;charset=utf-8,${encodeURIComponent(src)}`;
      },
    };
    amd.config({ paths: { vs: `${MONACO_BASE}/vs` } });
    amd(["vs/editor/editor.main"], () => resolve(window.monaco), reject);
  });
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
    const chip = document.getElementById("model-chip");
    chip.hidden = !meta.model;
    chip.textContent = `${meta.model} · ${providerName({ providerId: meta.provider, providerName: meta.providerName || meta.provider })}`;
    updateSettingsMeta(meta);
  });
  for (const v of Object.values(VIEWS)) v.init?.(meta);
  initSidebar(meta);
  await refreshMeta();

  if (!location.hash.startsWith("#settings") && (await needsSetup())) location.hash = "#onboarding";
  route();
  window.addEventListener("hashchange", route);
  document.addEventListener("burt:lang", () => { route(); void refreshMeta(); });

  try { attachEditor(await loadMonaco()); }
  catch (e) { console.warn(t("editor.unavailable"), e); editorUnavailable(); }
}

main();
