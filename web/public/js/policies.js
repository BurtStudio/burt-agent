import { agentText } from "./agent-labels.js";
// Settings → Sandbox & permissions: ordered rule table, editing, and a tester that explains a decision.
import { getJson, sendJson, h } from "./api.js";
import { tr, formatText } from "./i18n.js";
import { registerSettingsTab } from "./settings.js";
import { fill, reasonText } from "./ui.js";

const panel = () => document.getElementById("policies-panel");
const BASE_TOOLS = ["*", "file_read", "grep", "glob", "file_write", "file_edit", "bash", "web_fetch", "remember", "use_skill", "review_comment", "preview_check", "plugins"];
/** Never make a saved or temporarily unavailable tool look like a wildcard. */
export function ruleTools(rules, pluginTools = []) {
  return [...new Set([...BASE_TOOLS, ...rules.map(r => r.tool), ...pluginTools.filter(t => typeof t === "string" && !t.endsWith("*"))].filter(t => typeof t === "string" && t))];
}
let TOOLS = BASE_TOOLS;
const ACTIONS = [["allow", "允许", "Allow"], ["ask", "询问", "Ask"], ["deny", "拒绝", "Deny"]];
let rules = [];
let saved = "";
let agents = [];
let configRules = 0;
let status = null;
let test = { tool: "bash", value: "git push origin main", agentId: "burt", result: null };

const dirty = () => JSON.stringify(rules) !== saved;

let sbx = null;
let docker = null;
let sbxStatus = null;

async function load() {
  const [r, a, s, pl] = await Promise.all([getJson("/api/rules"), getJson("/api/agents"), getJson("/api/sandbox"), getJson("/api/plugins").catch(() => ({ status: {} }))]);
  // Plugin tools can be targeted by rules too (enabled plugins only).
  TOOLS = ruleTools(r.rules, Object.values(pl.status ?? {}).flatMap((x) => x.tools ?? []));
  rules = r.rules.map(({ position, ...x }) => x); saved = JSON.stringify(rules); configRules = r.configRules; agents = a.agents;
  sbx = s.policy; docker = s.docker;
  render();
}

async function saveSandbox() {
  try { const r = await sendJson("/api/sandbox", { policy: sbx }, "PUT"); sbx = r.policy; docker = r.docker; sbxStatus = { ok: true, text: tr("沙箱设置已保存，下一次工具调用就生效。", "Sandbox saved. Applies from the next tool call.") }; }
  catch (e) { sbxStatus = { ok: false, text: e.message }; }
  render();
}

function sandboxCards() {
  if (!sbx) return [];
  const opt = (on, title, hint, onclick, disabled) => h("button", { type: "button", class: "src-opt", role: "radio", "aria-checked": String(on), disabled, onclick }, h("b", {}, title), h("span", { class: "muted small" }, hint));
  const num = (key, label, unit, step) => { const i = h("input", { class: "input mono", type: "number", step, value: sbx[key] }); i.addEventListener("input", () => { sbx[key] = Number(i.value); }); return h("label", { class: "field" }, h("span", { class: "field-label" }, label), h("div", { class: "row" }, i, h("span", { class: "muted small nowrap" }, unit))); };
  const check = (key, label) => { const c = h("input", { type: "checkbox" }); c.checked = sbx.checkpoints[key]; c.addEventListener("change", () => { sbx.checkpoints[key] = c.checked; }); return h("label", { class: "check" }, c, label); };
  const dom = h("input", { class: "input mono", "aria-label": tr("允许的域名", "Allowed domain"), placeholder: "example.com" });
  const addDom = () => { const v = dom.value.trim().toLowerCase(); if (v && !sbx.domains.includes(v)) { sbx.domains.push(v); render(); } };
  dom.addEventListener("keydown", (e) => { if (e.key === "Enter") addDom(); });
  const image = h("input", { class: "input mono", value: sbx.image }); image.addEventListener("input", () => { sbx.image = image.value.trim(); });
  return [
    h("div", { class: "grid-2" },
      h("div", { class: "card" }, h("h3", {}, tr("执行环境", "Where commands run")),
        h("div", { class: "src-grid" },
          opt(sbx.mode === "container", tr("隔离容器（推荐）", "Isolated container (recommended)"), docker ? formatText(tr("非 root，只挂载工作副本，命令跑不出容器 · Docker {0}", "Non-root, only the working copy is mounted · Docker {0}"), [docker]) : tr("本机没有检测到 Docker，暂时不能选", "Docker was not found on this machine"), () => { sbx.mode = "container"; render(); }, !docker),
          opt(sbx.mode === "host", tr("本机进程", "Local process"), tr("最快，但命令拥有服务账号的权限；环境变量里的密钥会被去掉", "Fastest, but commands have the service account's access; secrets are removed from the environment"), () => { sbx.mode = "host"; render(); })),
        sbx.mode === "container" ? h("label", { class: "field" }, h("span", { class: "field-label" }, tr("容器镜像", "Container image")), image, h("span", { class: "muted small" }, tr("默认与中央批准的 Node 版本一致。", "Defaults to the centrally approved Node version."))) : null),
      h("div", { class: "card" }, h("h3", {}, tr("网络", "Network")),
        h("div", { class: "src-grid" },
          opt(sbx.network === "allowlist", tr("仅允许白名单域名", "Allowlisted domains only"), tr("只对 web_fetch 工具生效", "Applies only to the web_fetch tool"), () => { sbx.network = "allowlist"; render(); }),
          opt(sbx.network === "off", tr("完全禁用", "Off"), "", () => { sbx.network = "off"; render(); }),
          opt(sbx.network === "open", tr("不限制", "Unrestricted"), "", () => { sbx.network = "open"; render(); })),
        sbx.network === "allowlist" ? h("div", { class: "row wrap" }, ...sbx.domains.map((d, i) => h("span", { class: "chip mono" }, d, h("button", { type: "button", class: "chip-x", "aria-label": formatText(tr("移除 {0}", "Remove {0}"), [d]), onclick: () => { sbx.domains.splice(i, 1); render(); } }, "×")))) : null,
        sbx.network === "allowlist" ? h("div", { class: "composer-mini" }, dom, h("button", { type: "button", class: "btn", onclick: addDom }, tr("+ 域名", "+ Domain"))) : null,
        h("span", { class: "muted small" }, sbx.mode === "container" ? tr("web_fetch 按这里的规则放行；容器里的命令在「完全禁用」时没有网络，其他情况下可以联网。", "web_fetch follows these rules; in the container, commands have no network when Off and can connect otherwise.") : tr("web_fetch 按这里的规则放行。本机进程模式下终端命令的网络管不住，需要的话请用隔离容器。", "web_fetch follows these rules. In local-process mode shell commands can still reach the network; use the container for that.")))),
    h("div", { class: "grid-2" },
      h("div", { class: "card" }, h("h3", {}, tr("资源上限", "Limits")),
        h("div", { class: "grid-2 tight" }, num("commandSeconds", tr("单命令", "Per command"), tr("秒", "s"), 5), num("cpus", "CPU", tr("核（容器）", "cores (container)"), 0.5), num("memoryMb", tr("内存", "Memory"), tr("MB（容器）", "MB (container)"), 256))),
      h("div", { class: "card" }, h("h3", {}, tr("自动检查点", "Automatic checkpoints")),
        h("span", { class: "muted small" }, tr("只在任务的独立工作副本里提交，可以在「记录」里回退到任意检查点。", "Committed only in a task's own working copy; roll back to any of them from Runs.")),
        check("beforeWrite", tr("每次写文件前", "Before every file write")), check("afterGroupTurn", tr("群组里每位成员做完后", "After each group member's turn")), check("beforeCommand", tr("每条终端命令前", "Before every shell command")))),
    sbxStatus ? h("div", { class: `status ${sbxStatus.ok ? "ok" : "err"}` }, sbxStatus.text) : null,
    h("div", { class: "row" }, h("div", { class: "spacer" }), h("button", { type: "button", class: "btn primary", onclick: saveSandbox }, tr("保存沙箱设置", "Save sandbox settings"))),
  ];
}

async function save() {
  try {
    const r = await sendJson("/api/rules", { rules }, "PUT");
    rules = r.rules.map(({ position, ...x }) => x); saved = JSON.stringify(rules);
    status = { ok: true, text: tr("规则已保存，下一次工具调用就生效。", "Saved. Applies from the next tool call.") };
  } catch (e) { status = { ok: false, text: e.message }; }
  render();
}

function inputFor(tool, value) {
  if (tool === "bash") return { command: value };
  if (tool === "web_fetch") return { url: value };
  if (["grep", "glob"].includes(tool)) return { pattern: value };
  return { file_path: value };
}

async function resetDefaults() {
  if (!window.confirm(tr("用内置的默认规则替换当前全部规则？", "Replace all rules with the shipped defaults?"))) return;
  try {
    const r = await sendJson("/api/rules/reset", {});
    rules = r.rules.map(({ position, ...x }) => x); saved = JSON.stringify(rules);
    status = { ok: true, text: tr("已恢复默认规则", "Defaults restored") };
  } catch (e) { status = { ok: false, text: e.message }; }
  render();
}

async function runTest() {
  try { test.result = await sendJson("/api/rules/test", { tool: test.tool, agentId: test.agentId, input: inputFor(test.tool, test.value) }); }
  catch (e) { test.result = { behavior: "error", reason: e.message }; }
  render();
}

function move(i, d) {
  const j = i + d;
  if (j < 0 || j >= rules.length) return;
  [rules[i], rules[j]] = [rules[j], rules[i]];
  render();
}

function row(r, i) {
  const labels = { tool: tr("工具", "Tool"), scope: tr("智能体", "Agent"), action: tr("动作", "Action"), pattern: tr("匹配模式", "Pattern"), reason: tr("原因", "Reason") };
  const cell = (key, input) => h("td", {}, h("span", { class: "settings-rule-caption", "aria-hidden": "true" }, labels[key]), input);
  const sel = (opts, value, key, cls = "") => {
    const s = h("select", { class: `input ${cls}`, "aria-label": labels[key] }, ...opts.map(([v, l]) => h("option", { value: v, selected: v === value }, l)));
    s.addEventListener("change", () => { r[key] = s.value; render(); });
    return s;
  };
  const text = (key, ph, cls = "") => {
    const reason = key === "reason";
    const t = h(reason ? "textarea" : "input", { class: `input ${cls}`, rows: reason ? 1 : undefined, style: reason ? "resize:none;overflow:hidden" : undefined, value: reason ? reasonText(r[key]) : r[key], placeholder: ph, "aria-label": labels[key] });
    const fit = () => { if (reason) { t.style.height = "auto"; t.style.height = `${t.scrollHeight}px`; } };
    t.addEventListener("input", () => { r[key] = t.value; fit(); const b = document.getElementById("rules-save"); if (b) b.disabled = !dirty(); });
    if (reason) requestAnimationFrame(fit);
    return t;
  };
  const hit = test.result?.ruleId === r.id;
  return h("tr", { class: hit ? "hit" : "" },
    h("td", { class: "mono muted" }, String(i + 1)),
    cell("tool", sel(TOOLS.map((t) => [t, t === "*" ? tr("任意工具", "Any tool") : t]), r.tool, "tool", "mono")),
    cell("pattern", text("pattern", tr("全部", "All"), "mono")),
    cell("scope", sel([["*", tr("所有智能体", "All agents")], ...agents.map((a) => [a.id, agentText(a, "name")])], r.scope, "scope")),
    cell("action", sel(ACTIONS.map(([v, zh, en]) => [v, tr(zh, en)]), r.action, "action", `act-${r.action}`)),
    cell("reason", text("reason", tr("原因（显示给你）", "Reason (shown to you)"))),
    h("td", { class: "nowrap" },
      h("button", { type: "button", class: "icon-btn", "aria-label": tr("上移", "Move up"), disabled: i === 0, onclick: () => move(i, -1) }, "↑"),
      h("button", { type: "button", class: "icon-btn", "aria-label": tr("下移", "Move down"), disabled: i === rules.length - 1, onclick: () => move(i, 1) }, "↓"),
      h("button", { type: "button", class: "icon-btn", "aria-label": tr("删除", "Delete"), onclick: () => { rules.splice(i, 1); render(); } }, "×")));
}

function render() {
  const p = panel();
  if (!p) return;
  const tSel = h("select", { class: "input mono", "aria-label": tr("工具", "Tool") }, ...TOOLS.filter((t) => t !== "*").map((t) => h("option", { value: t, selected: t === test.tool }, t)));
  tSel.addEventListener("change", () => { test.tool = tSel.value; });
  const aSel = h("select", { class: "input", "aria-label": tr("智能体", "Agent") }, ...agents.map((a) => h("option", { value: a.id, selected: a.id === test.agentId }, agentText(a, "name"))));
  aSel.addEventListener("change", () => { test.agentId = aSel.value; });
  const tVal = h("input", { class: "input mono", value: test.value, "aria-label": tr("输入", "Input") });
  tVal.addEventListener("input", () => { test.value = tVal.value; });
  tVal.addEventListener("keydown", (e) => { if (e.key === "Enter") runTest(); });
  const res = test.result;
  const behaviorLabels = { allow: tr("允许", "Allow"), ask: tr("询问", "Ask"), deny: tr("拒绝", "Deny") };
  const resText = !res ? null : res.behavior === "error" ? res.reason
    : `${(behaviorLabels[res.behavior] ?? res.behavior)} — ${res.ruleId ? formatText(tr("命中第 {0} 条", "matched rule {0}"), [rules.findIndex((r) => r.id === res.ruleId) + 1]) : res.fromConfig ? tr("命中配置文件里的规则", "matched a rule from the config file") : res.source === "session" ? tr("本次会话已允许过", "allowed earlier this session") : tr("没有命中规则，默认询问", "no rule matched; asks by default")}${res.reason ? ` · ${reasonText(res.reason)}` : ""}`;
  fill(p,
    h("div", { class: "settings-jump" },
      ...[["settings-permission-rules", tr("权限规则", "Permission rules")], ["settings-rule-test", tr("试一下", "Try it")], ...(sbx ? [["settings-sandbox", tr("沙箱设置", "Sandbox settings")]] : [])].map(([id, title]) =>
        h("button", { type: "button", class: "btn small", onclick: () => { const group = document.getElementById(id); group.scrollIntoView({ block: "start" }); group.focus({ preventScroll: true }); } }, title))),
    h("div", { class: "card", id: "settings-permission-rules", tabindex: -1 },
      h("div", { class: "row wrap" }, h("h3", {}, tr("权限规则", "Permission rules")), h("div", { class: "spacer" }),
        h("button", { type: "button", class: "btn", onclick: () => { rules.push({ id: "", tool: "bash", pattern: "", scope: "*", action: "ask", reason: "" }); render(); } }, tr("添加规则", "Add rule")),
        h("button", { type: "button", class: "btn", onclick: resetDefaults }, tr("恢复默认", "Restore defaults")),
        h("button", { type: "button", class: "btn", disabled: !dirty(), onclick: () => { rules = JSON.parse(saved); status = null; render(); } }, tr("撤销修改", "Revert")),
        h("button", { type: "button", class: "btn primary", id: "rules-save", disabled: !dirty(), onclick: save }, tr("保存", "Save"))),
      h("span", { class: "muted small" }, tr("「匹配」留空表示该工具的所有调用；多个模式用逗号分隔，支持 * 通配。拒绝规则永远优先，其次是本次会话里你点过的「都允许」，再按顺序取第一条匹配的规则；都不匹配就询问。只读智能体另外禁止一切写操作。", "Empty pattern = every call of that tool; separate patterns with commas, * is a wildcard. Deny rules always win; then anything you allowed for this session; then the first matching rule from the top. No match means ask. Read-only agents additionally can't write.")
        + (configRules ? formatText(tr(" 配置文件里另有 {0} 条规则排在这些前面。", " {0} rules from the config file come first."), [configRules]) : "")),
      status ? h("div", { class: `status ${status.ok ? "ok" : "err"}` }, status.text) : null,
      h("div", { class: "table-wrap settings-permission-table" }, h("table", { class: "rules" },
        h("thead", {}, h("tr", {}, h("th", {}, "#"), h("th", {}, tr("工具", "Tool")), h("th", {}, tr("匹配", "Pattern")), h("th", {}, tr("适用", "Applies to")), h("th", {}, tr("动作", "Action")), h("th", {}, tr("原因", "Reason")), h("th", {}))),
        h("tbody", {}, ...rules.map(row))))),
    h("div", { class: "card", id: "settings-rule-test", tabindex: -1 },
      h("h3", {}, tr("试一下", "Try it")),
      h("span", { class: "muted small" }, tr("看看某个操作会被怎么处理（按已保存的规则）。", "See how an action would be handled (uses saved rules).")),
      h("div", { class: "composer-mini" }, aSel, tSel, tVal, h("button", { type: "button", class: "btn primary", onclick: runTest }, tr("检查", "Check"))),
      resText ? h("div", { class: `status ${res.behavior === "allow" ? "ok" : res.behavior === "ask" ? "" : "err"}` }, resText) : null),
    sbx ? h("div", { class: "settings-stack", id: "settings-sandbox", tabindex: -1 }, ...sandboxCards()) : null,
    h("div", { class: "card note" },
      h("h3", {}, tr("外部智能体不受这些规则约束", "External agents are not governed by these rules")),
      h("span", { class: "muted small" }, tr("OpenClaw、Hermes 这类外部智能体用它们自己的工具执行，Burt 管不到。所以它们只能通过任务运行：每个任务在独立的工作副本和分支里进行，合并回你的分支之前一定要你确认。", "OpenClaw, Hermes and other external agents use their own tools, which Burt can't govern. They only run through tasks: each task works in its own copy and branch, and nothing merges back without your OK."))));
}

registerSettingsTab("policies", () => {
  if (saved && dirty()) { render(); return; }
  load().catch((e) => { status = { ok: false, text: e.message }; render(); });
});
document.addEventListener("burt:lang", () => render());
