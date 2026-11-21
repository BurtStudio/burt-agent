// Workspace: file tree, tabs + Monaco editor, search, Git and terminal.
import { getJson, sendJson, h, icon, ICONS } from "./api.js";
import { t, tr } from "./i18n.js";
import { onThemeChange, resolvedTheme } from "./theme.js";
import { initWorkspaceReviews } from "./workspace-reviews.js";

const $ = (id) => document.getElementById(id);

const LANGS = {
  ts: "typescript", tsx: "typescript", mts: "typescript", cts: "typescript",
  js: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript",
  json: "json", lock: "json", md: "markdown", mdx: "markdown", css: "css", scss: "scss", less: "less",
  html: "html", htm: "html", vue: "html", xml: "xml", yaml: "yaml", yml: "yaml", rs: "rust", go: "go",
  py: "python", rb: "ruby", sh: "shell", bash: "shell", zsh: "shell", toml: "ini", ini: "ini", sql: "sql",
};
const langOf = (path) => LANGS[path.split(".").pop()?.toLowerCase() ?? ""] ?? "plaintext";

let monaco = null;
let editor = null;
let diffEditor = null;
let diffMode = "inline";
try { diffMode = localStorage.getItem("burt-diff-mode") === "split" ? "split" : "inline"; } catch {}
const tabs = []; // { path, model, dirty, diff }
let activePath = null;
export function workspaceSelection() { return { path: activePath?.replace(/^diff:/, '') ?? null }; }
let reviewsUI = null;

// ---------------------------------------------------------------- editor
function defineThemes() {
  monaco.editor.defineTheme("burt-light", {
    base: "vs", inherit: true, rules: [],
    colors: { "editor.background": "#FFFFFF", "editor.lineHighlightBackground": "#F7F7F6", "editorLineNumber.foreground": "#A8A29E", "editorGutter.background": "#FFFFFF",
      "diffEditor.insertedLineBackground": "#2f6b4517", "diffEditor.removedLineBackground": "#b4372a14", "diffEditor.insertedTextBackground": "#00000000", "diffEditor.removedTextBackground": "#00000000",
      "diffEditorGutter.insertedLineBackground": "#2f6b4517", "diffEditorGutter.removedLineBackground": "#b4372a14", "diffEditor.diagonalFill": "#00000000" },
  });
  monaco.editor.defineTheme("burt-dark", {
    base: "vs-dark", inherit: true, rules: [],
    colors: { "editor.background": "#161615", "editor.lineHighlightBackground": "#1C1C1B", "editorLineNumber.foreground": "#6B6560", "editorGutter.background": "#161615",
      "diffEditor.insertedLineBackground": "#8cc7a01c", "diffEditor.removedLineBackground": "#ee8e801c", "diffEditor.insertedTextBackground": "#00000000", "diffEditor.removedTextBackground": "#00000000",
      "diffEditorGutter.insertedLineBackground": "#8cc7a01c", "diffEditorGutter.removedLineBackground": "#ee8e801c", "diffEditor.diagonalFill": "#00000000" },
  });
}
const monacoTheme = (theme) => (theme === "dark" ? "burt-dark" : "burt-light");

function renderTabs() {
  const host = $("tabs");
  host.replaceChildren(
    ...tabs.map((tab) => {
      const name = tab.path.split("/").pop();
      const close = h("button", { type: "button", class: "x", "aria-label": `${t("common.close")} ${name}`, onclick: (e) => { e.stopPropagation(); closeTab(tab.path); } }, icon(ICONS.close, 13));
      return h("button", {
        type: "button", role: "tab", class: "tab", title: tab.path,
        "aria-selected": tab.path === activePath ? "true" : "false",
        onclick: () => selectTab(tab.path),
      }, tab.diff ? `${name} (${tr("差异", "Diff")})` : name, tab.dirty ? h("span", { class: "dot", "aria-label": tr("未保存", "Unsaved") }) : null, close);
    }),
  );
  const active = tabs.find((x) => x.path === activePath);
  $("btn-save").disabled = !active || active.diff || !active.dirty;
  $("editor-empty").hidden = tabs.length > 0;
  for (const row of document.querySelectorAll(".tree-row[data-path]")) row.classList.toggle("active", row.dataset.path === activePath);
  renderDiffModes();
}

function activeEditor() { const tab = tabs.find(x => x.path === activePath); return tab?.diff ? (tab.model ? diffEditor?.getModifiedEditor() : null) : editor; }
function applyDiffMode() {
  diffEditor.updateOptions({ renderSideBySide: diffMode === "split" });
  // Inline uses the modified file's numbers; split view numbers each file independently.
  diffEditor.getOriginalEditor().updateOptions({ lineNumbers: diffMode === "split" ? "on" : "off" });
}
function renderDiffModes() {
  const host = $("diff-modes"), tab = tabs.find(x => x.path === activePath);
  host.hidden = !tab?.diff;
  host.replaceChildren(...[["inline", "内联", "Inline"], ["split", "并排", "Side by side"]].map(([mode, zh, en]) => h("button", {
    type: "button", class: "diff-mode", "data-diff-mode": mode, "aria-pressed": String(diffMode === mode), disabled: !tab?.model,
    onclick: () => { diffMode = mode; try { localStorage.setItem("burt-diff-mode", mode); } catch {} applyDiffMode(); renderDiffModes(); requestAnimationFrame(() => reviewsUI?.layout()); },
  }, tr(zh, en))), h("a", { class: "diff-preview", href: "#preview" }, tr("UI 预览", "UI preview")));
}
function showEditor(tab) {
  document.dispatchEvent(new CustomEvent('burt:selection'));
  reviewsUI?.beforeEditorChange();
  $("editor").hidden = !!tab?.diff;
  $("diff-editor").hidden = !tab?.diff || !tab.model;
  $("diff-message").hidden = !tab?.diff || !!tab.model;
  if (tab?.diff) {
    editor.setModel(null);
    diffEditor.setModel(tab.model ? { original: tab.originalModel, modified: tab.model } : null);
    if (!tab.model) $("diff-message").replaceChildren(h("b", {}, tab.path.slice(5)), h("span", {}, tab.versions.kind === "binary" ? tr("二进制文件无法按文本比较。", "Binary files cannot be compared as text.") : tab.versions.kind === "large" ? tr("文件超过 2 MB，请使用外部工具查看。", "File exceeds 2 MB. Use an external viewer.") : tr("此文件类型不支持文本比较。", "This file type cannot be compared as text.")));
  } else { diffEditor?.setModel(null); editor.setModel(tab?.model ?? null); editor.updateOptions({ readOnly: false }); }
  renderTabs(); reviewsUI?.modelChanged(); activeEditor()?.focus();
}

function selectTab(path) {
  const tab = tabs.find((x) => x.path === path);
  if (!tab || !editor) return;
  activePath = path;
  showEditor(tab);
}

function closeTab(path) {
  const i = tabs.findIndex((x) => x.path === path);
  if (i < 0) return;
  reviewsUI?.beforeEditorChange();
  const closing = tabs[i];
  tabs.splice(i, 1);
  if (activePath === path) {
    const next = tabs[Math.max(0, i - 1)];
    activePath = next?.path ?? null;
    showEditor(next);
  }
  closing.model?.dispose(); closing.originalModel?.dispose();
  renderTabs();
  reviewsUI?.modelChanged();
}

export async function openFile(path, { line } = {}) {
  if (!monaco) return;
  let tab = tabs.find((x) => x.path === path && !x.diff);
  if (!tab) {
    try {
      const data = await getJson("/api/workspace/file?path=" + encodeURIComponent(path));
      const model = monaco.editor.createModel(data.content ?? "", langOf(path), monaco.Uri.parse("burt:///" + encodeURI(path)));
      tab = { path, model, dirty: false, diff: false };
      model.onDidChangeContent(() => { if (!tab.dirty) { tab.dirty = true; renderTabs(); } });
      tabs.push(tab);
    } catch (e) {
      window.alert(t("editor.openFailed", { msg: e.message }));
      return;
    }
  }
  selectTab(path);
  if (line) {
    editor.setPosition({ lineNumber: line, column: 1 });
    editor.revealLineInCenter(line);
  }
}

export async function openDiff(path) {
  if (!monaco) return;
  try {
    const data = await getJson("/api/git/file-versions?path=" + encodeURIComponent(path));
    const key = `diff:${path}`;
    let tab = tabs.find((x) => x.path === key);
    if (tab) { closeTab(key); tab = null; }
    const model = data.kind === "text" ? monaco.editor.createModel(data.modified ?? "", langOf(path), monaco.Uri.parse("burt-modified:///" + encodeURI(path))) : null;
    const originalModel = data.kind === "text" ? monaco.editor.createModel(data.original ?? "", langOf(path), monaco.Uri.parse("burt-original:///" + encodeURI(path))) : null;
    tab = { path: key, model, originalModel, versions: data, dirty: false, diff: true }; tabs.push(tab);
    selectTab(key);
  } catch (e) {
    window.alert(t("common.error", { msg: e.message }));
  }
}

async function saveActive() {
  const tab = tabs.find((x) => x.path === activePath);
  if (!tab || tab.diff || !tab.dirty) return;
  try {
    await sendJson("/api/workspace/file", { path: tab.path, content: tab.model.getValue() }, "PUT");
    tab.dirty = false;
    renderTabs();
    loadGit();
  } catch (e) {
    window.alert(t("editor.saveFailed", { msg: e.message }));
  }
}

// ---------------------------------------------------------------- tree
async function renderDir(container, dir, depth) {
  try {
    const data = await getJson("/api/workspace/list?path=" + encodeURIComponent(dir));
    const entries = data.entries ?? [];
    if (!entries.length) { container.replaceChildren(h("div", { class: "tree-msg", style: `padding-left:${depth * 14 + 26}px` }, t("tree.empty"))); return; }
    container.replaceChildren(...entries.map((e) => (e.kind === "dir" ? folderNode(e, depth) : fileNode(e, depth))));
  } catch {
    container.replaceChildren(h("div", { class: "tree-msg" }, t("tree.failed")));
  }
}

function fileNode(entry, depth) {
  return h("button", { type: "button", role: "treeitem", class: "tree-row", "data-path": entry.path, style: `padding-left:${depth * 14 + 26}px`, onclick: () => openFile(entry.path) },
    icon(ICONS.file, 14), h("span", { class: "name" }, entry.name));
}

function folderNode(entry, depth) {
  const children = h("div", { role: "group", hidden: true });
  const row = h("button", { type: "button", role: "treeitem", class: "tree-row", "data-path": entry.path, "data-kind": "dir", "aria-expanded": "false", style: `padding-left:${depth * 14 + 8}px` },
    h("span", { class: "chev" }, icon(ICONS.chevron, 12)), icon(ICONS.folder, 14), h("span", { class: "name" }, entry.name));
  let loaded = false;
  row.addEventListener("click", async () => {
    const open = row.getAttribute("aria-expanded") !== "true";
    row.setAttribute("aria-expanded", String(open));
    children.hidden = !open;
    if (open && !loaded) { loaded = true; await renderDir(children, entry.path, depth + 1); renderTabs(); }
  });
  return h("div", {}, row, children);
}

function loadTree() {
  return renderDir($("tree"), "", 0);
}

// ---------------------------------------------------------------- search
let searchTimer = null;
async function runSearch(q) {
  const out = $("search-results");
  if (!q) { out.replaceChildren(); return; }
  try {
    const data = await getJson("/api/search?q=" + encodeURIComponent(q));
    const results = data.results ?? [];
    if (!results.length) { out.replaceChildren(h("div", { class: "tree-msg" }, t("search.none"))); return; }
    const byFile = new Map();
    for (const r of results) { if (!byFile.has(r.file)) byFile.set(r.file, []); byFile.get(r.file).push(r); }
    const nodes = [];
    for (const [file, lines] of byFile) {
      nodes.push(h("div", { class: "sr-file", title: file }, file));
      for (const r of lines) {
        const text = r.text ?? "";
        const i = r.match ? text.indexOf(r.match) : -1;
        const body = i >= 0 ? [text.slice(0, i), h("mark", {}, r.match), text.slice(i + r.match.length)] : [text];
        nodes.push(h("button", { type: "button", class: "sr-line", onclick: () => openFile(file, { line: r.line }) }, h("span", { class: "num" }, `${r.line}`), h("span", {}, ...body)));
      }
    }
    out.replaceChildren(...nodes);
  } catch {
    out.replaceChildren(h("div", { class: "tree-msg" }, t("search.failed")));
  }
}

// ---------------------------------------------------------------- git
async function loadGit() {
  const statusEl = $("git-status");
  let isRepo = true;
  try { isRepo = (await getJson("/api/git/is-repo")).isRepo !== false; } catch {}
  if (!isRepo) { statusEl.replaceChildren(h("div", { class: "tree-msg" }, t("git.notRepo"))); $("branch-wrap").hidden = true; $("new-branch").hidden = true; return; }
  try {
    const status = await getJson("/api/git/status");
    const entries = status.entries ?? [];
    const section = (title, list) => list.length ? [h("div", { class: "label", style: "padding:6px 6px 2px" }, `${title} · ${list.length}`), ...list.map(gitRow)] : [];
    const staged = entries.filter((e) => e.staged);
    const changed = entries.filter((e) => !e.staged);
    statusEl.replaceChildren(...(entries.length ? [...section(t("git.staged"), staged), ...section(t("git.changes"), changed)] : [h("div", { class: "tree-msg" }, t("git.clean"))]));
    const chip = $("changes-chip");
    if (chip) { chip.hidden = !entries.length; chip.textContent = t("top.changes", { n: entries.length }); }
  } catch (e) {
    statusEl.replaceChildren(h("div", { class: "tree-msg" }, t("common.error", { msg: e.message })));
  }
  try {
    const { branches = [] } = await getJson("/api/git/branches");
    const sel = $("branch-select");
    sel.replaceChildren(...branches.map((b) => h("option", { value: b.name, selected: b.current }, b.name)));
    $("branch-wrap").hidden = branches.length === 0;
    $("new-branch").hidden = false;
  } catch {}
  try {
    const { log = [] } = await getJson("/api/git/log?limit=10");
    $("git-log").replaceChildren(...(log.length ? log.map((c) => h("div", { class: "git-log-item" }, h("div", { class: "subject" }, c.subject), h("div", { class: "meta" }, `${c.hash} · ${c.author} · ${c.date}`))) : [h("div", { class: "tree-msg" }, t("git.noCommits"))]));
  } catch {}
}

function gitRow(entry) {
  const code = entry.status.trim().slice(-1) || "?";
  const cb = h("input", { type: "checkbox", "aria-label": `${entry.staged ? t("git.unstage") : t("git.stage")} ${entry.path}` });
  cb.checked = !!entry.staged;
  cb.addEventListener("change", () => gitPaths(cb.checked ? "/api/git/add" : "/api/git/reset", [entry.path]));
  return h("div", { class: "git-row" }, cb,
    h("span", { class: `st st-${code === "?" ? "U" : code}`, title: entry.status }, code === "?" ? "U" : code),
    h("button", { type: "button", class: "path", title: `${t("git.diff")}: ${entry.path}`, onclick: () => openDiff(entry.path) }, entry.path));
}

async function gitPaths(endpoint, paths) {
  if (!paths.length) return;
  try { await sendJson(endpoint, { paths }); } catch (e) { window.alert(t("common.error", { msg: e.message })); }
  loadGit();
}

async function commit() {
  const input = $("commit-input");
  const message = input.value.trim();
  if (!message) { window.alert(t("git.msgRequired")); input.focus(); return; }
  try {
    await sendJson("/api/git/commit", { message });
    input.value = "";
  } catch (e) {
    window.alert(t("common.error", { msg: e.message }));
  }
  loadGit();
}

async function push() {
  const btn = $("push-btn");
  btn.disabled = true;
  try { await sendJson("/api/git/push", {}); $("git-note").textContent = t("git.pushed"); }
  catch (e) { $("git-note").textContent = t("common.error", { msg: e.message }); }
  btn.disabled = false;
  loadGit();
}

async function commitAndPush() {
  const input = $("commit-input");
  if (!input.value.trim()) { window.alert(t("git.msgRequired")); input.focus(); return; }
  try { await sendJson("/api/git/add", { paths: ["."] }); } catch {}
  await commit();
  await push();
}

async function checkout(branch, isNew) {
  try { await sendJson("/api/git/checkout", isNew ? { branch, new: true } : { branch }); }
  catch (e) { window.alert(t("common.error", { msg: e.message })); }
  loadGit();
  loadTree();
}

// ---------------------------------------------------------------- terminal
let term = null;
let termSocket = null;
let fit = null;

function xtermTheme(theme) {
  return theme === "dark"
    ? { background: "#121211", foreground: "#F5F5F4", cursor: "#F5F5F4", selectionBackground: "#3A3937" }
    : { background: "#FAFAF9", foreground: "#1C1917", cursor: "#1C1917", selectionBackground: "#D6D3D1" };
}

function openTerminal() {
  const host = $("terminal-host");
  $("terminal").hidden = false;
  $("toggle-terminal").setAttribute("aria-pressed", "true");
  if (term) { fit?.fit(); term.focus(); return; }
  if (!window.Terminal || !window.FitAddon) { host.textContent = t("term.unavailable"); return; }
  term = new window.Terminal({ theme: xtermTheme(resolvedTheme()), fontSize: 13, fontFamily: getComputedStyle(document.body).getPropertyValue("--mono"), scrollback: 5000 });
  const Fit = window.FitAddon.FitAddon ?? window.FitAddon;
  fit = new Fit();
  term.loadAddon(fit);
  term.open(host);
  fit.fit();
  const url = `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}/terminal?id=${crypto.randomUUID()}`;
  termSocket = new WebSocket(url);
  termSocket.onopen = () => term.focus();
  termSocket.onmessage = (ev) => { try { const d = JSON.parse(ev.data); if (d.type === "data") term.write(d.data); } catch {} };
  termSocket.onerror = () => term?.writeln(`\r\n${t("term.error")}`);
  termSocket.onclose = () => term?.writeln(`\r\n${t("term.closed")}`);
  term.onData((data) => { if (termSocket?.readyState === WebSocket.OPEN) termSocket.send(JSON.stringify({ type: "data", data })); });
}

function closeTerminal() {
  $("terminal").hidden = true;
  $("toggle-terminal").setAttribute("aria-pressed", "false");
  termSocket?.close();
  termSocket = null;
  term?.dispose();
  term = null;
}

// ---------------------------------------------------------------- init
function showPane(name) {
  for (const b of document.querySelectorAll("#view-workspace .seg-btn[data-pane]")) b.setAttribute("aria-selected", String(b.dataset.pane === name));
  for (const p of ["files", "search", "git"]) $(`pane-${p}`).hidden = p !== name;
  if (name === "search") $("search-input").focus();
  if (name === "git") loadGit();
}

export function openGitPane() { showPane("git"); }

export function initWorkspace(meta) {
  reviewsUI = initWorkspaceReviews({ getEditor: activeEditor, getTab: () => tabs.find(tab => tab.path === activePath), isSplit: () => diffMode === 'split' });
  $("ws-name").textContent = meta.workspace ?? "";
  $("tree-root").textContent = meta.workspace ?? "";

  for (const b of document.querySelectorAll("#view-workspace .seg-btn[data-pane]")) b.addEventListener("click", () => showPane(b.dataset.pane));
  $("tree-refresh").addEventListener("click", loadTree);
  $("search-input").addEventListener("input", (e) => { clearTimeout(searchTimer); searchTimer = setTimeout(() => runSearch(e.target.value.trim()), 250); });
  $("stage-all").addEventListener("click", async () => { const s = await getJson("/api/git/status").catch(() => ({ entries: [] })); gitPaths("/api/git/add", (s.entries ?? []).map((e) => e.path)); });
  $("unstage-all").addEventListener("click", async () => { const s = await getJson("/api/git/status").catch(() => ({ entries: [] })); gitPaths("/api/git/reset", (s.entries ?? []).filter((e) => e.staged).map((e) => e.path)); });
  $("commit-btn").addEventListener("click", commit);
  $("push-btn").addEventListener("click", push);
  $("commit-push-btn").addEventListener("click", commitAndPush);
  $("changes-chip").addEventListener("click", () => showPane("git"));
  $("commit-input").addEventListener("keydown", (e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); commit(); } });
  $("branch-select").addEventListener("change", (e) => checkout(e.target.value, false));
  $("new-branch").addEventListener("click", () => { const name = window.prompt(t("git.newBranchPrompt"))?.trim(); if (name) checkout(name, true); });
  $("btn-save").addEventListener("click", saveActive);
  $("toggle-terminal").addEventListener("click", () => ($("terminal").hidden ? openTerminal() : closeTerminal()));
  $("terminal-close").addEventListener("click", closeTerminal);
  window.addEventListener("resize", () => fit?.fit());

  document.addEventListener("keydown", (e) => {
    const mod = e.ctrlKey || e.metaKey;
    if (!mod) return;
    const k = e.key.toLowerCase();
    if (k === "s") { e.preventDefault(); saveActive(); }
    else if (e.shiftKey && k === "e") { e.preventDefault(); showPane("files"); }
    else if (e.shiftKey && k === "f") { e.preventDefault(); showPane("search"); }
    else if (e.shiftKey && k === "g") { e.preventDefault(); showPane("git"); }
    else if (k === "j") { e.preventDefault(); $("terminal").hidden ? openTerminal() : closeTerminal(); }
  });
  document.addEventListener("burt:lang", () => { renderTabs(); if (!$("pane-git").hidden) loadGit(); });
  onThemeChange((theme) => {
    if (monaco) monaco.editor.setTheme(monacoTheme(theme));
    if (term) term.options.theme = xtermTheme(theme);
  });

  loadTree();
  loadGit();
  renderTabs();
}

/** Attach the Monaco editor once its loader has finished (it comes from a CDN). */
export function attachEditor(monacoNs) {
  monaco = monacoNs;
  defineThemes();
  editor = monaco.editor.create($("editor"), {
    model: null,
    theme: monacoTheme(resolvedTheme()),
    automaticLayout: true,
    fontSize: 13,
    fontFamily: getComputedStyle(document.body).getPropertyValue("--mono"),
    minimap: { enabled: false },
    scrollBeyondLastLine: false,
    renderLineHighlight: "line",
    padding: { top: 10 },
  });
  editor.onDidChangeModelContent(() => renderTabs());
  editor.onDidLayoutChange(() => requestAnimationFrame(() => reviewsUI?.layout()));
  diffEditor = monaco.editor.createDiffEditor($("diff-editor"), {
    theme: monacoTheme(resolvedTheme()), automaticLayout: true, readOnly: true, originalEditable: false, renderSideBySide: diffMode === "split", useInlineViewWhenSpaceIsLimited: false,
    renderIndicators: true, renderMarginRevertIcon: false, enableSplitViewResizing: true, renderOverviewRuler: false, diffCodeLens: false,
    fontSize: 13, fontFamily: getComputedStyle(document.body).getPropertyValue("--mono"), minimap: { enabled: false }, scrollBeyondLastLine: false, padding: { top: 10 }, lineDecorationsWidth: 20, lineNumbersMinChars: 3,
  });
  applyDiffMode();
  const addedText = diffEditor.getModifiedEditor().createDecorationsCollection();
  const removedText = diffEditor.getOriginalEditor().createDecorationsCollection();
  diffEditor.onDidUpdateDiff(() => {
    const changes = diffEditor.getLineChanges() ?? [];
    for (const [decorations, side, className] of [[addedText, "modified", "diff-added-text"], [removedText, "original", "diff-removed-text"]]) {
      decorations.set(changes.filter(c => c[`${side}EndLineNumber`] > 0).map(c => ({
        range: new monaco.Range(c[`${side}StartLineNumber`], 1, c[`${side}EndLineNumber`], Number.MAX_SAFE_INTEGER),
        options: { inlineClassName: className },
      })));
    }
    requestAnimationFrame(() => reviewsUI?.layout());
  });
  diffEditor.getModifiedEditor().onDidLayoutChange(() => requestAnimationFrame(() => reviewsUI?.layout()));
  reviewsUI?.modelChanged();
}

export function editorUnavailable() {
  const empty = $("editor-empty");
  empty.hidden = false;
  empty.querySelector("span").textContent = t("editor.unavailable");
}
