import { agentText } from "./agent-labels.js";
// Skills (SKILL.md folders) and plugins (burt-plugin.json manifests).
import { getJson, sendJson, h } from "./api.js";
import { tr, formatText, lang } from "./i18n.js";
import { registerView } from "./views.js";
import { emptyState, fill, agentAvatar } from "./ui.js";
import { openFile } from "./workspace.js";

const root = () => document.getElementById("view-skills");
let skills = [];
let plugins = [];
let pluginDir = "";
let pluginState = {};
let agents = [];
let selected = null;
let tab = "skills";
let error = "";
let catalog = [];
let review = null;
const panelReviews = new Map();

async function load() {
  const [s, p, a] = await Promise.all([getJson("/api/skills"), getJson("/api/plugins"), getJson("/api/agents")]);
  skills = s.skills; plugins = p.plugins; pluginDir = p.dir; pluginState = p.status ?? {}; agents = a.agents;
  panelReviews.clear();
  await Promise.all(plugins.map(async p => { try { panelReviews.set(p.id, await getJson(`/api/plugins/${encodeURIComponent(p.id)}/review`)); } catch {} }));
  if (!selected || ![...skills, ...plugins].some((x) => x.id === selected)) selected = (tab === "skills" ? skills : plugins)[0]?.id ?? null;
  render();
}

async function toggle(kind, item) {
  if (kind === 'plugins' && !item.enabled) {
    try {
      review = await getJson(`/api/plugins/${encodeURIComponent(item.id)}/review`);
      if (review.panels.length) { showPanelReview(item); return; }
    } catch (e) {
      // Old tool-only plugins do not need panel approval. Invalid panel packages fail at PUT.
      review = null;
    }
  }
  try { await sendJson(`/api/${kind}/${encodeURIComponent(item.id)}`, { enabled: !item.enabled }, "PUT"); error = ""; }
  catch (e) { error = e.message; }
  await load();
}

function apiLabel(api) { return api === 'workspace.selection' ? tr('当前文件路径（不含文件内容）', 'Current file path (no file contents)') : tr('当前运行的状态、Token、花费和事件类型（不含正文）', 'Current run status, tokens, cost and event types (no text)'); }
function showPanelReview(item) {
  const snapshot = review;
  const dialog = h('dialog', { class: 'panel-review' },
    h('h2', {}, tr('启用前确认面板权限', 'Review panel access before enabling')),
    h('p', {}, item.name), h('code', { class: 'small' }, `SHA-256 ${snapshot.digest}`),
    ...snapshot.panels.map(p => h('section', { class: 'col gap' }, h('h3', {}, p.title), ...p.apis.map(api => h('p', {}, h('code', {}, api), ' · ', apiLabel(api))))),
    h('p', { class: 'small muted' }, tr('面板在隔离的 iframe 中运行，没有密钥或登录接口。允许脚本；不允许同源、弹窗、表单或子框架。仅支持自包含 HTML。', 'Panels run in an isolated iframe with no key or login API. Scripts are allowed; same-origin access, popups, forms and child frames are blocked. Only self-contained HTML is supported.')),
    h('p', { class: 'small muted' }, tr('面板脚本可以通过跳转，把已批准的数据（打开的文件路径、运行统计）发到任意网站，只启用可信来源。', 'Panel scripts can navigate to any website and send it approved data, including open file paths and run statistics. Enable only trusted sources.')),
    h('p', {}, formatText(tr('此插件还声明：命令工具 {0}、MCP {1}、钩子 {2}。这些仍按原权限规则执行。', 'Also declared: {0} command tools, {1} MCP servers, {2} hooks. Existing permission rules still apply.'), [snapshot.executables.tools,snapshot.executables.mcpServers,snapshot.executables.hooks])),
    h('div', { class: 'row' },
      h('button', { class: 'btn', onclick: () => dialog.close() }, tr('取消', 'Cancel')),
      h('button', { class: 'btn primary', 'data-panel-approve': item.id, onclick: async e => {
        e.currentTarget.disabled = true;
        try { await sendJson(`/api/plugins/${encodeURIComponent(item.id)}`, { enabled:true, digest:snapshot.digest }, 'PUT'); error = ''; dialog.close(); }
        catch (e) { error = e.message; dialog.close(); }
        await load();
      } }, tr('确认权限并启用', 'Approve access and enable'))));
  dialog.addEventListener('close', () => dialog.remove(), { once:true }); document.body.append(dialog); dialog.showModal();
}
async function browse() {
  tab = 'browse'; render();
  try { catalog = (await getJson('/api/plugins/catalog')).entries; error = ''; } catch(e) { error = e.message; }
  const focus = root().contains(document.activeElement) && document.activeElement?.getAttribute('role') === 'tab';
  render(); if (focus) root().querySelector('[role="tab"][aria-selected="true"]')?.focus();
}
async function install(entry, button) {
  button.disabled = true;
  try { const r = await sendJson('/api/plugins/catalog/install', { id:entry.id,sha256:entry.sha256 }); tab = r.kind === 'skill' ? 'skills' : 'plugins'; selected = r.id; error = ''; await load(); }
  catch(e) { error = e.message; render(); }
}
function browseCards() {
  return h('div', { class:'catalog-grid' }, ...catalog.map(entry => h('article', { class:'card catalog-card', 'data-catalog-id':entry.id },
    h('h2', {}, entry.title[lang()]), h('p', {}, entry.description[lang()]),
    h('span', { class:'pill' }, entry.kind === 'skill' ? tr('技能', 'Skills') : tr('插件', 'Plugins')),
    h('b', {}, tr('来源', 'Source')), h('code', { class:'small' }, entry.source.type === 'local' ? entry.source.path : `${entry.source.url} @ ${entry.source.revision}`),
    h('code', { class:'small' }, `SHA-256 ${entry.sha256}`),
    h('span', { class:'muted small' }, tr('安装后默认关闭，启用时再确认权限。', 'Installed disabled; review permissions when enabling.')),
    h('button', { class:'btn', onclick:e => install(entry,e.currentTarget) }, entry.source.type === 'git' ? tr('确认来源并克隆安装', 'Confirm source and clone to install') : tr('从本地安装', 'Install from local source')))));
}

async function importFolder() {
  const kind = tab === "skills" ? "skills" : "plugins";
  const path = window.prompt(kind === "skills" ? tr("技能文件夹的完整路径（里面要有 SKILL.md）", "Full path of a skill folder (must contain SKILL.md)") : tr("插件文件夹的完整路径（里面要有 burt-plugin.json）", "Full path of a plugin folder (must contain burt-plugin.json)"));
  if (!path || !path.trim()) return;
  try { const r = await sendJson(`/api/${kind}/import`, { path: path.trim() }); error = ""; selected = r.id ?? selected; }
  catch (e) { error = e.message; }
  await load();
}

function sw(on, onclick, label) {
  return h("button", { type: "button", class: "switch", role: "switch", "aria-checked": String(on), "aria-label": label, onclick: (e) => { e.stopPropagation(); onclick(); } }, h("i"));
}

function detail() {
  const items = tab === "skills" ? skills : plugins;
  const it = items.find((x) => x.id === selected);
  if (!it) return emptyState(tr("选择左侧的一项", "Pick an item"), "");
  const users = agents.filter((a) => a.enabled && a.adapter === "builtin" && a.tools.includes("use_skill"));
  const i = it.path?.indexOf("/.burt/skills/") ?? -1;
  const rel = it.source === "project" && i >= 0 ? it.path.slice(i + 1) : null;
  if (tab === "skills") return h("div", { class: "col gap" },
    h("div", { class: "row" }, h("h2", {}, it.name), h("span", { class: "pill" }, it.source === "project" ? tr("项目", "Project") : tr("个人", "Personal")), h("div", { class: "spacer" }), sw(it.enabled, () => toggle("skills", it), it.name)),
    h("h3", {}, tr("何时使用", "When to use")), h("span", {}, it.description),
    h("h3", {}, tr("哪些智能体可以用", "Agents that can use it")),
    h("div", { class: "row wrap" }, ...(users.length ? users.map((a) => h("span", { class: "chip" }, agentAvatar(a, 18), agentText(a, "name"))) : [h("span", { class: "muted small" }, tr("没有智能体开启了「技能」工具", "No agent has the Skills tool enabled"))])),
    h("div", { class: "row" }, h("span", { class: "mono small muted ellipsis" }, rel ?? it.path), h("div", { class: "spacer" }),
      rel ? h("button", { type: "button", class: "btn small", onclick: () => { location.hash = "#workspace"; setTimeout(() => openFile(rel), 50); } }, tr("在编辑器中打开", "Open in editor")) : null),
    h("pre", { class: "code-pre" }, it.preview),
    h("span", { class: "muted small" }, tr("启用后，技能的名称和简介进入系统提示；智能体需要时调用 use_skill 读取全文，不占常驻上下文。", "When enabled, the name and summary go into the system prompt; agents read the full text with use_skill only when needed.")));
  const st = { tools: [], hooks: [], ...(pluginState[it.id] ?? {}) };
  const pUsers = agents.filter((a) => a.enabled && a.adapter === "builtin" && a.tools.includes("plugins"));
  const hooksOnly = !st.tools.length && st.hooks.length > 0;
  const pr = panelReviews.get(it.id);
  return h("div", { class: "col gap", 'data-plugin-detail':it.id },
    h("div", { class: "row" }, h("h2", {}, it.name), h("span", { class: "pill mono" }, it.version || "—"), h("div", { class: "spacer" }), sw(it.enabled, () => toggle("plugins", it), it.name)),
    h("span", { class: "mono small muted" }, it.path),
    pr?.panels.length ? h('section', { class:'col gap' }, h('h3', {}, tr('界面面板', 'UI panels')),
      ...pr.panels.map(p => h('div', { class:'panel-entry' }, h('b', {}, p.title), ...p.apis.map(api => h('span', { class:'pill mono' }, api)),
        pr.approved ? h('a', { class:'btn small', href:p.location === 'workspace' ? '#workspace' : `#panels/${it.id}:${p.id}` }, p.location === 'workspace' ? tr('打开工作台', 'Open workspace') : tr('打开面板', 'Open panel')) : h('span', { class:'muted small' }, tr('需确认权限', 'Permission review required')))),
      it.enabled && !pr.approved ? h('button', { class:'btn', onclick:() => { review=pr; showPanelReview(it); } }, tr('重新确认权限', 'Review access again')) : null) : null,
    hooksOnly ? null : h("h3", {}, it.enabled ? tr("正在提供的工具", "Tools it provides now") : tr("声明的工具（启用后生效）", "Declared tools (active once enabled)")),
    hooksOnly ? null : h("div", { class: "row wrap" }, ...(st.tools.length ? st.tools.map((t) => h("span", { class: "pill mono" }, t)) : [h("span", { class: "muted small" }, "—")])),
    st.error ? h("div", { class: "status err" }, st.error) : null,
    st.hooks.length ? h("h3", {}, tr("钩子", "Hooks")) : null,
    st.hooks.length ? h("div", { class: "col gap" }, ...st.hooks.map((x) => { const [ev, tools] = x.split(" · "); return h("div", { class: "row small" }, h("span", { class: `spill ${ev === "preToolUse" ? "warn" : "muted"}` }, ev === "preToolUse" ? tr("运行前", "Before") : tr("运行后", "After")), h("span", { class: "mono" }, tools)); }),
      h("span", { class: "muted small" }, tr("钩子对所有内置智能体和工作台对话生效，在权限规则放行之后运行。「运行前」钩子可以拦下调用，它自己出错或超时（10 秒）也会拦下；「运行后」钩子只能补充说明。", "Hooks apply to every built-in agent and the workspace chat, after the permission rules allow a call. A Before hook can block the call, and also blocks it if the hook itself fails or times out (10 s); an After hook can only add notes."))) : null,
    hooksOnly ? null : h("h3", {}, tr("哪些智能体可以用", "Agents that can use it")),
    hooksOnly ? null : h("div", { class: "row wrap" }, ...(pUsers.length ? pUsers.map((a) => h("span", { class: "chip" }, agentAvatar(a, 18), agentText(a, "name"))) : [h("span", { class: "muted small" }, tr("没有智能体开启「插件工具」", "No agent has Plugin tools enabled"))])),
    it.provides.length ? h("div", { class: "row wrap" }, h("span", { class: "muted small" }, tr("清单里写的类型：", "Manifest says:")), ...it.provides.map((p) => h("span", { class: "pill" }, p))) : null,
    h("h3", {}, tr("申请的权限", "Requested permissions")), h("pre", { class: "code-pre" }, JSON.stringify(it.permissions, null, 2)),
    h("div", { class: "status" }, tr("命令与 MCP 工具遵守原有权限规则；界面面板只能调用启用时确认的只读接口，插件文件变化后需要重新确认。", "Command and MCP tools keep their permission rules. UI panels can only use approved read-only APIs; file changes require a new review.")));
}

function pageHeading(loading = false) {
  return h("header", { class: "page-head wrap" }, h("div", { class: "col" }, h("h1", {}, tr("技能与插件", "Skills & plugins")), h("span", { class: "muted" }, tr("技能教智能体怎么做事（SKILL.md）；插件给它们新的工具（命令行工具、MCP 服务器）或在工具调用前后运行的钩子（burt-plugin.json）。", "Skills teach agents how to do things (SKILL.md); plugins give them new tools (command-line tools, MCP servers) or hooks that run around tool calls (burt-plugin.json)."))),
      h("div", { class: "spacer" }), h("button", { type: "button", class: "btn", disabled: loading, onclick: importFolder }, tr("从文件夹导入", "Import from folder")), h('button', { class:'btn primary', disabled: loading, onclick:browse }, tr('浏览目录', 'Browse catalog')));
}

function render() {
  const items = tab === "skills" ? skills : plugins;
  fill(root(),
    pageHeading(),
    error ? h("div", { class: "status err" }, error) : null,
    h("div", { class: "subtabs compact", role: "tablist" },
      h("button", { type: "button", role: "tab", class: "subtab", "aria-current": String(tab === "skills"), onclick: () => { tab = "skills"; selected = skills[0]?.id ?? null; render(); } }, `${tr("技能", "Skills")} ${skills.length}`),
      h("button", { type: "button", role: "tab", class: "subtab", "aria-current": String(tab === "plugins"), onclick: () => { tab = "plugins"; selected = plugins[0]?.id ?? null; render(); } }, `${tr("插件", "Plugins")} ${plugins.length}`),
      h('button', { role:'tab', class:'subtab', 'aria-current':String(tab==='browse'), onclick:browse }, tr('浏览', 'Browse'))),
    tab === 'browse' ? browseCards() : h("div", { class: "two-col" },
      h("section", { class: "list-col col" }, ...(items.length ? items.map((it) => h("div", { class: "list-item", role: "button", tabindex: "0", "aria-pressed": String(it.id === selected), onclick: () => { selected = it.id; render(); }, onkeydown: (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); selected = it.id; render(); } } },
        h("div", { class: "col" }, h("b", {}, it.name), h("span", { class: "muted small ellipsis" }, tab === "skills" ? it.description : it.provides.join(" · ") || it.version)),
        h("div", { class: "spacer" }), sw(it.enabled, () => toggle(tab, it), it.name)))
        : [emptyState(tab === "skills" ? tr("还没有技能", "No skills yet") : tr("还没有插件", "No plugins yet"),
          tab === "skills" ? tr("在项目里新建 .burt/skills/<名字>/SKILL.md，开头写 name 和 description。", "Create .burt/skills/<name>/SKILL.md with name and description front matter.") : formatText(tr("把插件文件夹放进 {0}", "Put plugin folders in {0}"), [pluginDir]))])),
      h("section", { class: "main-col card" }, detail())));
  const list = root().querySelector('[role="tablist"]');
  for (const button of list.querySelectorAll('[role="tab"]')) {
    const selected = button.getAttribute('aria-current') === 'true';
    button.setAttribute('aria-selected',String(selected)); button.tabIndex = selected ? 0 : -1;
  }
  list.addEventListener('keydown', e => {
    if (!['ArrowLeft','ArrowRight','Home','End'].includes(e.key)) return;
    const buttons = [...list.querySelectorAll('[role="tab"]')], index = buttons.indexOf(document.activeElement);
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? buttons.length-1 : (index + (e.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length;
    e.preventDefault(); buttons[next]?.click(); queueMicrotask(() => root().querySelector('[role="tab"][aria-selected="true"]')?.focus());
  });
}

registerView("skills", { show() {
  if (!root().firstElementChild) fill(root(), pageHeading(true), h("p", { class: "muted", role: "status" }, tr("加载中…", "Loading…")));
  load().catch((e) => { error = e.message; render(); });
} });
document.addEventListener("burt:lang", () => { if (!root().hidden) render(); });
