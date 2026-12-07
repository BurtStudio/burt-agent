import { agentText } from "./agent-labels.js";
// UI preview: capture the app at device sizes, compare workspace designs, and send notes as a task.
import { getJson, sendJson, h } from "./api.js";
import { tr, formatText } from "./i18n.js";
import { registerView } from "./views.js";
import { emptyState, fill } from "./ui.js";

const root = () => document.getElementById("view-preview");
const DEVICES = [["desktop", "桌面", "Desktop", 1280, 800], ["tablet", "平板", "Tablet", 834, 1112], ["mobile", "手机", "Phone", 390, 844]];
let cfg = { url: "", designs: [] };
let device = "desktop";
let design = "";
let mode = "side"; // side | overlay
let comparison = "pixels"; // pixels | styles
let opacity = 50;
let notes = [];
let pinning = false;
let status = null;
let agents = [];
let insp = null;      // last automatic inspection
let inspecting = false;
let sendingNotes = false;
let side = "notes";   // notes | diff | console
let hot = -1;         // highlighted diff region
let agentId = "";     // who gets the notes

const hexOf = (v) => { const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/.exec(v || ""); if (!m) return v || "—"; if (m[4] !== undefined && Number(m[4]) === 0) return tr("透明", "transparent"); return "#" + m.slice(1, 4).map((x) => Number(x).toString(16).padStart(2, "0")).join("").toUpperCase(); };
const pct = (x) => `${(x * 100).toFixed(x < 0.1 ? 1 : 0)}%`;
const regionLabel = (i) => String.fromCharCode(65 + i);
const devSize = () => DEVICES.find((d) => d[0] === device).slice(3);
const contextKey = () => JSON.stringify([cfg.url, design, ...devSize()]);
const fresh = () => insp?.context === contextKey() && insp.comparisonMode === comparison;
const htmlDesign = () => /\.html?$/i.test(design);
function previewError(message) {
  const messages = {
    "Choose an HTML, PNG, JPG or WebP design": tr("请选择 HTML、PNG、JPG 或 WebP 设计稿", "Choose an HTML, PNG, JPG or WebP design"),
    "The design must be a relative path inside the workspace": tr("设计稿必须使用工作区内的相对路径", "The design must be a relative path inside the workspace"),
    "The design must be inside the workspace": tr("设计稿必须位于工作区内", "The design must be inside the workspace"),
    "Design sources must be regular files no larger than 20 MB": tr("设计稿必须是小于等于 20 MB 的普通文件", "Design sources must be regular files no larger than 20 MB"),
    "The design changed while it was being read": tr("读取时设计稿发生了变化，请重试", "The design changed while it was being read"),
    "Style comparison requires an HTML design": tr("样式数值比对需要 HTML 设计稿", "Style comparison requires an HTML design"),
    "The design image could not be converted safely": tr("无法转换设计稿图片，请检查格式和尺寸", "The design image could not be converted safely"),
    "Another inspection is running; try again in a moment.": tr("另一次检查正在进行，请稍后重试。", "Another inspection is running; try again in a moment."),
    "Inspection timed out": tr("页面检查超时，请重试", "Inspection timed out"),
  };
  return messages[message] ?? message;
}
function sameAppURL() {
  try {
    const source = new URL(cfg.url), current = new URL(window.location.href);
    const loopback = host => ["localhost", "127.0.0.1", "[::1]"].includes(host);
    return source.origin === current.origin || (source.protocol === current.protocol && source.port === current.port && loopback(source.hostname) && loopback(current.hostname));
  } catch { return false; }
}
const elLine = (el) => el ? `${el.selector}${el.text ? ` “${el.text.replace(/\s+/g, " ").slice(0, 40)}”` : ""} — ${el.rect.w}×${el.rect.h}, font ${el.styles["font-size"]} ${el.styles["font-weight"]}, color ${el.styles.color}, background ${el.styles["background-color"]}, padding ${el.styles.padding}, radius ${el.styles["border-radius"]}` : "";

async function runInspect() {
  if (inspecting) return;
  const [w, hh] = devSize();
  const sourceDesign = design, sourceDevice = device, sourceComparison = comparison;
  inspecting = true; status = null; render();
  try {
    insp = await sendJson("/api/preview/inspect", { width: w, height: hh, design: sourceDesign || undefined, comparison: sourceComparison });
    insp.device = sourceDevice; insp.context = JSON.stringify([insp.url, sourceDesign, w, hh]); insp.comparisonMode = sourceComparison;
    side = insp.compare ? "diff" : "console";
    if (insp.compare?.diff && mode === "side") mode = "diff";
    if (insp.designError) status = { ok: false, text: previewError(insp.designError) };
  } catch (e) { status = { ok: false, text: previewError(e.message) }; }
  inspecting = false; render();
}

function regionNote(g, i) {
  const [w, hh] = devSize();
  const col = g.actual !== g.expected ? formatText(tr("，颜色 实际 {0} / 设计 {1}", ", colour actual {0} / design {1}"), [g.actual, g.expected]) : "";
  return { context: insp.context, x: (g.x + g.w / 2) / w, y: (g.y + g.h / 2) / hh, text: formatText(tr("区域 {0}（{1},{2} {3}×{4}）与设计稿不一致，差异 {5}{6}", "Region {0} ({1},{2} {3}×{4}) differs from the design, {5} of pixels{6}"), [regionLabel(i), g.x, g.y, g.w, g.h, pct(g.ratio), col]) + (g.styleDifferences?.length ? `\n${styleSummary(g.styleDifferences)}` : ""), el: g.element, designElement: g.designElement };
}

async function load() {
  const [p, a] = await Promise.all([getJson("/api/preview"), getJson("/api/agents")]);
  cfg = p; agents = a.agents.filter((x) => x.enabled && x.adapter === "builtin");
  if (!agents.some((x) => x.id === agentId)) agentId = agents[0]?.id ?? "";
  if (!design || !cfg.designs.includes(design)) design = cfg.designs[0] ?? "";
  render();
}

async function saveCfg(next) {
  try { await sendJson("/api/preview", next, "PUT"); cfg = { ...cfg, ...next }; status = null; }
  catch (e) { status = { ok: false, text: e.message }; }
  render();
}

async function sendNotes() {
  if (!notes.length || sendingNotes) return;
  const sourceContext = contextKey(), sourceURL = cfg.url, sourceDesign = design, sourceAgent = agentId;
  const sourceRefs = [...notes], sourceNotes = structuredClone(notes), sourceInspection = fresh() ? insp : null;
  if (sourceNotes.some(note => note.context && note.context !== sourceContext)) { status = { ok: false, text: tr("批注属于另一个地址、设计稿或尺寸，请切回后发送。", "These notes belong to another URL, design or size. Switch back before sending.") }; render(); return; }
  const [w, hh] = devSize();
  sendingNotes = true; render();
  try {
    const missing = sourceNotes.filter(note => !note.el && note.kind !== "console");
    if (cfg.inspector && missing.length) {
      try {
        const result = await sendJson("/api/preview/inspect", { width: w, height: hh, points: missing.map(note => ({ x: Math.round(note.x * w), y: Math.round(note.y * hh) })) });
        if (result.url !== sourceURL) throw new Error("PREVIEW_CONTEXT_CHANGED");
        for (const note of missing) note.el = result.elements.find(el => el.x === Math.max(0, Math.min(w - 1, Math.round(note.x * w))) && el.y === Math.max(0, Math.min(hh - 1, Math.round(note.y * hh)))) ?? null;
      } catch (error) { if (error.message === "PREVIEW_CONTEXT_CHANGED") throw error; /* Keep the existing notes if optional sampling fails. */ }
    }
    if (contextKey() !== sourceContext) throw new Error("PREVIEW_CONTEXT_CHANGED");
    const lines = sourceNotes.map((note, i) => `${i + 1}. ${note.kind === "console" ? "" : `(${Math.round(note.x * w)}, ${Math.round(note.y * hh)}) `}${note.text}${note.el ? `\n   ${tr("元素", "Element")}: ${elLine(note.el)}` : ""}${note.designElement ? `\n   ${tr("设计元素", "Design element")}: ${elLine(note.designElement)}` : ""}`);
    if (sourceInspection?.counts?.error && !sourceNotes.some(note => note.kind === "console")) lines.push(`${tr("页面控制台错误", "Console errors on the page")}: ${sourceInspection.console.filter(item => item.level === "error").slice(0, 5).map(item => item.text.split("\n")[0]).join(" | ")}`);
    const prompt = `${tr("按下面的界面批注修改", "Fix these UI notes")} — ${sourceURL} @ ${w}×${hh}${sourceDesign ? ` · ${tr("设计稿", "design")} ${sourceDesign}` : ""}\n${lines.join("\n")}`;
    if (prompt.length > 20000) { status = { ok: false, text: tr("批注内容太长，请分批发送。", "These notes are too long. Send a smaller batch.") }; return; }
    await sendJson("/api/tasks", { prompt, title: formatText(tr("界面批注 {0} 条", "{0} UI notes"), [sourceNotes.length]), agentId: sourceAgent });
    notes = notes.filter(note => !sourceRefs.includes(note));
    status = { ok: true, text: tr("已作为任务发出，去「任务」看进度。", "Sent as a task — see Tasks for progress.") };
  } catch (error) {
    status = { ok: false, text: error.message === "PREVIEW_CONTEXT_CHANGED" ? tr("发送期间页面设置已改变，已取消发送并保留批注。", "The page settings changed while sending. Sending was canceled and your notes were kept.") : error.message };
  } finally { sendingNotes = false; render(); }
}

function stage() {
  const [, , , w, hh] = DEVICES.find((d) => d[0] === device);
  if (!cfg.url) return emptyState(tr("先填应用地址", "Set the app URL first"), tr("比如你的开发服务器 http://localhost:5173。页面在框里运行，跟浏览器里一样。", "For example your dev server at http://localhost:5173. It runs in the frame like in a browser."));
  if (sameAppURL() && !fresh()) return emptyState(tr("先截图，再比对这个页面", "Capture this page to compare it"), tr("此页面使用截图预览。点「自动比对」或「检查页面」开始。", "This page uses a screenshot preview. Press Compare or Check page to begin."));
  const img = design ? (htmlDesign() ? (fresh() ? insp?.compare?.designShot ?? "" : "") : `/api/workspace/raw?path=${encodeURIComponent(design)}`) : "";
  const frame = h("div", { class: "pv-frame", style: `width:${w}px;height:${hh}px` },
    fresh() && insp.shot ? h("img", { class: "pv-capture", src: insp.shot, alt: tr("本次检查的页面截图", "Page captured by this inspection") })
      : h("iframe", { src: cfg.url, title: tr("应用预览", "App preview"), sandbox: "allow-scripts allow-same-origin allow-forms allow-popups", referrerpolicy: "no-referrer" }),
    img && mode === "overlay" ? h("img", { class: "pv-overlay", src: img, alt: "", style: `opacity:${opacity / 100}` }) : null,
    ...(insp?.compare && fresh() && side === "diff" ? insp.compare.regions.map((g, i) => h("span", { class: `pv-region${hot === i ? " hot" : ""}`, style: `left:${g.x / w * 100}%;top:${g.y / hh * 100}%;width:${g.w / w * 100}%;height:${g.h / hh * 100}%` }, h("b", {}, regionLabel(i)))) : []),
    ...notes.map((n, i) => n.kind === "console" || (n.context && n.context !== contextKey()) ? null : h("span", { class: "pv-pin", style: `left:${n.x * 100}%;top:${n.y * 100}%`, title: n.text }, String(i + 1))),
    pinning ? h("div", { class: "pv-catch", onclick: (e) => {
      const r = e.currentTarget.getBoundingClientRect();
      const text = window.prompt(tr("这里要改什么？", "What should change here?"));
      if (text && text.trim()) notes.push({ context: contextKey(), x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height, text: text.trim() });
      render();
    } }) : null);
  const scaleBox = h("div", { class: "pv-scale" }, frame);
  requestAnimationFrame(() => {
    const host = scaleBox.closest(".pv-stage");
    if (!host) return;
    const two = (mode === "side" && img) || (mode === "diff" && insp?.compare && fresh());
    // The stage has 12 px padding and the side-by-side gap is 24 px; neither is scaled.
    const s = Math.min(1, (host.clientWidth - 26 - (two ? 24 : 0)) / (two ? w * 2 : w), (host.clientHeight - 26) / hh);
    for (const el of host.querySelectorAll(".pv-frame, .pv-design")) { el.style.transform = `scale(${s})`; el.style.marginBottom = `${-(1 - s) * hh}px`; el.style.marginRight = `${-(1 - s) * w}px`; }
  });
  const diffImg = insp?.compare && fresh() ? insp.compare.diff : "";
  if (diffImg && mode === "diff") return h("div", { class: "pv-side" }, scaleBox, h("div", { class: "pv-scale" }, h("img", { class: "pv-design", src: diffImg, alt: tr("差异图", "Difference image"), style: `width:${w}px;height:${hh}px` })));
  if (img && mode === "side") return h("div", { class: "pv-side" }, scaleBox, h("div", { class: "pv-scale" }, h("img", { class: "pv-design", src: img, alt: design, style: `width:${w}px;height:${hh}px` })));
  return scaleBox;
}

function pageHeading() {
  return h("header", { class: "page-head wrap" }, h("div", { class: "col" }, h("h1", {}, tr("UI 预览", "UI preview")), h("span", { class: "muted" }, tr("在不同尺寸下看真实页面，和仓库里的设计稿并排或叠加对比；在页面上点一下留批注，一键交给智能体改。", "See the live app at device sizes, compare it with a design image side by side or overlaid, pin notes and hand them to an agent."))));
}

function render() {
  const url = h("input", { class: "input mono", value: cfg.url, placeholder: "http://localhost:5173", "aria-label": tr("应用地址", "App URL") });
  url.addEventListener("change", () => saveCfg({ url: url.value.trim() }));
  const designSel = h("select", { class: "input", "aria-label": tr("设计稿", "Design") }, h("option", { value: "" }, tr("不对比设计稿", "No design")), ...cfg.designs.map((d) => h("option", { value: d, selected: d === design }, d)));
  designSel.addEventListener("change", () => { design = designSel.value; if (!htmlDesign()) comparison = "pixels"; if (mode === "diff") mode = "side"; render(); });
  const addDesign = () => {
    const p = window.prompt(tr("工作区内设计稿的相对路径（html / png / jpg / webp）", "Workspace-relative design path (html / png / jpg / webp)"), "docs/design/");
    if (p && p.trim()) { design = p.trim(); if (!htmlDesign()) comparison = "pixels"; saveCfg({ designs: [...new Set([...cfg.designs, design])] }); }
  };
  fill(root(),
    pageHeading(),
    h("div", { class: "pv-bar" }, url,
      h("div", { class: "seg" }, ...DEVICES.map(([k, zh, en, w, hh]) => h("button", { type: "button", class: "seg-btn", "aria-pressed": String(device === k), title: `${w}×${hh}`, onclick: () => { device = k; render(); } }, tr(zh, en)))),
      designSel, h("button", { type: "button", class: "btn", onclick: addDesign }, tr("添加设计稿", "Add design")),
      htmlDesign() ? h("div", { class: "seg", "aria-label": tr("比对方式", "Comparison mode") }, ...[["pixels", "像素与样式", "Pixels and styles"], ["styles", "仅样式", "Styles only"]].map(([value, zh, en]) => h("button", { type: "button", class: "seg-btn", "data-compare-mode": value, "aria-pressed": String(comparison === value), onclick: () => { comparison = value; mode = "side"; render(); } }, tr(zh, en)))) : null,
      design ? h("div", { class: "seg" }, ...[["side", "并排", "Side by side"], ["overlay", "叠加", "Overlay"], ...(insp?.compare?.diff && fresh() ? [["diff", "差异", "Difference"]] : [])].map(([k, zh, en]) => h("button", { type: "button", class: "seg-btn", "aria-pressed": String(mode === k), onclick: () => { mode = k; render(); } }, tr(zh, en)))) : null,
      design && mode === "overlay" ? (() => { const r = h("input", { type: "range", min: 0, max: 100, value: opacity, "aria-label": tr("透明度", "Opacity") }); r.addEventListener("input", () => { opacity = Number(r.value); const o = document.querySelector(".pv-overlay"); if (o) o.style.opacity = String(opacity / 100); }); return r; })() : null,
      cfg.url ? h("button", { type: "button", class: `btn ${pinning ? "primary" : ""}`, "aria-pressed": String(pinning), onclick: () => { pinning = !pinning; render(); } }, pinning ? tr("点页面添加批注…", "Click to pin…") : tr("批注", "Annotate")) : null,
      cfg.url ? h("button", { type: "button", class: "btn", disabled: inspecting, onclick: () => { if (fresh() || sameAppURL()) { runInspect(); return; } const f = document.querySelector(".pv-frame iframe"); if (f) f.src = cfg.url; } }, tr("刷新", "Reload")) : null,
      cfg.url ? h("button", { type: "button", class: "btn primary", disabled: inspecting || !cfg.inspector, title: cfg.inspector ? "" : tr("需要本机装有 Chrome 或 Chromium（或设置 BURT_CHROME）", "Needs Chrome or Chromium on this machine (or BURT_CHROME)"), onclick: runInspect },
        inspecting ? tr("检查中…", "Checking…") : design ? tr("自动比对", "Compare") : tr("检查页面", "Check page")) : null),
    status ? h("div", { class: `status ${status.ok ? "ok" : "err"}` }, status.text) : null,
    fresh() ? h("span", { class: "small muted" }, tr("当前显示本次检查的截图；点「刷新」重新截图。", "Showing the captured page from this inspection. Reload to capture it again.")) : null,
    h("div", { class: "pv-body" },
      h("div", { class: "pv-stage" }, stage()),
      h("aside", { class: "pv-notes card" },
        h("div", { class: "seg pv-tabs" }, ...[["notes", formatText(tr("批注 {0}", "Notes {0}"), [notes.length])], ["diff", tr("差异", "Differences")], ["console", tr("控制台", "Console")]].map(([k, label]) =>
          h("button", { type: "button", class: "seg-btn", "aria-pressed": String(side === k), onclick: () => { side = k; render(); } }, label, k === "console" && insp?.counts?.error ? h("span", { class: "count err" }, String(insp.counts.error)) : null))),
        ...(side === "notes" ? notesPane() : side === "diff" ? diffPane() : consolePane()))));
}

function notesPane() {
  return [
    ...(notes.length ? notes.map((n, i) => h("div", { class: "row small" }, h("span", { class: "pv-pin static" }, String(i + 1)), h("span", { class: "spacer" }, n.text), h("button", { type: "button", class: "icon-btn", "aria-label": tr("删除", "Remove"), onclick: () => { notes.splice(i, 1); render(); } }, "×")))
      : [h("span", { class: "muted small" }, tr("点「批注」，再点页面上要改的位置；也可以从「差异」里把区域加进来。", "Press Annotate, then click where something should change, or add regions from Differences."))]),
    cfg.inspector ? h("span", { class: "muted small" }, tr("发出时会附上每个批注位置的元素：选择器、尺寸和计算后的样式。", "Each note is sent with the element under it: selector, size and computed styles.")) : null,
    h("label", { class: "field" }, h("span", { class: "field-label" }, tr("交给", "Assign to")), (() => { const sel = h("select", { class: "input", id: "pv-agent" }, ...agents.map((a) => h("option", { value: a.id, selected: a.id === agentId }, agentText(a, "name")))); sel.addEventListener("change", () => { agentId = sel.value; }); return sel; })()),
    h("button", { type: "button", class: "btn primary", disabled: !notes.length || sendingNotes, onclick: sendNotes }, tr("作为任务发出", "Send as task"))];
}

function stale() { return insp && !fresh() ? h("div", { class: "status" }, tr("地址、设计稿、尺寸或比对方式已改变，请重新比对。", "The URL, design, size or comparison mode changed. Compare again.")) : null; }

function styleSummary(changes) {
  return changes.map(change => `${change.property}: ${tr("设计", "Design")} ${change.expected} / ${tr("实际", "Actual")} ${change.actual}`).join("; ");
}
function styleValues(changes) {
  return h("table", { class: "pv-values small" }, h("thead", {}, h("tr", {}, ...[tr("属性", "Property"), tr("设计值", "Design value"), tr("实际值", "Actual value")].map(text => h("th", {}, text)))),
    h("tbody", {}, ...changes.map(change => h("tr", {}, h("td", { class: "mono" }, change.property), h("td", { class: "mono" }, change.expected), h("td", { class: "mono" }, change.actual)))));
}
function styleNote(row) {
  return { context: insp.context, x: row.x / insp.width, y: row.y / insp.height,
    text: formatText(tr("样式差异（{0},{1}）：{2}", "Style differences at ({0},{1}): {2}"), [row.x, row.y, styleSummary(row.differences)]),
    el: row.actualElement, designElement: row.designElement };
}
function stylePane(compare) {
  const result = compare.styles;
  return [
    h("b", {}, formatText(tr("{0} 组样式差异", "{0} style differences"), [result?.total ?? 0])),
    result?.truncated || insp.sampling?.truncated ? h("span", { class: "muted small" }, tr("结果有数量上限，当前显示可见区域内的主要差异。", "Results are bounded; showing the main differences in the visible viewport.")) : null,
    ...(result?.differences ?? []).map(row => h("div", { class: "pv-diff" },
      h("span", { class: "mono small" }, `${row.actualElement.selector} @${row.x},${row.y}`),
      h("span", { class: "muted mono small" }, `${tr("设计", "Design")}: ${row.designElement.selector}`),
      styleValues(row.differences),
      h("button", { type: "button", class: "btn small", onclick: () => { notes.push(styleNote(row)); side = "notes"; render(); } }, tr("加为批注", "Add as note")))),
    result && !result.comparedPairs ? h("div", { class: "status" }, tr("没有可比较的可见元素。", "No comparable visible elements."))
      : result && !result.total ? h("div", { class: "status ok" }, tr("采样位置的样式数值一致。", "Styles match at the sampled positions.")) : null,
    result && (result.unmatched.actual || result.unmatched.design) ? h("span", { class: "muted small" }, tr("部分采样位置未能在两边配对，未纳入比较。", "Some sampled positions could not be paired and were not compared.")) : null,
  ];
}

function diffPane() {
  if (!cfg.inspector) return [h("span", { class: "muted small" }, tr("自动比对需要本机装有 Chrome 或 Chromium（或用 BURT_CHROME 指定路径）。", "Automatic comparison needs Chrome or Chromium on this machine (or BURT_CHROME)."))];
  if (!insp?.compare) return [h("span", { class: "muted small" }, design ? tr("点「自动比对」：在无头浏览器里按当前尺寸截图，和设计稿逐像素比较，列出不一致的区域。", "Press Compare: the page is captured headlessly at this size and compared pixel by pixel with the design, listing the regions that differ.") : tr("先选择 HTML 或图片设计稿。", "Pick an HTML or image design first."))];
  const c = insp.compare;
  if (!fresh()) return [stale()];
  return [
    c.mismatch !== null ? h("div", { class: "meter" }, h("div", { class: "row small" }, h("span", {}, tr("与设计稿不同的像素", "Pixels that differ")), h("div", { class: "spacer" }), h("b", { class: "mono" }, pct(c.mismatch))),
      h("div", { class: `bar ${c.mismatch > 0.2 ? "over" : c.mismatch > 0.05 ? "near" : ""}` }, h("i", { style: `width:${Math.min(100, c.mismatch * 100)}%` }))) : null,
    c.designSize.width !== insp.width ? h("span", { class: "muted small" }, formatText(tr("设计稿 {0}×{1}，按预览方式缩放到 {2}×{3} 再比较。", "Design is {0}×{1}, scaled like the preview to {2}×{3}."), [c.designSize.width, c.designSize.height, insp.width, insp.height])) : null,
    c.designKind === "html" ? h("span", { class: "muted small" }, tr("按同一位置配对，不代表同一个语义组件。属性列依次为设计值和实际值。", "Elements are paired by position, not semantic identity. Columns show design then actual values.")) : null,
    ...(c.comparison === "styles" ? stylePane(c) : []),
    ...(c.comparison !== "styles" && c.regions.length ? c.regions.map((g, i) => h("div", { class: `pv-diff${hot === i ? " hot" : ""}`, onmouseenter: () => { hot = i; document.querySelectorAll(".pv-region").forEach((el, j) => el.classList.toggle("hot", j === i)); }, onmouseleave: () => { hot = -1; document.querySelectorAll(".pv-region").forEach((el) => el.classList.remove("hot")); } },
      h("div", { class: "row small" }, h("span", { class: "pv-tag" }, regionLabel(i)), h("b", { class: "mono" }, `${g.w}×${g.h}`), h("span", { class: "muted mono" }, `@${g.x},${g.y}`), h("div", { class: "spacer" }), h("span", { class: "muted" }, pct(g.ratio))),
      g.element ? h("span", { class: "mono small ellipsis", title: elLine(g.element) }, g.element.selector) : null,
      h("span", { class: "muted small" }, tr("差异像素的平均颜色", "Average colors of differing pixels")),
      h("div", { class: "pv-colors small" },
        h("span", { class: "muted" }, tr("实际", "Actual")), h("span", { class: "sw", style: `background:${g.actual}` }), h("span", { class: "mono" }, g.actual),
        h("span", { class: "muted" }, tr("设计", "Design")), h("span", { class: "sw", style: `background:${g.expected}` }), h("span", { class: "mono" }, g.expected)),
      g.styleDifferences?.length ? styleValues(g.styleDifferences) : null,
      g.element ? h("div", { class: "pv-props mono small" }, ...[[tr("字号", "size"), `${g.element.styles["font-size"]} / ${g.element.styles["font-weight"]}`], [tr("文字", "text"), hexOf(g.element.styles.color)], [tr("背景", "bg"), hexOf(g.element.styles["background-color"])], [tr("内边距", "padding"), g.element.styles.padding], [tr("圆角", "radius"), g.element.styles["border-radius"]], [tr("尺寸", "box"), `${g.element.rect.w}×${g.element.rect.h}`]].map(([k, v]) => h("span", { title: v }, h("i", {}, k), v))) : null,
      h("button", { type: "button", class: "btn small", onclick: () => { notes.push(regionNote(g, i)); side = "notes"; render(); } }, tr("加为批注", "Add as note"))))
      : (c.comparison === "styles" ? [] : [h("div", { class: "status ok" }, tr("没有明显不一致的区域。", "No noticeable differences."))])),
    c.regions.length > 1 ? h("button", { type: "button", class: "btn", onclick: () => { c.regions.forEach((g, i) => notes.push(regionNote(g, i))); side = "notes"; render(); } }, formatText(tr("全部 {0} 个区域加为批注", "Add all {0} regions as notes"), [c.regions.length])) : null,
    c.regions.length && agents.length ? h("button", { type: "button", class: "btn primary", onclick: () => { c.regions.forEach((g, i) => notes.push(regionNote(g, i))); sendNotes(); } },
      formatText(tr("全部交给 {0} 修改", "Hand all to {0}"), [agentText(agents.find((a) => a.id === agentId), "name") ?? "Burt"])) : null];
}

function consolePane() {
  if (!cfg.inspector) return [h("span", { class: "muted small" }, tr("控制台汇总需要本机装有 Chrome 或 Chromium。", "The console summary needs Chrome or Chromium on this machine."))];
  if (!insp) return [h("span", { class: "muted small" }, tr("点「检查页面」或「自动比对」：在无头浏览器里打开页面，收集控制台输出、页面错误和失败的请求。", "Press Check page or Compare: the page is opened headlessly and its console output, errors and failed requests are collected."))];
  if (!fresh()) return [stale()];
  const lv = { error: tr("错误", "Errors"), warning: tr("警告", "Warnings"), log: tr("日志", "Logs") };
  return [stale(),
    h("div", { class: "row wrap small" }, ...Object.entries(insp.counts).map(([k, n]) => h("span", { class: `spill ${k === "error" && n ? "err" : k === "warning" && n ? "warn" : "muted"}` }, `${lv[k]} ${n}`)),
      h("span", { class: `spill ${insp.failed.length ? "err" : "muted"}` }, formatText(tr("失败请求 {0}", "Failed requests {0}"), [insp.failed.length]))),
    h("span", { class: "muted small" }, formatText(tr("{0} · {1}×{2} · {3} 秒", "{0} · {1}×{2} · {3} s"), [insp.title || insp.url, insp.width, insp.height, (insp.ms / 1000).toFixed(1)])),
    ...(insp.console.length || insp.failed.length ? [
      ...insp.console.slice(0, 60).map((c) => h("div", { class: `pv-log ${c.level}` }, h("span", { class: "mono" }, c.text.split("\n")[0]), c.source ? h("span", { class: "muted mono ellipsis" }, c.source.replace(/^https?:\/\/[^/]+/, "")) : null)),
      ...insp.failed.map((f) => h("div", { class: "pv-log error" }, h("span", { class: "mono" }, `${f.status} ${f.url.replace(/^https?:\/\/[^/]+/, "")}`))),
      h("button", { type: "button", class: "btn small", onclick: () => { const errs = insp.console.filter((c) => c.level === "error"); notes.push({ context: insp.context, kind: "console", x: 0.5, y: 0.02, text: formatText(tr("修复页面控制台错误（{0} 条）和失败请求（{1} 个）：", "Fix the console errors ({0}) and failed requests ({1}): "), [errs.length, insp.failed.length]) + [...errs.slice(0, 5).map((c) => c.text.split("\n")[0]), ...insp.failed.slice(0, 5).map((f) => `${f.status} ${f.url}`)].join(" | ") }); side = "notes"; render(); } }, tr("把问题加为批注", "Add problems as a note"))]
      : [h("div", { class: "status ok" }, tr("控制台干净：没有错误、警告和失败请求。", "Clean console: no errors, warnings or failed requests."))])];
}

registerView("preview", { show() {
  if (!root().firstElementChild) fill(root(), pageHeading(), h("p", { class: "muted", role: "status" }, tr("加载中…", "Loading…")));
  load().catch((e) => { status = { ok: false, text: e.message }; render(); }); } });
document.addEventListener("burt:lang", () => { if (!root().hidden) render(); });
