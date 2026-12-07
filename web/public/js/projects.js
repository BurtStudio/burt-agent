import { getJson, h, icon, ICONS, PROJECT_SIDEBAR_KEY } from "./api.js";
import { applyI18n, lang, setLang, t, tr } from "./i18n.js";
import { projectPicker } from "./project-picker.js";
import { initProviders } from "./providers.js";
import { initSettings, showSettingsTab, updateSettingsMeta } from "./settings.js";
import { localNavigation, localRoute, paintLocalPage } from "./local-agents.js";
import { localSetupLabel } from "./local-agent-setup.js";
import "./theme.js";

const $ = id => document.getElementById(id);
const frames = new Map();
let projects = [], selected = "", source, connected = false, loading = true, loaded = false, codex = false, localAgents = false;
let emptyPicker;
let sharedTab;
let settingsMetaLoaded = false;
let lastProjectId = "";
let sidebarExpanded = true;
try { sidebarExpanded = localStorage.getItem(PROJECT_SIDEBAR_KEY) !== "collapsed"; } catch {}
try { lastProjectId = sessionStorage.getItem("burt-agents-project") || ""; } catch {}
const sidebarToggle = window.burtMacDesktop ? h("button", {
  id: "mac-sidebar-toggle", class: "icon-btn", type: "button",
  onclick: () => {
    sidebarExpanded = !sidebarExpanded;
    try { localStorage.setItem(PROJECT_SIDEBAR_KEY, sidebarExpanded ? "expanded" : "collapsed"); } catch {}
    paintSidebar();
    sendStatus();
  },
}, icon(ICONS.panel, 16)) : null;

function paintSidebar() {
  if (!sidebarToggle) return;
  const label = sidebarExpanded ? tr("收起侧栏", "Collapse sidebar") : tr("展开侧栏", "Expand sidebar");
  sidebarToggle.setAttribute("aria-expanded", String(sidebarExpanded));
  sidebarToggle.setAttribute("aria-label", label);
  sidebarToggle.title = label;
  $("empty-rail").classList.toggle("expanded", sidebarExpanded);
}
if (sidebarToggle) {
  const titleBar = $("mac-title-bar");
  titleBar.append(sidebarToggle);
  titleBar.hidden = false;
  paintSidebar();
}

const projectLink = (id, route = "") => `#project/${id}${route ? `/${route}` : ""}`;
const sharedSettingsRoute = /^#shared-settings(?:\/(general|models))?$/;
const activeLocalRoute = () => localAgents ? localRoute(location.hash) : null;
function selectedLink() {
  if (activeLocalRoute() || sharedSettingsRoute.test(location.hash)) return {};
  const [, id, route = ""] = location.hash.match(/^#project\/(current|[0-9a-f-]{36})(?:\/(.*))?$/) || [];
  if (id) return projects.some(project => project.id === id) ? { id, route } : { id: projects[0]?.id, route: "" };
  return { id: projects[0]?.id, route: sharedSettingsRoute.test(location.hash) ? "" : location.hash.slice(1) };
}

function select({ navigate = true, retry = false } = {}) {
  const { id, route } = selectedLink();
  const project = projects.find(item => item.id === id);
  if (!project) {
    selected = "";
    for (const page of frames.values()) page.hidden = true;
    document.title = "Burt";
    return;
  }
  const switching = Boolean(selected && selected !== id);
  selected = id;
  if (lastProjectId !== id) {
    lastProjectId = id;
    try { sessionStorage.setItem("burt-agents-project", id); } catch {}
  }
  let frame = frames.get(id);
  if (retry && project.state === "unavailable" && frame) {
    frame.remove();
    frames.delete(id);
    frame = undefined;
  }
  if (!frame) {
    frame = h("iframe", { title: project.name, src: `/projects/${id}/#${route || "workspace"}` });
    frames.set(id, frame);
    frame.addEventListener("load", () => sendStatus(frame.contentWindow));
    $("project-workbenches").append(frame);
  } else if (navigate && route) {
    const view = frame.contentWindow;
    if (view.location.hash === "#" + route) {
      // An explicit click can reopen a drawer while its route is already active.
      view.postMessage({ type: "burt:project-route", route }, location.origin);
    } else {
      const destination = new URL(frame.src);
      destination.hash = route;
      view.location.replace(destination.href);
    }
  }
  for (const [key, page] of frames) {
    const hidden = key !== id;
    if (page.hidden !== hidden) page.hidden = hidden;
  }
  if (switching) frame.focus();
  const title = `${project.name} · Burt`;
  if (document.title !== title) document.title = title;
}

function sendStatus(view = frames.get(selected)?.contentWindow) {
  view?.postMessage({ type: "burt:projects", projects, selected, connected, loading, codex,
    localAgents,
    sidebarExpanded: sidebarToggle ? sidebarExpanded : undefined }, location.origin);
}

function updateEmptyCopy() {
  $("project-start-title").textContent = localAgents ? tr("开始使用 Burt", "Get started with Burt") : tr("从一个项目开始", "Start with a project");
  $("project-start-description").textContent = localAgents
    ? tr("连接本机的 OpenClaw 或 Hermes，也可以打开文件夹开始一个项目。", "Connect OpenClaw or Hermes on this Mac, or open a folder to start a project.")
    : tr("打开本地文件夹，就可以开始聊天或处理项目文件。", "Open a local folder to start chatting or work with project files.");
  $("project-start-local").textContent = t("agents.open");
  $("project-start-local").hidden = !localAgents;
  $("shared-settings-local-agents").textContent = localSetupLabel();
  $("shared-settings-local-agents").hidden = !localAgents;
  $("project-start-open").classList.toggle("primary", !localAgents);
  $("project-start-open").textContent = tr("打开文件夹", "Open folder");
  $("project-start-new").textContent = window.burtMacDesktop ? tr("新建项目", "New project") : tr("按名称添加", "Add by name");
}

function showStatus(translate = false) {
  const status = $("projects-startup");
  const empty = $("projects-empty");
  const local = activeLocalRoute();
  const settingsRoute = sharedSettingsRoute.exec(location.hash);
  const showEmpty = loaded && (Boolean(local || settingsRoute) || (!selected && !projects.length));
  const settings = $("view-settings");
  const nextTab = showEmpty && settingsRoute ? settingsRoute[1] || "general" : undefined;
  settings.hidden = !nextTab;
  $("project-start").hidden = Boolean(nextTab || local);
  if (nextTab) $("empty-settings").setAttribute("aria-current", "page");
  else $("empty-settings").removeAttribute("aria-current");
  status.hidden = Boolean(selected) || showEmpty;
  status.textContent = loading ? tr("加载中…", "Loading…") : tr("正在重新连接项目状态", "Reconnecting to project status");
  empty.hidden = !showEmpty;
  const nav = $("local-navigation");
  nav.hidden = !localAgents;
  if (localAgents && (translate || nav.dataset.route !== (local ?? ""))) {
    nav.dataset.route = local ?? "";
    nav.replaceChildren(localNavigation(local));
  }
  const agentProject = projects.find(project => project.id === lastProjectId) || projects[0];
  paintLocalPage($("local-page"), local, translate, agentProject);
  if (showEmpty) {
    if (!emptyPicker) {
      emptyPicker = projectPicker(openProject);
      $("empty-projects-label").before(emptyPicker.node);
      $("project-start-icon").append(icon(ICONS.folder, 24));
      $("project-start-open").addEventListener("click", event => emptyPicker.open(event.currentTarget, "browse"));
      $("project-start-new").addEventListener("click", event => emptyPicker.open(event.currentTarget, window.burtMacDesktop ? "new" : "name"));
      updateEmptyCopy();
    }
    $("project-start-open").disabled = !connected;
    $("project-start-new").disabled = !connected;
    $("empty-projects-label").hidden = !localAgents || projects.length > 0;
    $("empty-projects-label").textContent = tr("暂无项目", "No projects yet");
    emptyPicker.node.dispatchEvent(new CustomEvent("burt:projects", { detail: { projects, selected, connected, loading } }));
  }
  if (nextTab && nextTab !== sharedTab) {
    showSettingsTab(nextTab);
    if (nextTab === "general" && !settingsMetaLoaded) {
      getJson("/api/meta").then(({ runtime, version }) => {
        settingsMetaLoaded = true;
        updateSettingsMeta({ runtime, version });
      }).catch(() => {});
    }
  }
  sharedTab = nextTab;
  sendStatus();
}

function receive(data) {
  projects = data.projects;
  const activeProjects = new Set(projects.map(project => project.id));
  for (const [id, frame] of frames) {
    if (activeProjects.has(id)) continue;
    frame.remove();
    frames.delete(id);
  }
  codex = data.codex === true;
  const setupAvailable = data.localAgents === true;
  if (localAgents !== setupAvailable) {
    localAgents = setupAvailable;
    updateEmptyCopy();
  }
  connected = true;
  loaded = true;
  loading = false;
  select({ navigate: false });
  showStatus();
}

function connect() {
  if (source || document.hidden) return;
  source = new EventSource("/api/projects/stream");
  source.onmessage = event => receive(JSON.parse(event.data));
  source.onerror = () => { connected = false; loading = false; showStatus(); };
}

document.addEventListener("visibilitychange", () => {
  if (document.hidden) { source?.close(); source = null; }
  else connect();
});
window.addEventListener("hashchange", () => { select({ retry: true }); showStatus(); });
document.addEventListener("burt:lang", () => { paintSidebar(); updateEmptyCopy(); showStatus(true); });
window.addEventListener("storage", event => {
  if (event.key === "burt-lang" && event.newValue && event.newValue !== lang()) setLang(event.newValue);
});
async function openProject(id, route) {
  if (typeof id !== "string" || !/^(current|[0-9a-f-]{36})$/.test(id) || typeof route !== "string" || route.length > 256) return;
  if (!projects.some(project => project.id === id)) {
    try { receive(await getJson("/api/projects")); } catch { return; }
  }
  if (!projects.some(project => project.id === id)) return;
  const next = projectLink(id, route);
  if (next === location.hash) { select({ retry: true }); showStatus(); }
  else location.hash = next;
}
window.addEventListener("message", event => {
  if (event.origin !== location.origin || event.source !== frames.get(selected)?.contentWindow) return;
  if (event.data?.type === "burt:projects-ready") { sendStatus(event.source); return; }
  if (event.data?.type === "burt:project-open") void openProject(event.data.id, event.data.route);
});

applyI18n();
initSettings({ runtime: window.burtMacDesktop ? "desktop" : "web" }, { projectless: true });
initProviders(undefined, { sharedOnly: true });
showStatus();
connect();
