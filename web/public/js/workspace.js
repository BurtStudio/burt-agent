// Workspace: file tree, tabs + Monaco editor, search, Git and terminal.
import { getJson, sendJson, h, icon, ICONS, projectPath } from "./api.js";
import { t, tr, formatText, bindI18n } from "./i18n.js";
import { onThemeChange, resolvedTheme } from "./theme.js";
import { initWorkspaceReviews } from "./workspace-reviews.js";
import { listenWorkspaceEvents } from "./workspace-events.js";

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
let diffRequest = 0;
export function workspaceSelection() { return { path: tabs.find(tab => tab.path === activePath)?.file ?? null }; }
let reviewsUI = null;
let mode = "chat";
let editorReady, terminalReady, terminalOpening = false;
const MONACO_BASE = "https://cdn.jsdelivr.net/npm/monaco-editor@0.52.0/min/vs";

function loadAsset(tag, url, integrity) {
  return new Promise((resolve, reject) => {
    const node = h(tag, { integrity, crossorigin: "anonymous", ...(tag === "link" ? { href: url, rel: "stylesheet" } : { src: url }) });
    node.onload = resolve;
    node.onerror = reject;
    document.head.append(node);
  });
}

function loadWorkspaceEditor() {
  const emptyLabel = $("editor-empty").querySelector("span");
  const label = key => {
    emptyLabel.dataset.i18n = key;
    emptyLabel.textContent = t(key);
  };
  label("editor.loading");
  const terminalStyles = loadAsset("link", "https://cdn.jsdelivr.net/npm/xterm@5.3.0/css/xterm.css", "sha384-LJcOxlx9IMbNXDqJ2axpfEQKkAYbFjJfhXexLfiRJhjDU81mzgkiQq8rkV0j6dVh");
  const editorStyles = loadAsset("link", `${MONACO_BASE}/editor/editor.main.css`, "sha384-WCfMZP6K9Oykzu17MglzYPUUUPrgmWK2WglGpqyNEzX/A9Yo9txzqQf4IO+7RbFW");
  // xterm's UMD scripts must run before Monaco exposes its AMD loader.
  terminalReady = Promise.allSettled([
    terminalStyles,
    loadAsset("script", "https://cdn.jsdelivr.net/npm/xterm@5.3.0/lib/xterm.min.js", "sha384-xjfWUeCWdMtvpAb/SmM6lMzS6pQGcQa0loOl1d97j6Odw0vjK9nW3+dTb/bn/mwH")
      .then(() => loadAsset("script", "https://cdn.jsdelivr.net/npm/xterm-addon-fit@0.8.0/lib/xterm-addon-fit.min.js", "sha384-dpjGwSSISUTz2taP54Bor7qkyMR20sSO9oe11UVYnGs2/YdUBf7HW30XKQx9PCzn")),
  ]);
  return Promise.all([
    editorStyles,
    terminalReady.then(() => loadAsset("script", `${MONACO_BASE}/loader.js`, "sha384-tSPY4oVmbJKVAvy9W7NTVMqSrS/gYyJLECoFWtQ10h4qIDQTg1h3DSfF0eV2Bbbz")),
  ]).then(() => new Promise((resolve, reject) => {
    const amd = window.require;
    if (!amd?.config) { reject(new Error("Monaco loader missing")); return; }
    window.MonacoEnvironment = { getWorkerUrl: () => new URL("../monaco-worker.js", import.meta.url).href };
    amd.config({ paths: { vs: MONACO_BASE } });
    amd(["vs/editor/editor.main"], () => resolve(window.monaco), reject);
  })).then(monaco => {
    attachEditor(monaco);
    label("editor.empty");
  }).catch(() => label("editor.unavailable"));
}

export function showWorkspaceMode(next) {
  if (next === mode) return;
  mode = next;
  const files = mode === "files";
  const button = $("workspace-mode");
  $("workspace-header").dataset.workbench = mode;
  button.dataset.i18n = files ? "top.backToChat" : "side.files";
  button.textContent = t(button.dataset.i18n);
  $("workspace-explorer").hidden = !files;
  $("workspace-editor").hidden = !files;
  $("agent").hidden = files;
  if (files && !editorReady) {
    setExplorerOpen(true);
    editorReady = loadWorkspaceEditor();
    void loadTree();
    void loadGit();
  }
  if (!files) closeTerminal();
  document.dispatchEvent(new CustomEvent("burt:workspace-mode", { detail: mode }));
}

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
const diffLabel = tab => tab.commit?.hash ?? (tab.diffScope ? t(tab.diffScope === "staged" ? "git.staged" : "git.changes") : tr("差异", "Diff"));

function renderTabs() {
  const host = $("tabs");
  host.replaceChildren(
    ...tabs.map((tab) => {
      const name = tab.file.split("/").pop();
      const close = h("button", { type: "button", class: "x", "aria-label": `${t("common.close")} ${name}`, onclick: (e) => { e.stopPropagation(); closeTab(tab.path); } }, icon(ICONS.close, 13));
      return h("button", {
        type: "button", role: "tab", class: "tab", title: tab.file,
        "aria-selected": tab.path === activePath ? "true" : "false",
        onclick: () => selectTab(tab.path),
      }, tab.diff ? `${name} (${diffLabel(tab)})` : name, tab.dirty ? h("span", { class: "dot", "aria-label": tr("未保存", "Unsaved") }) : null, close);
    }),
  );
  const active = tabs.find((x) => x.path === activePath);
  const save = $("btn-save");
  save.hidden = !active || active.diff;
  save.disabled = !active?.dirty;
  $("editor-empty").hidden = tabs.length > 0;
  for (const row of document.querySelectorAll(".tree-row[data-path]")) row.classList.toggle("active", row.dataset.path === activePath);
  for (const row of document.querySelectorAll(".git-file[data-diff-key]")) row.setAttribute("aria-current", String(row.dataset.diffKey === activePath));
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
  host.hidden = !tab?.diff || !tab.model;
  host.replaceChildren(...[["inline", "内联", "Inline"], ["split", "并排", "Side by side"]].map(([mode, zh, en]) => h("button", {
    type: "button", class: "diff-mode", "data-diff-mode": mode, "aria-pressed": String(diffMode === mode), disabled: !tab?.model,
    onclick: () => { diffMode = mode; try { localStorage.setItem("burt-diff-mode", mode); } catch {} applyDiffMode(); renderDiffModes(); requestAnimationFrame(() => reviewsUI?.layout()); },
  }, tr(zh, en))));
}
function showEditor(tab) {
  document.dispatchEvent(new CustomEvent('burt:selection'));
  reviewsUI?.beforeEditorChange();
  $("editor").hidden = !!tab?.diff;
  $("diff-editor").hidden = !tab?.diff || !tab.model;
  const inline = $("git-inline-diff");
  inline.hidden = !tab?.patch && !tab?.commit;
  $("diff-message").hidden = !tab?.diff || !!tab.model || !!tab.patch || !!tab.commit;
  if (tab?.diff) {
    editor?.setModel(null);
    diffEditor?.setModel(tab.model ? { original: tab.originalModel, modified: tab.model } : null);
    if (tab.patch || tab.commit) {
      const versions = tab.versions;
      const path = versions?.originalPath ? `${versions.originalPath} → ${tab.file}` : tab.file;
      inline.replaceChildren(h("header", {}, h("strong", {}, path), h("span", { class: "muted small", title: tab.commit?.subject }, tab.commit ? `${tab.commit.hash} · ${tab.commit.subject}` : diffLabel(tab))));
      if (tab.commit && (tab.loadingDiff || versions?.kind === "missing" || !versions)) renderCommitDiffStatus(inline, tab);
      else {
        const { lines, truncated } = versions;
        if (lines?.length) inline.append(h("pre", {}, lines.map(line => h("span", { class: line.startsWith("+") ? "added" : line.startsWith("-") ? "removed" : line.startsWith("@@") ? "range" : "" }, line + "\n"))));
        if (truncated || !lines?.length) inline.append(h("p", { class: "tree-msg" }, truncated ? t("git.diffTruncated") : diffDescription(versions.kind)));
      }
      inline.scrollTop = 0;
    } else if (!tab.model) $("diff-message").replaceChildren(h("b", {}, tab.file), h("span", {}, diffDescription(tab.versions.kind)));
  } else { diffEditor?.setModel(null); editor?.setModel(tab?.model ?? null); editor?.updateOptions({ readOnly: false }); }
  renderTabs();
  reviewsUI?.modelChanged();
  if (mode === "files") (tab?.patch || tab?.commit ? inline : activeEditor())?.focus({ preventScroll: true });
}

function diffDescription(kind) {
  if (kind === "text") return t("git.noTextChanges");
  if (kind === "binary") return tr("二进制文件无法按文本比较。", "Binary files cannot be compared as text.");
  if (kind === "large") return tr("文件超过 2 MB，请使用外部工具查看。", "File exceeds 2 MB. Use an external viewer.");
  return tr("此文件类型不支持文本比较。", "This file type cannot be compared as text.");
}

function selectTab(path) {
  const tab = tabs.find((x) => x.path === path);
  if (!tab) return;
  diffRequest++;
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
  showWorkspaceMode("files");
  await editorReady;
  if (!monaco) return;
  let tab = tabs.find((x) => x.path === path && !x.diff);
  if (!tab) {
    try {
      const data = await getJson("/api/workspace/file?path=" + encodeURIComponent(path));
      const model = monaco.editor.createModel(data.content ?? "", langOf(path), monaco.Uri.parse("burt:///" + encodeURI(path)));
      tab = { path, file: path, model, dirty: false, diff: false };
      model.onDidChangeContent(() => { if (!tab.dirty) { tab.dirty = true; renderTabs(); } });
      tabs.push(tab);
    } catch (e) {
      window.alert(t("editor.openFailed", { msg: e.message }));
      return;
    }
  }
  selectTab(path);
  setExplorerOpen(false);
  if (line) {
    editor.setPosition({ lineNumber: line, column: 1 });
    editor.revealLineInCenter(line);
  }
}

export async function openDiff(path, scope, previousPath, fromGit = false) {
  showWorkspaceMode("files");
  const ticket = ++diffRequest;
  if (!fromGit) await editorReady;
  const inline = !monaco;
  try {
    const query = new URLSearchParams({ path });
    if (scope) query.set("scope", scope);
    if (previousPath) query.set("previousPath", previousPath);
    if (inline) query.set("format", "inline");
    const data = await getJson("/api/git/file-versions?" + query);
    if (ticket !== diffRequest || mode !== "files") return;
    const key = `diff:${scope ?? "workspace"}:${path}`;
    if (tabs.some(tab => tab.path === key)) closeTab(key);
    const patch = inline && data.kind === "text";
    const model = !inline && data.kind === "text" ? monaco.editor.createModel(data.modified ?? "", langOf(path)) : null;
    const originalModel = model ? monaco.editor.createModel(data.original ?? "", langOf(path)) : null;
    tabs.push({ path: key, file: path, model, originalModel, versions: data, patch, dirty: false, diff: true, diffScope: scope });
    selectTab(key);
    setExplorerOpen(false);
  } catch (e) {
    if (ticket === diffRequest) window.alert(t("common.error", { msg: e.message }));
  }
}

const historicalDiffKey = (commit, path) => `diff:${commit.id}:${path}`;

function renderCommitDiffStatus(inline, tab) {
  const state = h("div", { class: "git-diff-state" });
  const show = key => state.append(bindI18n(h("p", { class: "muted", role: "status" }), key));
  if (tab.loadingDiff) show(tab.downloadingDiff ? "git.downloadingDiff" : "git.loadingDiff");
  else if (tab.versions?.kind === "missing") {
    const { downloadFailed, canDownload } = tab.versions;
    show(downloadFailed ? "git.downloadDiffFailed" : "git.diffMissing");
    if (canDownload) state.append(bindI18n(h("button", { type: "button", class: "btn small", onclick: () => loadCommitDiff(tab, true) }), downloadFailed ? "git.retryDiffDownload" : "git.downloadDiff"));
  } else {
    show("git.commitFailed");
    state.append(bindI18n(h("button", { type: "button", class: "btn small", onclick: () => loadCommitDiff(tab) }), "side.refresh"));
  }
  inline.append(state);
}

async function loadCommitDiff(tab, download = false) {
  if (tab.loadingDiff) return;
  tab.loadingDiff = true;
  tab.downloadingDiff = download;
  if (tab.path === activePath) showEditor(tab);
  const request = { id: tab.commit.id, path: tab.file };
  try {
    tab.versions = download ? await sendJson("/api/git/commit/download", request) : await getJson(`/api/git/commit?${new URLSearchParams(request)}`);
  } catch {
    if (download && tab.versions?.kind === "missing") tab.versions = { ...tab.versions, downloadFailed: true };
    else tab.versions = null;
  } finally {
    tab.loadingDiff = false;
    if (tab.path === activePath && tabs.includes(tab)) showEditor(tab);
  }
}

function openCommitDiff(commit, path) {
  const key = historicalDiffKey(commit, path);
  let tab = tabs.find(tab => tab.path === key);
  if (!tab) {
    tab = { path: key, file: path, commit, dirty: false, diff: true };
    tabs.push(tab);
    void loadCommitDiff(tab);
  }
  selectTab(key);
  setExplorerOpen(false);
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
let searchTimer = null, searchRequest;
async function runSearch(q) {
  const out = $("search-results");
  const request = new AbortController();
  searchRequest = request;
  out.replaceChildren(h("div", { class: "tree-msg", role: "status" }, tr("搜索中…", "Searching…")));
  try {
    const data = await getJson("/api/search?q=" + encodeURIComponent(q), { signal: request.signal });
    if (request.signal.aborted) return;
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
    if (!request.signal.aborted) out.replaceChildren(h("div", { class: "tree-msg" }, t("search.failed")));
  } finally {
    if (searchRequest === request) searchRequest = undefined;
  }
}

// ---------------------------------------------------------------- git
let stagedFiles = [], changedFiles = [], gitBusy = false, gitLoad = 0;
const conflicts = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);

function gitControls() {
  const canCommit = !gitBusy && stagedFiles.length > 0 && $("commit-input").value.trim();
  $("commit-btn").disabled = $("commit-push-btn").disabled = !canCommit;
  for (const id of ["push-btn", "git-refresh", "branch-select", "new-branch"]) $(id).disabled = gitBusy;
  for (const button of document.querySelectorAll("#git-status .git-stage, #stage-all, #unstage-all")) button.disabled = gitBusy;
}

function gitMessage(key, vars) {
  const state = $("git-state");
  state.removeAttribute("data-i18n");
  state.textContent = t(key, vars);
  state.hidden = false;
  $("git-content").hidden = true;
  $("git-sync").textContent = "";
  $("changes-chip").hidden = true;
  $("branch-wrap").hidden = true;
  $("new-branch").hidden = true;
}

async function loadGit() {
  const ticket = ++gitLoad;
  try {
    const { isRepo } = await getJson("/api/git/is-repo");
    if (ticket !== gitLoad) return;
    if (!isRepo) { gitMessage("git.notRepo"); return; }
    const [status, { branches = [] }, history] = await Promise.all([
      getJson("/api/git/status"), getJson("/api/git/branches").catch(() => ({})), getJson("/api/git/log?limit=20").catch(() => null),
    ]);
    if (ticket !== gitLoad) return;
    const entries = status.entries ?? [];
    stagedFiles = entries.filter(entry => entry.staged && !conflicts.has(entry.status));
    changedFiles = entries.filter(entry => !entry.staged || (entry.status[1] && entry.status[1] !== " ") || conflicts.has(entry.status));
    for (const [kind, list] of [["staged", stagedFiles], ["unstaged", changedFiles]]) {
      $(`git-${kind}`).hidden = !list.length;
      $(`git-${kind}-count`).textContent = list.length;
      $(`git-${kind}-files`).replaceChildren(...list.map(entry => gitRow(entry, kind)));
    }
    $("git-clean").hidden = entries.length > 0;
    const sync = $("git-sync");
    sync.hidden = !status.ahead && !status.behind;
    if (!sync.hidden) sync.textContent = t("git.upstream", { ahead: status.ahead ?? 0, behind: status.behind ?? 0 });
    $("changes-chip").hidden = !entries.length;
    $("changes-chip").textContent = t("top.changes", { n: entries.length });
    $("branch-select").replaceChildren(...branches.map(branch => h("option", { value: branch.name, selected: branch.current }, branch.name)));
    $("branch-wrap").hidden = branches.length === 0;
    $("new-branch").hidden = false;
    renderGitHistory(history);
    $("git-state").hidden = true;
    $("git-content").hidden = false;
  } catch (error) { if (ticket === gitLoad) gitMessage("common.error", { msg: error.message }); }
  finally { if (ticket === gitLoad) gitControls(); }
}

let gitHistory = null;

function renderGitHistory(page) {
  const status = $("git-history-status");
  status.hidden = Boolean(page);
  if (!page) { bindI18n(status, "git.historyFailed"); return; }
  if (gitHistory?.anchor === page.anchor) return;
  gitHistory = { anchor: page.anchor, nextOffset: page.nextOffset };
  const more = $("git-history-more");
  more.hidden = page.nextOffset === null;
  more.disabled = false;
  $("git-log").replaceChildren(...(page.log.length ? page.log.map(commitRow) : [h("div", { class: "tree-msg", "data-i18n": "git.noCommits" }, t("git.noCommits"))]));
}

async function loadOlderCommits() {
  const current = gitHistory;
  const button = $("git-history-more");
  if (!current || current.nextOffset === null || button.disabled) return;
  button.disabled = true;
  $("git-history-status").hidden = true;
  try {
    const query = new URLSearchParams({ limit: "20", from: current.anchor, offset: current.nextOffset });
    const page = await getJson(`/api/git/log?${query}`);
    if (current !== gitHistory) return;
    $("git-log").append(...page.log.map(commitRow));
    current.nextOffset = page.nextOffset;
    button.hidden = page.nextOffset === null;
    if (page.log.length) $("git-log").children[$("git-log").children.length - page.log.length]?.querySelector("summary")?.focus();
  } catch {
    if (current !== gitHistory) return;
    bindI18n($("git-history-status"), "git.historyFailed");
    $("git-history-status").hidden = false;
  } finally { if (current === gitHistory) button.disabled = false; }
}

function commitRow(commit) {
  const subject = h("span", { class: "subject" }, commit.subject);
  const meta = h("span", { class: "meta" }, `${commit.hash} · ${commit.author} · ${commit.date}`);
  const detail = h("div", { class: "git-commit-files" });
  const row = h("details", { class: "git-log-item", name: "git-commits", "data-commit": commit.id },
    h("summary", {}, h("span", {}, subject, meta)), detail);
  let loading = false, loaded = false;
  const loadFiles = async () => {
    if (!row.open || loading || loaded) return;
    loading = true;
    detail.replaceChildren(bindI18n(h("p", { class: "tree-msg", role: "status" }), "git.loadingFiles"));
    try {
      const { files, merge, parent, parentUnavailable } = await getJson(`/api/git/commit?${new URLSearchParams({ id: commit.id })}`);
      if (parentUnavailable) {
        detail.replaceChildren(bindI18n(h("p", { class: "tree-msg", role: "status" }), "git.parentUnavailable"));
        return;
      }
      detail.replaceChildren(bindI18n(h("p", { class: "git-commit-file-count muted small" }), "git.commitFiles", { n: files.length }));
      if (merge) detail.append(bindI18n(h("p", { class: "git-commit-file-count muted small" }), "git.mergeBase", { hash: parent.slice(0, 12) }));
      for (const entry of files) {
        const key = historicalDiffKey(commit, entry.path);
        detail.append(h("div", { class: "git-row" }, gitFileButton(entry, entry.status, () => openCommitDiff(commit, entry.path), key)));
      }
      loaded = true;
    } catch {
      detail.replaceChildren(bindI18n(h("p", { class: "tree-msg", role: "status" }), "git.commitFailed"),
        bindI18n(h("button", { type: "button", class: "btn small", onclick: loadFiles }), "side.refresh"));
    } finally { loading = false; }
  };
  row.addEventListener("toggle", loadFiles);
  return row;
}

function gitFileButton(entry, code, open, key) {
  const slash = entry.path.lastIndexOf("/");
  const title = entry.originalPath ? `${entry.originalPath} → ${entry.path}` : entry.path;
  const subtitle = entry.originalPath ?? entry.path.slice(0, Math.max(slash, 0));
  return h("button", { type: "button", class: "git-file", title, "data-diff-key": key, "aria-current": key ? String(key === activePath) : undefined, onclick: open },
    h("span", { class: "git-file-icon" }, icon(ICONS.file, 14)),
    h("span", { class: "git-file-copy" }, h("span", { class: "ellipsis" }, entry.path.slice(slash + 1)), subtitle ? h("small", { class: "muted ellipsis" }, subtitle) : null),
    h("span", { class: `st st-${code}`, "aria-label": entry.status }, code));
}

function gitRow(entry, scope) {
  const staged = scope === "staged";
  const conflict = conflicts.has(entry.status);
  const code = conflict ? "!" : entry.status === "??" ? "U" : entry.status[staged ? 0 : 1] || "M";
  const actionLabel = `${t(staged ? "git.unstage" : "git.stage")} ${entry.path}`;
  return h("div", { class: "git-row" },
    gitFileButton(entry, code, () => openDiff(entry.path, conflict ? undefined : scope, staged ? entry.originalPath : undefined, true)),
    h("button", { type: "button", class: "icon-btn small git-stage", "aria-label": actionLabel, title: actionLabel,
      onclick: () => gitPaths(staged, [entry]) }, staged ? "−" : "+"));
}

async function runGitAction(action) {
  if (gitBusy) return;
  gitBusy = true;
  gitControls();
  const note = $("git-note");
  note.textContent = "";
  try { await action(); }
  catch (error) { note.textContent = t("common.error", { msg: error.message }); }
  finally {
    await loadGit();
    gitBusy = false;
    gitControls();
  }
}

function gitPaths(unstage, entries) {
  const paths = [...new Set(entries.flatMap(entry => unstage && entry.originalPath ? [entry.originalPath, entry.path] : [entry.path]))];
  if (paths.length) return runGitAction(() => sendJson(unstage ? "/api/git/reset" : "/api/git/add", { paths }));
}

function commit(andPush = false) {
  const input = $("commit-input");
  const message = input.value.trim();
  if (!message || !stagedFiles.length) return;
  return runGitAction(async () => {
    await sendJson("/api/git/commit", { message });
    if (input.value.trim() === message) input.value = "";
    if (andPush) {
      try { await sendJson("/api/git/push", {}); }
      catch (error) { throw new Error(formatText(tr("已提交，但推送失败。{0}", "Committed, but the push failed. {0}"), [error.message])); }
    }
    $("git-note").textContent = andPush ? t("git.pushed") : t("git.committed");
  });
}

function push() {
  return runGitAction(async () => {
    await sendJson("/api/git/push", {});
    $("git-note").textContent = t("git.pushed");
  });
}

function checkout(branch, isNew) {
  return runGitAction(async () => {
    await sendJson("/api/git/checkout", isNew ? { branch, new: true } : { branch });
    await loadTree();
  });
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

async function openTerminal() {
  showWorkspaceMode("files");
  setExplorerOpen(false);
  const host = $("terminal-host");
  $("terminal").hidden = false;
  if (term) { fit?.fit(); term.focus(); return; }
  if (terminalOpening) return;
  terminalOpening = true;
  await terminalReady;
  terminalOpening = false;
  if ($("terminal").hidden) return;
  if (!window.Terminal || !window.FitAddon) { host.textContent = t("term.unavailable"); return; }
  term = new window.Terminal({ theme: xtermTheme(resolvedTheme()), fontSize: 13, fontFamily: getComputedStyle(document.body).getPropertyValue("--mono"), scrollback: 5000, convertEol: true });
  const Fit = window.FitAddon.FitAddon ?? window.FitAddon;
  fit = new Fit();
  term.loadAddon(fit);
  term.open(host);
  if (mode === "files") fit.fit();
  const url = `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}${projectPath("/terminal")}?id=${crypto.randomUUID()}`;
  termSocket = new WebSocket(url);
  termSocket.onopen = () => { if (mode === "files") term?.focus(); };
  termSocket.onmessage = (ev) => { try { const d = JSON.parse(ev.data); if (d.type === "data") term.write(d.data); } catch {} };
  termSocket.onerror = () => term?.writeln(`\r\n${t("term.error")}`);
  termSocket.onclose = () => term?.writeln(`\r\n${t("term.closed")}`);
  term.onData((data) => { if (termSocket?.readyState === WebSocket.OPEN) termSocket.send(JSON.stringify({ type: "data", data })); });
}

function closeTerminal() {
  $("terminal").hidden = true;
  if (termSocket) {
    termSocket.onopen = termSocket.onmessage = termSocket.onerror = termSocket.onclose = null;
    termSocket.close();
  }
  termSocket = null;
  const closed = term;
  term = null;
  fit = null;
  if (closed) {
    closed.element?.remove();
    // xterm 5.3 can have a viewport refresh queued when the terminal closes.
    requestAnimationFrame(() => requestAnimationFrame(() => closed.dispose()));
  }
}

// ---------------------------------------------------------------- init
function setExplorerOpen(open) {
  $("toggle-explorer").setAttribute("aria-expanded", String(open));
  $("workspace-explorer").toggleAttribute("data-open", open);
}

function showPane(name) {
  showWorkspaceMode("files");
  setExplorerOpen(true);
  for (const b of document.querySelectorAll("#view-workspace .seg-btn[data-pane]")) b.setAttribute("aria-selected", String(b.dataset.pane === name));
  for (const p of ["files", "git"]) $(`pane-${p}`).hidden = p !== name;
  if (name === "git") { closeTerminal(); void loadGit(); }
}

export function openGitPane() { showPane("git"); }

let projectDisplayName;
export function setProjectDisplayName(name) {
  if (!name || projectDisplayName === name) return;
  projectDisplayName = name;
  $("ws-name").textContent = name;
}

export function initWorkspace(meta) {
  reviewsUI = initWorkspaceReviews({ getEditor: activeEditor, getTab: () => tabs.find(tab => tab.path === activePath && tab.diffScope !== "staged" && !tab.commit), isSplit: () => diffMode === 'split' });
  $("ws-name").textContent = projectDisplayName ?? meta.workspace ?? "";
  $("tree-root").textContent = meta.workspace ?? "";

  $("workspace-mode").addEventListener("click", () => showWorkspaceMode(mode === "files" ? "chat" : "files"));
  $("toggle-explorer").addEventListener("click", event => setExplorerOpen(event.currentTarget.getAttribute("aria-expanded") !== "true"));
  for (const b of document.querySelectorAll("#view-workspace .seg-btn[data-pane]")) b.addEventListener("click", () => showPane(b.dataset.pane));
  $("tree-refresh").addEventListener("click", loadTree);
  const search = $("search-input");
  const updateSearch = () => {
    clearTimeout(searchTimer);
    searchRequest?.abort();
    const query = search.value.trim();
    $("files-tree").hidden = Boolean(query);
    const results = $("search-results");
    results.hidden = !query;
    results.replaceChildren();
    if (query) {
      results.append(h("div", { class: "tree-msg", role: "status" }, tr("搜索中…", "Searching…")));
      searchTimer = setTimeout(() => void runSearch(query), 250);
    }
  };
  search.addEventListener("input", updateSearch);
  search.addEventListener("keydown", event => {
    if (event.key === "Escape" && search.value) {
      event.preventDefault();
      search.value = "";
      updateSearch();
    }
  });

  $("git-refresh").addEventListener("click", loadGit);
  $("git-history-more").addEventListener("click", loadOlderCommits);
  const refreshVisibleGit = () => {
    if (mode === "files" && !$("pane-git").hidden && !$("view-workspace").hidden && !document.hidden && !window.frameElement?.hidden && !gitBusy) void loadGit();
  };
  window.addEventListener("focus", refreshVisibleGit);
  listenWorkspaceEvents(event => { if (event.type === "resync") refreshVisibleGit(); });
  $("stage-all").addEventListener("click", () => gitPaths(false, changedFiles));
  $("unstage-all").addEventListener("click", () => gitPaths(true, stagedFiles));
  $("git-commit").addEventListener("submit", event => { event.preventDefault(); void commit(); });
  $("push-btn").addEventListener("click", () => { $("git-publish").open = false; void push(); });
  $("commit-push-btn").addEventListener("click", () => { $("git-publish").open = false; void commit(true); });
  $("changes-chip").addEventListener("click", () => showPane("git"));
  $("commit-input").addEventListener("input", gitControls);
  $("commit-input").addEventListener("keydown", event => {
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); void commit(); }
  });
  $("branch-select").addEventListener("change", (e) => checkout(e.target.value, false));
  $("new-branch").addEventListener("click", () => { const name = window.prompt(t("git.newBranchPrompt"))?.trim(); if (name) checkout(name, true); });
  $("btn-save").addEventListener("click", saveActive);
  $("terminal-close").addEventListener("click", () => {
    closeTerminal();
    setExplorerOpen(true);
    $("workspace-mode").focus();
  });
  window.addEventListener("resize", () => { if (mode === "files") fit?.fit(); });

  document.addEventListener("keydown", (e) => {
    if (e.defaultPrevented || $("view-workspace").hidden) return;
    const mod = e.ctrlKey || e.metaKey;
    if (!mod) return;
    const k = e.key.toLowerCase();
    if (k === "s" && mode === "files") { e.preventDefault(); saveActive(); }
    else if (e.shiftKey && k === "e") { e.preventDefault(); showPane("files"); }
    else if (e.shiftKey && k === "f") { e.preventDefault(); showPane("files"); search.focus(); search.select(); }
    else if (e.shiftKey && k === "g") { e.preventDefault(); showPane("git"); }
    else if (k === "j") {
      e.preventDefault();
      if (mode === "chat" || $("terminal").hidden) openTerminal();
      else closeTerminal();
    }
  });
  document.addEventListener("burt:lang", () => { renderTabs(); if (mode === "files" && !$("pane-git").hidden) loadGit(); });
  onThemeChange((theme) => {
    if (monaco) monaco.editor.setTheme(monacoTheme(theme));
    if (term) term.options.theme = xtermTheme(theme);
  });

  renderTabs();
}

/** Attach the Monaco editor once its loader has finished (it comes from a CDN). */
function attachEditor(monacoNs) {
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
