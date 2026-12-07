// Settings keeps the same routes in the workspace and in external links.
import { h, icon, ICONS, getJson, sendJson } from "./api.js";
import { fill } from "./ui.js";
import { LANGUAGES, lang, setLang, t, tr, formatText } from "./i18n.js";
import { setThemePref, themePref, onThemeChange } from "./theme.js";
import { showProviders, providerName } from "./providers.js";

const $ = id => document.getElementById(id);
const sections = { general: ICONS.panel, models: ICONS.flask, budget: ICONS.file, policies: ICONS.shield };
const showers = { models: showProviders };
let activeSection = "general";
let currentMeta;
let projectless = false;
const availableSections = () => projectless ? ["general", "models"] : Object.keys(sections);

export function registerSettingsTab(name, show) {
  showers[name] = show;
}

function renderSectionOptions() {
  $("settings-section").replaceChildren(...availableSections().map(id => h("option", { value: id }, t(`settings.${id}`))));
}

function renderSection() {
  $("settings-section-title").textContent = t(`settings.${activeSection}`);
  const hint = projectless ? (activeSection === "models" ? "settings.sharedModelsHint" : "settings.sharedGeneralHint")
    : `settings.${activeSection}Hint`;
  $("settings-section-hint").textContent = t(hint);
  $("settings-section").value = activeSection;
  for (const link of document.querySelectorAll(".settings-link")) {
    if (link.dataset.tab === activeSection) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
}

export function showSettingsTab(tab) {
  const next = availableSections().includes(tab) ? tab : "general";
  const changed = next !== activeSection;
  activeSection = next;
  renderSection();
  for (const p of document.querySelectorAll("#view-settings [data-panel]")) p.hidden = p.dataset.panel !== next;
  if (changed) $("view-settings").scrollTop = 0;
  showers[next]?.();
}

// Display preferences live in this browser. Agent replies follow the project's saved preference.
const DISPLAY_KEY = "burt-display";
function display() {
  try { return { font: "normal", density: "comfortable", ...JSON.parse(localStorage.getItem(DISPLAY_KEY) ?? "{}") }; }
  catch { return { font: "normal", density: "comfortable" }; }
}
export function applyDisplay() {
  const d = display();
  document.documentElement.dataset.font = d.font;
  document.documentElement.dataset.density = d.density;
}

function setDisplay(key, value) {
  try { localStorage.setItem(DISPLAY_KEY, JSON.stringify({ ...display(), [key]: value })); } catch {}
  applyDisplay();
}

function preference(id, label, hint, options, value, onPick) {
  const select = h("select", {
    id, class: "input settings-select", "aria-describedby": hint ? id + "-hint" : undefined,
    onchange: event => onPick(event.currentTarget.value),
  }, options.map(([key, text]) => h("option", { value: key, selected: key === value }, text)));
  return h("div", { class: "settings-row" },
    h("div", { class: "settings-row-copy" }, h("label", { for: id }, label),
      hint ? h("p", { class: "muted", id: id + "-hint" }, hint) : null), select);
}

let replyPref = { mode: "follow", lang: "" };
let replySaving = false;
let replyError = "";

async function saveReply(mode, fixedLang = replyPref.lang || lang()) {
  if (replySaving) return;
  replySaving = true;
  replyError = "";
  for (const select of $("settings-language-rows").querySelectorAll("select:not(#settings-language)")) select.disabled = true;
  try { replyPref = await sendJson("/api/reply-language", { mode, lang: mode === "follow" ? "" : mode === "ui" ? lang() : fixedLang }, "PUT"); }
  catch (error) { replyError = error.message; }
  finally { replySaving = false; renderLanguageRows(); }
}

function renderLanguageRows() {
  const host = $("settings-language-rows");
  const focused = host.contains(document.activeElement) ? document.activeElement.id : "";
  const languages = LANGUAGES.map(({ id, name }) => [id, name]);
  fill(host,
    preference("settings-language", t("settings.interfaceLanguage"), t("settings.languageHint"), languages, lang(), setLang),
    projectless ? null : preference("settings-reply-language", t("settings.replyLanguage"), t("settings.replyLanguageHint"),
      [["follow", tr("跟随我的提问", "Follow my message")], ["ui", tr("跟随界面语言", "Interface language")], ["fixed", tr("固定语言", "Fixed")]], replyPref.mode, mode => saveReply(mode)),
    replyPref.mode === "fixed" ? preference("settings-fixed-language", tr("固定语言", "Fixed language"), "", languages, replyPref.lang, value => saveReply("fixed", value)) : null,
    replyError ? h("p", { class: "settings-row-error msg-error", role: "alert" }, replyError) : null);
  if (replySaving) for (const select of host.querySelectorAll("select:not(#settings-language)")) select.disabled = true;
  if (focused) $(focused)?.focus({ preventScroll: true });
}

function renderAppearanceRows() {
  const host = $("settings-appearance-rows");
  const focused = host.contains(document.activeElement) ? document.activeElement.id : "";
  const { font, density } = display();
  fill(host,
    preference("settings-theme", t("settings.theme"), "", ["light", "dark", "system"].map(id => [id, t(`theme.${id}`)]), themePref(), setThemePref),
    preference("settings-font", tr("字号", "Text size"), "", [["small", tr("小 13px", "Small 13px")], ["normal", tr("标准 14px", "Standard 14px")], ["large", tr("大 16px", "Large 16px")]], font, value => setDisplay("font", value)),
    preference("settings-density", tr("密度", "Density"), "", [["comfortable", tr("舒适", "Comfortable")], ["compact", tr("紧凑", "Compact")]], density, value => setDisplay("density", value)));
  if (focused) $(focused)?.focus({ preventScroll: true });
}

function renderRunMode(meta) {
  const row = (title, cmd, state, on) => h("div", { class: "settings-runtime-row" },
    h("div", { class: "col" }, h("b", {}, title), h("code", { class: "mono small muted" }, cmd)),
    h("span", { class: `spill ${on ? "ok" : "muted"}` }, state));
  fill($("set-run"),
    h("summary", {}, tr("运行方式与更新", "How Burt runs")),
    row(tr("本地网页", "Local web"), "burt web", meta.runtime === "desktop" ? tr("可用", "Available") : tr("当前", "Current"), meta.runtime !== "desktop"),
    row(tr("桌面版（macOS）", "Desktop (macOS)"), tr("自带运行环境", "Includes its own runtime"), meta.runtime === "desktop" ? tr("当前", "Current") : tr("可用", "Available"), meta.runtime === "desktop"),
    row(tr("桌面版（Windows）", "Desktop (Windows)"), tr("安装包即将提供", "Installer coming soon"), tr("计划中", "Planned"), false),
    row(tr("服务器（Docker）", "Server (Docker)"), "docker run -p 3025:3025 burt", tr("可用", "Available"), false),
    h("p", { class: "muted small" }, formatText(tr("当前版本 v{0}。桌面版暂不自动更新；更新前请保留旧安装包和数据备份。", "Version v{0}. The desktop app does not update automatically; keep the previous installer and a data backup before updating."), [meta.version ?? "—"])));
}

export function updateSettingsMeta(meta) {
  currentMeta = meta;
  renderRunMode(meta);
  $("set-version").textContent = meta.version ? `v${meta.version}` : "—";
  if (projectless) return;
  $("set-model-name").textContent = meta.model ? `${meta.model} · ${providerName({ providerId: meta.provider, providerName: meta.providerName || meta.provider })}` : "—";
  $("set-workspace").textContent = meta.workspace ?? "—";
  $("settings-context").textContent = meta.workspace ?? "";
}

export function initSettings(meta, options = {}) {
  projectless = options.projectless === true;
  for (const link of document.querySelectorAll(".settings-link")) link.prepend(icon(sections[link.dataset.tab], 17));
  $("settings-section").addEventListener("change", event => {
    location.hash = `${projectless ? "shared-settings" : "settings"}/${event.currentTarget.value}`;
  });
  updateSettingsMeta(meta);
  renderSectionOptions();
  renderSection();
  renderLanguageRows();
  renderAppearanceRows();
  onThemeChange(renderAppearanceRows);
  window.addEventListener("storage", event => {
    if (event.key !== DISPLAY_KEY) return;
    applyDisplay();
    renderAppearanceRows();
  });
  document.addEventListener("burt:lang", () => {
    renderRunMode(currentMeta);
    renderSectionOptions();
    renderSection();
    renderAppearanceRows();
    if (!projectless && replyPref.mode === "ui") void saveReply("ui");
    renderLanguageRows();
  });
  applyDisplay();
  if (!projectless) getJson("/api/reply-language").then(r => { if (!replySaving) { replyPref = r; renderLanguageRows(); } }).catch(() => {});
}
