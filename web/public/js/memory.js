import { agentText } from "./agent-labels.js";
// Memory & context: what goes into each model call, today's usage, long-term memory and pending suggestions.
import { getJson, sendJson, h, projectPath, workspaceStorageKey } from "./api.js";
import { tr, formatText, translateError } from "./i18n.js";
import { registerView } from "./views.js";
import { tokens, ago, emptyState, fill, reasonText, usd } from "./ui.js";
import { obsidianMemoryPanel } from "./obsidian-memory.js";

const root = () => document.getElementById("view-memory");
let data = { context: null, usage: [], memories: [], agents: [], groups: [], budget: { dailyUsd: 0 } };
let scope = "project";
let error = "";
const newDrafts = new Map();
let editing = null;
let saving = false;
let feedback = null;
let loadVersion = 0;
let obsidianPanel;

const SCOPES = [["project", "项目", "Project"], ["user", "个人", "Personal"], ["agent", "角色", "Agent"], ["group", "群组", "Group"]];
const PARTS = [["system", "系统提示", "System prompt", "var(--text)"], ["tools", "工具定义", "Tool schemas", "var(--muted)"], ["memory", "长期记忆", "Memory", "var(--accent-line)"],
  ["skills", "技能索引", "Skills index", "var(--ok)"], ["history", "对话历史", "History", "var(--warn)"], ["toolResults", "工具结果", "Tool results", "var(--danger)"]];

async function load() {
  const version = ++loadVersion;
  const [c, m, a, g] = await Promise.all([getJson(`/api/context?sessionId=${encodeURIComponent(sessionId())}`), getJson("/api/memories"), getJson("/api/agents"), getJson("/api/groups")]);
  if (version !== loadVersion) return;
  data = { summary: c.summary, spentToday: c.spentToday ?? 0, costKnown: c.costKnown, budget: c.budget ?? { dailyUsd: 0 }, context: c.context, usage: c.usage, memories: m.memories, agents: a.agents, groups: g.groups };
  render();
}

const sessionId = () => { try { return localStorage.getItem(workspaceStorageKey("burt-web-session")) || "default"; } catch { return "default"; } };
let compacting = false;

async function compactNow() {
  compacting = true; render();
  try {
    const r = await sendJson("/api/context/compact", { sessionId: sessionId() });
    error = r.compacted ? "" : tr("对话还很短，没有需要压缩的内容。", "The conversation is still short; nothing to compact.");
  } catch (e) { error = e.message; }
  compacting = false;
  try { await load(); } catch (e) { error ||= e.message; render(); }
}

function shortTermCard() {
  const s = data.summary;
  const list = (title, xs, mark) => (xs?.length ? h("div", { class: "col" }, h("span", { class: "label" }, title), ...xs.map((x) => h("span", { class: "small" }, `${mark} ${x}`))) : null);
  return h("div", { class: "card" },
    h("div", { class: "row wrap" }, h("h3", {}, tr("短期记忆", "Short-term memory")), h("span", { class: "muted small" }, tr("当前对话 · 压缩时始终保留", "Current chat · kept through compaction")), h("div", { class: "spacer" }),
      h("button", { type: "button", class: "btn small", disabled: compacting, onclick: compactNow }, compacting ? tr("压缩中…", "Compacting…") : tr("立即压缩", "Compact now"))),
    s ? h("div", { class: "col gap" },
      h("div", { class: "col" }, h("span", { class: "label" }, tr("目标", "Goal")), h("span", {}, s.goal)),
      list(tr("已做决定", "Decisions"), s.decisions, "·"), list(tr("待办", "To-do"), s.todos, "○"),
      s.files?.length ? h("div", { class: "col" }, h("span", { class: "label" }, tr("引用的文件（按需重新读取，不整段塞进上下文）", "Referenced files (re-read when needed)")), h("span", { class: "mono small" }, s.files.join(" · "))) : null,
      h("span", { class: "muted small" }, formatText(tr("上次压缩：{0}，把较早的 {1} 条消息整理成了上面的摘要。", "Last compacted {0}: {1} earlier messages became this summary."), [ago(s.at), s.compacted])))
      : h("span", { class: "muted small" }, tr("还没压缩过。对话占到上下文窗口 80% 时会自动压缩：保留目标、决定、待办和引用的文件，丢弃过程细节。也可以随时手动压缩。", "Not compacted yet. At 80% of the context window the chat is compacted automatically: the goal, decisions, to-dos and referenced files are kept, the play-by-play is dropped. You can also compact by hand.")));
}

async function act(fn) {
  try { await fn(); error = ""; } catch (e) { error = e.message; }
  try { await load(); } catch (e) { error ||= e.message; render(); }
}

function contextCard() {
  const c = data.context;
  if (!c) return h("div", { class: "card" }, h("h3", {}, tr("上下文构成", "Context window")), h("span", { class: "muted small" }, tr("在工作区发一条消息后，这里会显示那次调用的上下文由哪些部分组成。", "Send a message in the workspace to see what the last call's context was made of.")));
  const total = Object.values(c.parts).reduce((s, n) => s + n, 0);
  const pct = (n) => (total ? (n / total) * 100 : 0);
  const used = Math.max(0.1, (total / c.contextWindow) * 100);
  return h("div", { class: "card" },
    h("div", { class: "row" }, h("h3", {}, tr("上下文构成", "Context window")), h("div", { class: "spacer" }), h("span", { class: "mono small" }, `${tokens(total)} / ${tokens(c.contextWindow)}`)),
    h("div", { class: "stack-bar", role: "img", "aria-label": tr("上下文构成", "Context breakdown") }, ...PARTS.map(([k, zh, en, color]) => h("i", { style: `width:${pct(c.parts[k] ?? 0)}%;background:${color}`, title: `${tr(zh, en)} · ${tokens(c.parts[k] ?? 0)}` }))),
    h("div", { class: "legend-grid small" }, ...PARTS.map(([k, zh, en, color]) => h("span", {}, h("i", { class: "sw", style: `background:${color}` }), tr(zh, en), h("b", { class: "mono" }, tokens(c.parts[k] ?? 0))))),
    h("div", { class: "meter" }, h("div", { class: "row small" }, h("span", {}, tr("占上下文窗口", "Share of the window")), h("div", { class: "spacer" }), h("span", { class: "mono" }, `${used.toFixed(1)}%`)), h("div", { class: "bar" }, h("i", { style: `width:${Math.min(100, used)}%` }))),
    h("span", { class: "small" }, tr("到 80% 自动压缩：保留决定、待办和文件引用，丢弃过程细节。", "Auto-compacts at 80%: keeps decisions, to-dos and file references, drops the details.")),
    h("span", { class: "muted small" }, formatText(tr("最近一次：{0} · {1} · {2}。数字是按字符估算的近似值。", "Last call: {0} · {1} · {2}. Counts are character-based estimates."), [c.model, c.provider, ago(c.at)])));
}

function usageCard() {
  const u = data.usage;
  const sum = (k) => u.reduce((s, x) => s + (x[k] ?? 0), 0);
  const input = sum("input") + sum("cacheWrite") + sum("cacheRead"), output = sum("output"), cache = sum("cacheRead"), calls = sum("calls");
  const total = (x) => x.input + x.output + x.cacheRead + (x.cacheWrite ?? 0);
  const max = Math.max(1, ...u.map(total));
  const savingsKnown = u.length > 0 && u.every((x) => x.savingsKnown);
  return h("div", { class: "card" },
    h("h3", {}, tr("今日用量", "Today")),
    h("div", { class: "stat-grid" },
      h("div", { class: "stat" }, h("span", { class: "muted small" }, tr("输入", "Input")), h("b", { class: "mono" }, tokens(input))),
      h("div", { class: "stat" }, h("span", { class: "muted small" }, tr("输出", "Output")), h("b", { class: "mono" }, tokens(output))),
      h("div", { class: "stat" }, h("span", { class: "muted small" }, tr("缓存命中", "Cache hits")), h("b", { class: "mono" }, input ? `${Math.round((cache / input) * 100)}%` : "—")),
      h("div", { class: "stat wide" }, h("span", { class: "muted small" }, tr("今日花费", "Spent today")), h("b", { class: "mono" }, `${data.costKnown === false ? "—" : usd(data.spentToday)}${data.budget.dailyUsd ? ` / ${usd(data.budget.dailyUsd)}` : ""}`)),
      h("div", { class: "stat" }, h("span", { class: "muted small" }, tr("今日缓存净节省", "Net cache savings today")), h("b", { class: "mono" }, savingsKnown ? usd(sum("cacheSavings")) : "—")),
      h("div", { class: "stat" }, h("span", { class: "muted small" }, tr("调用次数", "Calls")), h("b", { class: "mono" }, String(calls)))),
    ...(u.length ? u.map((x) => h("div", { class: "meter" }, h("div", { class: "row small" }, h("span", {}, agentText(data.agents.find(a => a.id === x.agentId)) ?? x.name), h("div", { class: "spacer" }), h("span", { class: "mono" }, `${tokens(x.input + x.output + x.cacheRead + (x.cacheWrite ?? 0))}${x.priced ? ` · ${usd(x.cost)}` : ""}`)), h("div", { class: "bar" }, h("i", { style: `width:${Math.round((total(x) / max) * 100)}%` }))))
      : [h("span", { class: "muted small" }, tr("今天还没有调用。", "No calls today."))]));
}

function memoryRow(m) {
  const owner = m.scope === "agent" ? agentText(data.agents.find((a) => a.id === m.scopeId)) : m.scope === "group" ? data.groups.find((g) => g.id === m.scopeId)?.name : null;
  const edit = () => {
    editing = { id: m.id, text: m.text };
    feedback = null;
    render();
    document.getElementById("mem-text")?.focus();
  };
  return h("div", { class: "mem-row" },
    h("div", { class: "col" }, h("span", {}, m.text), h("span", { class: "muted small" }, [owner, reasonText(m.source), ago(m.createdAt)].filter(Boolean).join(" · "))),
    h("div", { class: "spacer" }),
    m.status === "pending" ? h("button", { type: "button", class: "btn small primary", disabled: saving, onclick: () => act(() => sendJson(`/api/memories/${m.id}`, { status: "approved" }, "PUT")) }, tr("记住", "Keep")) : h("button", { type: "button", class: "btn small", disabled: saving, onclick: edit }, tr("编辑", "Edit")),
    h("button", { type: "button", class: "btn small", disabled: saving, onclick: () => act(async () => {
      const r = await fetch(projectPath(`/api/memories/${m.id}`), { method: "DELETE" });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      if (editing?.id === m.id) editing = null;
    }) }, m.status === "pending" ? tr("忽略", "Dismiss") : tr("删除", "Delete")));
}

function pageHeading() {
  return h("header", { class: "page-head" }, h("div", { class: "col" }, h("h1", {}, tr("记忆与上下文", "Memory & context")), h("span", { class: "muted" }, tr("Burt 会在之后的对话中使用你保存或确认的长期记忆。当前对话的摘要会在上下文接近上限时自动生成。", "Burt uses saved and confirmed memories in future chats. The current chat is summarized automatically as it nears the context limit."))));
}

function memoryEditor() {
  const needsOwner = !editing && (scope === "agent" || scope === "group");
  const owners = needsOwner ? (scope === "agent" ? data.agents : data.groups) : [];
  if (!newDrafts.has(scope)) newDrafts.set(scope, { text: "", owner: "" });
  const draft = editing ?? newDrafts.get(scope);
  const selectedOwner = owners.find(owner => owner.id === draft.owner)?.id ?? owners[0]?.id ?? "";
  const ownerSel = needsOwner && owners.length ? h("select", { class: "input", id: "mem-owner",
    "aria-label": tr("属于", "Belongs to"), disabled: saving, onchange: event => { draft.owner = event.target.value; } },
    ...owners.map(o => h("option", { value: o.id, selected: o.id === selectedOwner }, scope === "group" ? o.name : agentText(o)))) : null;
  const input = h("textarea", { class: "input", id: "mem-text", rows: 2, maxlength: 1000, disabled: saving,
    "aria-describedby": feedback ? "mem-feedback" : null,
    "aria-invalid": feedback?.empty ? "true" : null,
    placeholder: tr("例如：提交信息用中文", "e.g. Write commit messages in Chinese"),
    oninput: event => {
      draft.text = event.target.value;
      if (feedback) {
        feedback = null;
        input.removeAttribute("aria-invalid");
        input.removeAttribute("aria-describedby");
        root().querySelector("#mem-feedback")?.remove();
      }
    },
  }, draft.text);
  const save = async event => {
    event.preventDefault();
    if (saving || (needsOwner && !ownerSel?.value)) return;
    const text = draft.text.trim();
    if (!text) {
      feedback = { empty: true, text: tr("先输入要记住的内容。", "Enter something to remember first.") };
      render();
      document.getElementById("mem-text")?.focus();
      return;
    }
    saving = true;
    feedback = null;
    render();
    try {
      const { memory } = draft.id
        ? await sendJson(`/api/memories/${draft.id}`, { text }, "PUT")
        : await sendJson("/api/memories", { scope, scopeId: ownerSel?.value ?? "", text });
      loadVersion++;
      error = "";
      data.memories = draft.id ? data.memories.map(item => item.id === memory.id ? memory : item) : [memory, ...data.memories];
      if (draft.id) editing = null;
      else draft.text = "";
      feedback = { ok: true, text: tr("记忆已保存。", "Memory saved.") };
    } catch (e) {
      feedback = { text: translateError(e.message) };
    } finally {
      saving = false;
      render();
      if (!root().hidden) document.getElementById("mem-text")?.focus({ preventScroll: true });
    }
  };
  return h("form", { class: "col gap", onsubmit: save },
    h("label", { for: "mem-text", class: "field-label" }, editing ? tr("编辑记忆", "Edit memory") : tr("记忆内容", "Memory text")), input,
    h("div", { class: "composer-mini" }, ownerSel, h("div", { class: "spacer" }),
      editing ? h("button", { type: "button", class: "btn small", disabled: saving, onclick: () => { editing = null; feedback = null; render(); } }, tr("取消", "Cancel")) : null,
      h("button", { type: "submit", class: "btn small primary", disabled: saving || (needsOwner && !owners.length) }, saving ? tr("保存中…", "Saving…") : tr("保存记忆", "Save memory"))),
    feedback ? h("p", { id: "mem-feedback", class: feedback.ok ? "small muted" : "status err", role: "status" }, feedback.text) : null,
    needsOwner && !owners.length ? h("p", { class: "muted small" }, scope === "group"
      ? tr("先创建群组，再给它添加记忆。", "Create a group to add a memory for it.")
      : tr("先添加项目智能体，再给它添加记忆。", "Add a project agent to give it a memory.")) : null);
}

function render() {
  obsidianPanel ??= obsidianMemoryPanel(async text => {
    const { memory } = await sendJson("/api/memories", { scope: "project", text });
    loadVersion++;
    data.memories = [memory, ...data.memories];
    render();
  });
  const pending = data.memories.filter((m) => m.status === "pending");
  const inScope = data.memories.filter((m) => m.status === "approved" && m.scope === scope);
  fill(root(),
    pageHeading(),
    error ? h("div", { class: "status err" }, error) : null,
    h("div", { class: "two-col" },
      h("section", { class: "main-col col" },
        pending.length ? h("div", { class: "card attn" }, h("h3", {}, formatText(tr("智能体建议记住（{0}）", "Suggested by agents ({0})"), [pending.length])), h("span", { class: "muted small" }, tr("智能体用 remember 工具提出的，需要你点头才生效。", "Proposed through the remember tool; they apply once you keep them.")), ...pending.map(memoryRow)) : null,
        h("div", { class: "card" },
          h("div", { class: "row wrap" }, h("h3", {}, tr("长期记忆", "Long-term memory")), h("div", { class: "spacer" }),
            h("div", { class: "subtabs compact", role: "group", "aria-label": tr("记忆范围", "Memory scope") }, ...SCOPES.map(([k, zh, en]) => h("button", { type: "button", class: "subtab", "aria-current": String(scope === k), "aria-pressed": String(scope === k), disabled: saving, onclick: () => { scope = k; editing = null; feedback = null; render(); root().querySelector('.subtab[aria-pressed="true"]')?.focus(); } }, `${tr(zh, en)} ${data.memories.filter((m) => m.status === "approved" && m.scope === k).length}`)))),
          memoryEditor(),
          ...(inScope.length ? inScope.map(memoryRow) : [emptyState(tr("这一类还没有记忆", "Nothing here yet"), tr("添加一条，或在对话里让 Burt 「记住……」。", "Add one, or ask Burt in chat to remember something."))])),
        obsidianPanel, shortTermCard()),
      h("aside", { class: "side-col col" }, contextCard(), usageCard())));
}

registerView("memory", { show() {
  if (!root().firstElementChild) fill(root(), pageHeading(), h("p", { class: "muted", role: "status" }, tr("加载中…", "Loading…")));
  load().catch((e) => { error = e.message; render(); }); } });
document.addEventListener("burt:lang", () => { if (!root().hidden) render(); });
