// Settings: tabs (general / models & keys / sandbox & permissions), language, appearance, about.
import { h, getJson, sendJson } from "./api.js";
import { fill } from "./ui.js";
import { LANGUAGES, lang, setLang, t, tr, formatText } from "./i18n.js";
import { setThemePref, themePref, onThemeChange } from "./theme.js";
import { showProviders, providerName } from "./providers.js";

const $ = (id) => document.getElementById(id);
const showers = { models: showProviders };

export function registerSettingsTab(name, show) {
  showers[name] = show;
}

function renderLanguages() {
  const current = lang();
  $("lang-choices").replaceChildren(
    ...LANGUAGES.map((l) => h("button", {
      type: "button", role: "radio", class: "choice", lang: l.id,
      "aria-checked": l.id === current ? "true" : "false",
      tabindex: l.id === current ? "0" : "-1",
      onclick: () => { setLang(l.id); renderLanguages(); renderThemes(); },
    }, h("span", {}, l.name), h("span", { class: "muted small" }, l.progress))),
  );
}

function renderThemes() {
  const pref = themePref();
  $("theme-choices").replaceChildren(
    ...["light", "dark", "system"].map((id) => h("button", {
      type: "button", role: "radio", class: "theme-opt",
      "aria-checked": id === pref ? "true" : "false",
      tabindex: id === pref ? "0" : "-1",
      onclick: () => { setThemePref(id); renderThemes(); },
    }, h("span", { class: `thumb ${id}`, "aria-hidden": "true" }, h("i"), h("i")), h("span", {}, t(`theme.${id}`)))),
  );
}

export function showSettingsTab(tab) {
  const name = ["general", "models", "budget", "policies"].includes(tab) ? tab : "general";
  for (const a of document.querySelectorAll("#view-settings .subtab")) a.setAttribute("aria-current", a.dataset.tab === name ? "page" : "false");
  for (const p of document.querySelectorAll("#view-settings [data-panel]")) p.hidden = p.dataset.panel !== name;
  showers[name]?.();
}

// Display preferences live in this browser; the reply language is stored on the server (agents use it).
const DISPLAY_KEY = "burt-display";
function display() { try { return { font: "normal", density: "comfortable", ...JSON.parse(localStorage.getItem(DISPLAY_KEY) ?? "{}") }; } catch { return { font: "normal", density: "comfortable" }; } }
export function applyDisplay() {
  const d = display();
  document.documentElement.dataset.font = d.font;
  document.documentElement.dataset.density = d.density;
}
let replyPref = { mode: "follow", lang: "" };

async function saveReply(mode) {
  const body = { mode, lang: mode === "follow" ? "" : mode === "ui" ? lang() : (replyPref.lang || lang()) };
  try { replyPref = await sendJson("/api/reply-language", body, "PUT"); } catch (e) { window.alert(e.message); }
  renderPrefs();
}

function renderPrefs() {
  const box = $("set-prefs");
  if (!box) return;
  const focusedGroup = box.contains(document.activeElement) ? document.activeElement.closest('[role="radiogroup"]')?.getAttribute("aria-label") : null;
  const d = display();
  const seg = (items, value, onPick, label) => h("div", { class: "seg wide", role: "radiogroup", "aria-label": label }, ...items.map(([v, text]) => h("button", { type: "button", role: "radio", class: "seg-btn", "aria-checked": String(v === value), tabindex: v === value ? "0" : "-1", onclick: () => onPick(v) }, text)));
  const setDisplay = (k, v) => { try { localStorage.setItem(DISPLAY_KEY, JSON.stringify({ ...display(), [k]: v })); } catch {} applyDisplay(); renderPrefs(); };
  const fixedSel = h("select", { class: "input", "aria-label": tr("固定语言", "Fixed language") }, ...[["zh-CN", "简体中文"], ["en", "English"], ["ja", "日本語"]].map(([v, l]) => h("option", { value: v, selected: v === replyPref.lang }, l)));
  fixedSel.addEventListener("change", () => { replyPref.lang = fixedSel.value; saveReply("fixed"); });
  fill(box,
    h("h2", {}, tr("智能体回复用什么语言", "Language agents reply in")),
    seg([["follow", tr("跟随我的提问", "Follow my message")], ["ui", tr("跟随界面语言", "Interface language")], ["fixed", tr("固定语言", "Fixed")]], replyPref.mode, saveReply, tr("智能体回复用什么语言", "Language agents reply in")),
    replyPref.mode === "fixed" ? fixedSel : null,
    h("h2", {}, tr("字号", "Text size")),
    seg([["normal", tr("标准 14px", "Standard 14px")], ["large", tr("大 16px", "Large 16px")], ["small", tr("小 13px", "Small 13px")]], d.font, (v) => setDisplay("font", v), tr("字号", "Text size")),
    h("h2", {}, tr("密度", "Density")),
    seg([["comfortable", tr("舒适", "Comfortable")], ["compact", tr("紧凑", "Compact")]], d.density, (v) => setDisplay("density", v), tr("密度", "Density")));
  if (focusedGroup) for (const group of box.querySelectorAll('[role="radiogroup"]')) if (group.getAttribute("aria-label") === focusedGroup) group.querySelector('[aria-checked="true"]')?.focus();
}

function renderRunMode(meta) {
  const box = $("set-run");
  if (!box) return;
  const row = (title, cmd, state, on) => h("div", { class: `run-mode ${on ? "on" : ""}` }, h("div", { class: "col" }, h("b", {}, title), h("code", { class: "mono small" }, cmd)), h("span", { class: `spill ${on ? "ok" : "muted"}` }, state));
  fill(box,
    h("h2", {}, tr("运行方式与更新", "How Burt runs")),
    row(tr("本地网页", "Local web"), "burt web", meta.runtime === "desktop" ? tr("可用", "Available") : tr("当前", "Current"), meta.runtime !== "desktop"),
    row(tr("桌面版（macOS）", "Desktop (macOS)"), tr("自带运行环境", "Includes its own runtime"), meta.runtime === "desktop" ? tr("当前", "Current") : tr("可用", "Available"), meta.runtime === "desktop"),
    row(tr("桌面版（Windows）", "Desktop (Windows)"), tr("安装包即将提供", "Installer coming soon"), tr("计划中", "Planned"), false),
    row(tr("服务器（Docker）", "Server (Docker)"), "docker run -p 3025:3025 burt", tr("可用", "Available"), false),
    h("p", { class: "muted small" }, formatText(tr("当前版本 v{0}。桌面版暂不自动更新；更新前请保留旧安装包和数据备份。", "Version v{0}. The desktop app does not update automatically; keep the previous installer and a data backup before updating."), [meta.version ?? "—"])));
}

export function updateSettingsMeta(meta) {
  renderRunMode(meta);
  const version = meta.version ? `v${meta.version}` : "—";
  $("settings-version").textContent = `Burt ${version}`;
  $("set-version").textContent = version;
  $("set-model-name").textContent = meta.model ? `${meta.model} · ${providerName({ providerId: meta.provider, providerName: meta.providerName || meta.provider })}` : "—";
  $("set-workspace").textContent = meta.workspace ?? "—";
}

export function initSettings(meta) {
  updateSettingsMeta(meta);
  renderLanguages();
  renderThemes();
  onThemeChange(renderThemes);
  document.addEventListener("burt:lang", () => { renderRunMode(meta); if (replyPref.mode === "ui") saveReply("ui"); else renderPrefs(); });
  applyDisplay();
  renderPrefs();
  getJson("/api/reply-language").then((r) => { replyPref = r; renderPrefs(); }).catch(() => {});
}
