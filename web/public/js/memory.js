import { agentText } from "./agent-labels.js";
// Memory & context: what goes into each model call, today's usage, long-term memory and pending suggestions.
import { getJson, sendJson, h } from "./api.js";
import { tr, formatText } from "./i18n.js";
import { registerView } from "./views.js";
import { tokens, ago, emptyState, fill, reasonText, usd } from "./ui.js";

const root = () => document.getElementById("view-memory");
let data = { context: null, usage: [], memories: [], agents: [], groups: [] };
let scope = "project";
let error = "";

const SCOPES = [["project", "项目", "Project"], ["user", "个人", "Personal"], ["agent", "角色", "Agent"], ["group", "群组", "Group"]];
const PARTS = [["system", "系统提示", "System prompt", "var(--text)"], ["tools", "工具定义", "Tool schemas", "var(--muted)"], ["memory", "长期记忆", "Memory", "var(--accent-line)"],
  ["skills", "技能索引", "Skills index", "var(--ok)"], ["history", "对话历史", "History", "var(--warn)"], ["toolResults", "工具结果", "Tool results", "var(--danger)"]];

async function load() {
  const [c, m, a, g] = await Promise.all([getJson(`/api/context?sessionId=${encodeURIComponent(sessionId())}`), getJson("/api/memories"), getJson("/api/agents"), getJson("/api/groups")]);
  data = { summary: c.summary, spentToday: c.spentToday ?? 0, costKnown: c.costKnown, budget: c.budget ?? { dailyUsd: 0 }, context: c.context, usage: c.usage, memories: m.memories, agents: a.agents, groups: g.groups };
  render();
}

const sessionId = () => { try { return localStorage.getItem("burt-web-session") || "default"; } catch { return "default"; } };
let compacting = false;

async function compactNow() {
  compacting = true; render();
  try {
    const r = await sendJson("/api/context/compact", { sessionId: sessionId() });
    error = r.compacted ? "" : tr("对话还很短，没有需要压缩的内容。", "The conversation is still short; nothing to compact.");
  } catch (e) { error = e.message; }
  compacting = false;
  await load();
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
  await load();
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
    const text = window.prompt(tr("编辑记忆", "Edit memory"), m.text);
    if (text && text.trim() && text !== m.text) act(() => sendJson(`/api/memories/${m.id}`, { text: text.trim() }, "PUT"));
  };
  return h("div", { class: "mem-row" },
    h("div", { class: "col" }, h("span", {}, m.text), h("span", { class: "muted small" }, [owner, reasonText(m.source), ago(m.createdAt)].filter(Boolean).join(" · "))),
    h("div", { class: "spacer" }),
    m.status === "pending" ? h("button", { type: "button", class: "btn small primary", onclick: () => act(() => sendJson(`/api/memories/${m.id}`, { status: "approved" }, "PUT")) }, tr("记住", "Keep")) : h("button", { type: "button", class: "btn small", onclick: edit }, tr("编辑", "Edit")),
    h("button", { type: "button", class: "btn small", onclick: () => act(async () => { const r = await fetch(`/api/memories/${m.id}`, { method: "DELETE" }); if (!r.ok) throw new Error(`HTTP ${r.status}`); }) }, m.status === "pending" ? tr("忽略", "Dismiss") : tr("删除", "Delete")));
}

function render() {
  const pending = data.memories.filter((m) => m.status === "pending");
  const inScope = data.memories.filter((m) => m.status === "approved" && m.scope === scope);
  const owners = scope === "agent" ? data.agents : scope === "group" ? data.groups : [];
  const ownerSel = owners.length ? h("select", { class: "input", id: "mem-owner", "aria-label": tr("属于", "Belongs to") }, ...owners.map((o) => h("option", { value: o.id }, agentText(o)))) : null;
  const input = h("input", { class: "input", id: "mem-text", maxlength: 1000, "aria-label": tr("记忆内容", "Memory text"), placeholder: tr("例如：提交信息用中文，遵循 Conventional Commits", "e.g. Write commit messages in Conventional Commits style") });
  const add = () => {
    const text = input.value.trim();
    if (!text) return;
    act(() => sendJson("/api/memories", { scope, scopeId: ownerSel?.value ?? "", text }));
  };
  input.addEventListener("keydown", (e) => { if (e.key === "Enter") add(); });
  fill(root(),
    h("header", { class: "page-head" }, h("div", { class: "col" }, h("h1", {}, tr("记忆与上下文", "Memory & context")), h("span", { class: "muted" }, tr("短期记忆是当前对话，长期记忆会写进之后每次调用的系统提示。项目记忆同步到 .burt/memory/project.md，可以提交进仓库。", "Short-term memory is the current conversation; long-term memory goes into every later call. Project memory syncs to .burt/memory/project.md.")))),
    error ? h("div", { class: "status err" }, error) : null,
    h("div", { class: "two-col" },
      h("section", { class: "main-col col" },
        pending.length ? h("div", { class: "card attn" }, h("h3", {}, formatText(tr("智能体建议记住（{0}）", "Suggested by agents ({0})"), [pending.length])), h("span", { class: "muted small" }, tr("智能体用 remember 工具提出的，需要你点头才生效。", "Proposed through the remember tool; they apply once you keep them.")), ...pending.map(memoryRow)) : null,
        h("div", { class: "card" },
          h("div", { class: "row wrap" }, h("h3", {}, tr("长期记忆", "Long-term memory")), h("div", { class: "spacer" }),
            h("div", { class: "subtabs compact", role: "tablist", "aria-label": tr("记忆范围", "Memory scope") }, ...SCOPES.map(([k, zh, en]) => h("button", { type: "button", role: "tab", class: "subtab", "aria-current": String(scope === k), "aria-selected": String(scope === k), tabindex: scope === k ? "0" : "-1", onclick: () => { scope = k; render(); } }, `${tr(zh, en)} ${data.memories.filter((m) => m.status === "approved" && m.scope === k).length}`)))),
          h("div", { class: "composer-mini" }, input, ownerSel, h("button", { type: "button", class: "btn primary", onclick: add }, tr("添加", "Add"))),
          ...(inScope.length ? inScope.map(memoryRow) : [emptyState(tr("这一类还没有记忆", "Nothing here yet"), tr("添加一条，或在对话里让 Burt 「记住……」。", "Add one, or ask Burt in chat to remember something."))])),
        shortTermCard()),
      h("aside", { class: "side-col col" }, contextCard(), usageCard())));
}

registerView("memory", { show() { load().catch((e) => { error = e.message; render(); }); } });
document.addEventListener("burt:lang", () => { if (!root().hidden) render(); });
