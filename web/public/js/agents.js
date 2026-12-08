import { agentText } from "./agent-labels.js";
// Agents library: built-in roles, custom roles and external agents (HTTP / CLI).
import { getJson, sendJson, h, projectPath } from "./api.js";
import { tr, formatText, translateError } from "./i18n.js";
import { registerView } from "./views.js";
import { providerName } from "./providers.js";
import { agentAvatar, codexLogo, field, fill } from "./ui.js";
import { updateAgentSections } from "./local-agents.js";

const root = () => document.getElementById("view-agents");
let agents = [];
let providers = [];
let selectedId = null;
let draft = null;
let draftBaseline = "";
const drafts = new Map();
let newRoleTemplate = null;
let status = null;
let health = {};
let kind = "all";
let codexAvailable = false;
let agentProject = null;
let roleProjects = [];
let a2aMode = "keep", a2aRows = [{ name: "", value: "" }], saving = false;
let active = false, loadController = null, loadSequence = 0, checkController = null, checkSequence = 0;
const visible = () => active && !document.hidden && root() && !root().hidden;
function cancelCheck() { checkController?.abort(); checkController = null; checkSequence++; for (const [id, result] of Object.entries(health)) if (result.pending) delete health[id]; }
function pause() { loadController?.abort(); loadController = null; loadSequence++; cancelCheck(); }
const kindOf = (a) => (a.builtin ? "builtin" : a.adapter === "builtin" ? "custom" : "external");
const matchesKind = (agent) => kind === "all" || kindOf(agent) === kind;

function visibleSelection(preferred = selectedId) {
  if (preferred === "" && draft?.id === "" && matchesKind(draft)) return "";
  const roles = agents.filter(matchesKind);
  return (roles.find(agent => agent.id === preferred) ?? roles[0])?.id ?? null;
}

function revealRole(agent) {
  if (!matchesKind(agent)) kind = kindOf(agent);
}

const TOOLS = [
  ["file_read", "读文件", "Read files"], ["grep", "搜索内容", "Search"], ["glob", "列文件", "List files"], ["file_write", "写文件", "Write files"],
  ["file_edit", "改文件", "Edit files"], ["bash", "终端命令", "Shell"], ["web_fetch", "网页", "Web"], ["remember", "长期记忆", "Memory"], ["use_skill", "技能", "Skills"], ["review_comment", "评审意见", "Review comments"], ["plugins", "插件工具", "Plugin tools"], ["preview_check", "界面自查", "Preview check"],
];
const PERMS = [["readonly", "只读", "Read-only", "不能改任何东西", "Cannot change anything"], ["confirm", "写操作需确认", "Ask before writes", "改文件、执行命令前问你", "Asks before editing or running"], ["auto", "自动", "Automatic", "不询问（拒绝规则仍生效）", "No prompts (deny rules still apply)"]];
const ADAPTERS = [["builtin", "内置运行时", "Built-in"], ["http", "HTTP · OpenAI 兼容", "HTTP · OpenAI-compatible"], ["cli", "CLI · 命令行", "CLI · command"], ["a2a", "A2A · JSON-RPC 1.0", "A2A · JSON-RPC 1.0"], ["local", "本机连接", "Local connection"]];
const templates = () => [
  { name: "OpenClaw", role: tr("规划与浏览", "Planning & browsing"), icon: "openclaw", adapter: "http", endpoint: "http://127.0.0.1:18789/v1", model: "openclaw/default", tools: [], permission: "confirm", prompt: tr("你是 OpenClaw。按请求给出计划或答案。", "You are OpenClaw. Answer with a plan or result."), color: "#F2DCD2" },
  { name: "Hermes", role: tr("主持与记忆", "Lead & memory"), icon: "hermes", adapter: "cli", endpoint: "hermes chat --query-file - --quiet --oneshot --source burt", tools: [], permission: "confirm", prompt: tr("你是 Hermes。", "You are Hermes."), color: "#DDE7D6" },
];

function addConnection(template) {
  if (!agentProject) { startNew(template); return; }
  const source = template.icon;
  const existing = agents.find(agent => agent.adapter === "local" && agent.endpoint === source);
  if (existing) { revealRole(existing); select(existing.id); return; }
  startNew({ ...template, adapter: "local", endpoint: source, model: "" });
}

async function load(keep) {
  if (!visible()) return;
  loadController?.abort(); const controller = new AbortController(); loadController = controller;
  const ticket = ++loadSequence;
  try {
    const [a, p] = await Promise.all([getJson("/api/agents", { signal: controller.signal }), getJson("/api/providers", { signal: controller.signal }).catch(() => ({ providers: [] }))]);
    if (controller.signal.aborted || ticket !== loadSequence || !visible()) return;
    agents = a.agents; providers = p.providers.filter(x => x.configured);
    select(visibleSelection(keep ?? selectedId), true);
  } catch (e) { if (e.name !== "AbortError" && ticket === loadSequence && visible()) { status = { ok: false, text: e.message }; render(); } }
}

const editable = agent => ({ previewCheck: false, previewFixRounds: 2, previewEntry: "", previewDesign: "", ...structuredClone(agent) });
function rememberDraft() {
  if (!draft) return;
  if (JSON.stringify(draft) !== draftBaseline || !draft.id) drafts.set(draft.id, draft);
  else drafts.delete(draft.id);
}

function select(id, keepStatus) {
  if (!keepStatus) { loadController?.abort(); loadSequence++; }
  if (id !== selectedId) { cancelCheck(); clearA2aDraft(); }
  rememberDraft();
  selectedId = id;
  const a = agents.find((x) => x.id === id);
  const saved = a ? editable(a) : null;
  draftBaseline = JSON.stringify(saved);
  draft = drafts.get(id) ?? saved;
  if (!keepStatus) status = null;
  render();
}

function startNew(tpl) {
  loadController?.abort(); loadSequence++; cancelCheck(); clearA2aDraft();
  rememberDraft();
  const template = tpl?.icon ?? null;
  const previous = template === newRoleTemplate ? drafts.get("") : null;
  newRoleTemplate = template;
  selectedId = "";
  draft = previous ?? { id: "", name: tpl?.name ?? tr("新角色", "New role"), role: tpl?.role ?? "", prompt: tpl?.prompt ?? "", adapter: tpl?.adapter ?? "builtin", endpoint: tpl?.endpoint ?? "", providerId: "", model: tpl?.model ?? "",
    tools: tpl?.tools ?? ["file_read", "grep", "glob"], permission: tpl?.permission ?? "confirm", maxTurns: 25, maxTokens: 400000, color: tpl?.color ?? "#E7E5E4", icon: tpl?.icon ?? "", builtin: false, enabled: true, previewCheck: false, previewFixRounds: 2, previewEntry: "", previewDesign: "" };
  draftBaseline = JSON.stringify(draft);
  status = tpl && tpl.adapter !== "local" ? { ok: true, text: tr("模板已填好：确认地址或命令后保存。端口与命令是常见默认值，请以你本机实际配置为准。", "Template filled in. Check the endpoint/command (common defaults) before saving.") } : null;
  revealRole(draft);
  render();
}

async function save() {
  if (saving || !draft) return;
  const source = draft, sourceId = source.id;
  const sent = JSON.stringify(source);
  let body;
  try {
    body = { ...source }; delete body.id; delete body.builtin; delete body.createdAt; delete body.a2aAuth; delete body.a2aHeaders; delete body.brand;
    if (source.adapter === "a2a") {
      const headers = a2aHeadersForSave();
      if (headers !== undefined) body.a2aHeaders = headers;
    }
    saving = true; cancelCheck();
    const request = sourceId ? sendJson(`/api/agents/${encodeURIComponent(sourceId)}`, body, "PUT") : sendJson("/api/agents", body);
    // sendJson has serialized the payload before its first await. Remove local
    // secret references and password input values immediately after dispatch.
    if (body.a2aHeaders) { for (const key of Object.keys(body.a2aHeaders)) body.a2aHeaders[key] = ""; delete body.a2aHeaders; }
    clearA2aDraft(); if (visible()) renderDetail();
    const result = await request;
    const savedRole = result.agent;
    const index = agents.findIndex(agent => agent.id === savedRole.id);
    if (index === -1) agents.push(savedRole);
    else agents[index] = savedRole;
    delete health[result.agent.id];
    if (drafts.get(sourceId) === source) drafts.delete(sourceId);
    const updatedAfterSave = JSON.stringify(source) !== sent;
    if (updatedAfterSave) { source.id = result.agent.id; drafts.set(source.id, source); }
    if (draft === source) {
      selectedId = result.agent.id;
      revealRole(savedRole);
      const saved = editable(result.agent);
      draft = updatedAfterSave ? source : saved;
      draftBaseline = JSON.stringify(saved);
      status = { ok: true, text: tr("已保存", "Saved") };
      if (visible()) {
        render();
        await load(result.agent.id);
      }
    } else if (visible()) {
      render();
    }
  } catch (e) { if (draft === source && visible()) { status = { ok: false, text: e.message }; renderDetail(); } }
  finally { saving = false; if (visible()) renderDetail(); }
}

async function remove() {
  if (!window.confirm(formatText(tr("删除「{0}」？", "Delete \"{0}\"?"), [agentText(draft, "name")]))) return;
  const id = draft.id;
  try {
    const r = await fetch(projectPath(`/api/agents/${id}`), { method: "DELETE" });
    if (!r.ok) throw new Error((await r.json()).error);
    drafts.delete(id);
    if (selectedId === id) { selectedId = null; draft = null; }
    if (visible()) await load();
  }
  catch (e) { status = { ok: false, text: e.message }; render(); }
}

function exportAgent(d) {
  const { createdAt, builtin, a2aAuth, a2aHeaders, brand, ...cfg } = d;
  const blob = new Blob([JSON.stringify({ kind: "burt-agent", version: 1, agent: cfg }, null, 2)], { type: "application/json" });
  const a = h("a", { href: URL.createObjectURL(blob), download: `agent-${d.id}.json` });
  document.body.append(a); a.click(); a.remove();
}

async function check() {
  const id = draft?.id;
  if (!id || saving || !visible()) return;
  const saved = agents.find(agent => agent.id === id);
  if (draft.adapter === "a2a" && (saved?.adapter !== "a2a" || draft.endpoint !== saved.endpoint || a2aMode !== "keep")) {
    status = { ok: false, text: tr("请先保存 A2A 设置，再检查连接。", "Save A2A settings before checking the connection.") }; renderDetail(); return;
  }
  if ((draft.adapter === "local" || saved?.adapter === "local") && (saved?.adapter !== draft.adapter || saved.endpoint !== draft.endpoint)) {
    status = { ok: false, text: tr("请先保存，再检查本机连接。", "Save before checking the local connection.") }; renderDetail(); return;
  }
  cancelCheck(); const controller = new AbortController(); checkController = controller; const ticket = ++checkSequence;
  health[id] = { pending: true }; renderDetail();
  try {
    const response = await fetch(projectPath(`/api/agents/${encodeURIComponent(id)}/health`), { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}", signal: controller.signal });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw Error(translateError(result.error || `HTTP ${response.status}`));
    if (ticket !== checkSequence || controller.signal.aborted) return;
    health[id] = { ok: result.ok === true, detail: typeof result.detail === "string" ? result.detail : "", card: result.card };
  } catch (e) { if (e.name !== "AbortError" && ticket === checkSequence) health[id] = { ok: false, detail: e.message }; }
  finally { if (checkController === controller) checkController = null; if (ticket === checkSequence && draft?.id === id && visible()) renderDetail(); }
}

function clearA2aDraft() {
  for (const row of a2aRows) row.value = "";
  a2aRows = [{ name: "", value: "" }]; a2aMode = "keep";
  for (const input of root()?.querySelectorAll('input[data-a2a-secret]') || []) input.value = "";
}
function a2aHeadersForSave() {
  if (a2aMode === "keep") return undefined;
  if (a2aMode === "clear") return {};
  const headers = Object.create(null), seen = new Set();
  if (!a2aRows.length || a2aRows.length > 8) throw Error(tr("认证头最多 8 项。", "Use at most 8 authentication headers."));
  for (const row of a2aRows) {
    const name = row.name.trim();
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) || !row.value.trim() || /[\r\n]/.test(row.value)) throw Error(tr("每项认证头都需要有效名称和非空值，值不能包含换行。", "Each header needs a valid name and a nonempty value without line breaks."));
    if (seen.has(name.toLowerCase())) throw Error(tr("认证头名称不能重复（不区分大小写）。", "Header names must be unique, ignoring case."));
    seen.add(name.toLowerCase()); headers[name] = row.value;
  }
  return headers;
}
function a2aAuthFields(d) {
  const names = Array.isArray(d.a2aAuth?.headerNames) ? d.a2aAuth.headerNames.filter(name => typeof name === "string") : [];
  const choose = mode => { for (const row of a2aRows) row.value = ""; a2aRows = [{ name: "", value: "" }]; a2aMode = mode; renderDetail(); document.getElementById(`a2a-auth-${mode}`)?.focus(); };
  const options = [["keep", tr("保留已保存的认证头", "Keep saved authentication headers")], ["replace", tr("替换整组认证头", "Replace all authentication headers")], ["clear", tr("清空已保存的认证头", "Clear saved authentication headers")]];
  return h("div", { class: "card a2a-auth-card" }, h("h3", {}, tr("A2A 认证头", "A2A authentication headers")),
    h("span", { class: "small muted a2a-saved-headers" }, d.a2aAuth?.configured ? formatText(tr("已配置：{0}。旧值不会显示。", "Configured: {0}. Saved values are never shown."), [names.join(", ") || tr("认证头", "Authentication headers")]) : tr("尚未保存认证头", "No authentication headers saved")),
    h("div", { class: "col gap", role: "radiogroup", "aria-label": tr("认证头更新方式", "Authentication header update") }, ...options.map(([mode, label]) => h("label", { class: "check" }, h("input", { id: `a2a-auth-${mode}`, type: "radio", name: "a2a-auth-mode", checked: a2aMode === mode, onchange: () => choose(mode) }), label))),
    a2aMode === "replace" ? h("div", { class: "col gap a2a-header-rows" },
      h("span", { class: "small muted" }, tr("保存时会替换全部旧头；请填写完整的一组。最多 8 项。", "Saving replaces every saved header. Enter the complete set, up to 8 headers.")),
      ...a2aRows.map((row, index) => {
        const secret = h("input", { class: "input", type: "password", autocomplete: "new-password", "data-a2a-secret": String(index), oninput: event => { row.value = event.target.value; } });
        secret.value = row.value;
        return h("div", { class: "a2a-header-row col gap" }, field(tr("头名称", "Header name"), h("input", { class: "input mono", value: row.name, autocomplete: "off", spellcheck: "false", oninput: event => { row.name = event.target.value; } })),
          field(tr("头值", "Header value"), secret), h("button", { type: "button", class: "btn small", disabled: a2aRows.length === 1, onclick: () => { row.value = ""; a2aRows.splice(index, 1); renderDetail(); } }, tr("移除此头", "Remove header")));
      }),
      h("button", { type: "button", class: "btn", disabled: a2aRows.length >= 8, onclick: () => { a2aRows.push({ name: "", value: "" }); renderDetail(); } }, tr("添加认证头", "Add authentication header"))) : null,
    a2aMode === "clear" ? h("span", { class: "small status warn" }, tr("保存后将删除全部已保存认证头。", "Saving will remove all saved authentication headers.")) : null);
}
function a2aCardDetails(card) {
  if (!card || typeof card !== "object") return null;
  const text = value => typeof value === "string" ? value : "";
  const skills = Array.isArray(card.skills) ? card.skills.filter(skill => skill && typeof skill === "object") : [];
  return h("div", { class: "card a2a-card-details" }, h("h3", {}, tr("远端智能体信息", "Remote agent details")),
    h("b", {}, text(card.name)), h("p", { class: "msg-text small" }, text(card.description)),
    h("div", { class: "row wrap small" }, h("span", {}, formatText(tr("版本：{0}", "Version: {0}"), [text(card.version) || "—"])), h("span", {}, formatText(tr("协议：{0}", "Protocol: {0}"), [text(card.protocolVersion) || "—"]))),
    h("span", { class: "small" }, card.streaming === true ? tr("能力：支持流式响应", "Capability: streaming responses") : tr("能力：非流式响应", "Capability: non-streaming responses")),
    h("h3", {}, tr("远端技能", "Remote skills")), skills.length ? h("ul", { class: "col gap" }, ...skills.map(skill => h("li", {}, h("b", {}, text(skill.name) || text(skill.id)), h("p", { class: "small msg-text" }, text(skill.description))))) : h("span", { class: "small muted" }, tr("未公布技能", "No skills advertised")));
}

function renderDetail() {
  const d = draft;
  const box = document.getElementById("agent-detail");
  box.hidden = !d;
  if (!d) { box.replaceChildren(); return; }
  const bind = (k, f = (v) => v) => (e) => { d[k] = f(e.target.value); };
  const h0 = health[d.id];
  const providerSel = h("select", { class: "input" }, h("option", { value: "", selected: !d.providerId }, tr("跟随默认模型", "Use the default model")), ...providers.map((p) => h("option", { value: p.id, selected: p.id === d.providerId }, providerName(p))));
  providerSel.addEventListener("change", (e) => { d.providerId = e.target.value; });
  const iconSel = h("select", { class: "input" }, ...[["", tr("自动识别", "Detect automatically")], ["burt", "Burt"], ["openclaw", "OpenClaw"], ["hermes", "Hermes"], ["codex", "Codex"], ["claude-code", "Claude Code"]].map(([v, l]) => h("option", { value: v, selected: v === d.icon }, l)));
  iconSel.addEventListener("change", (e) => { d.icon = e.target.value; delete d.brand; render(); });
  const connectionChoices = ADAPTERS.filter(([v]) => v !== "local" || agentProject || d.adapter === "local");
  const changeAdapter = v => {
    if (d.adapter === v) return;
    cancelCheck(); clearA2aDraft(); delete d.brand;
    if (d.adapter === "local") d.endpoint = "";
    if (v === "local") {
      d.endpoint = d.icon === "hermes" ? "hermes" : "openclaw";
      d.providerId = "";
      d.model = "";
    }
    d.adapter = v;
    renderDetail();
    document.getElementById("agent-connection-type")?.focus({ preventScroll: true });
  };
  const previewSettings = d.adapter === "builtin" ? h("div", { class: "card agent-preview-settings" },
    h("label", { class: "check" }, h("input", { id: "agent-preview-check", type: "checkbox", checked: d.previewCheck === true, "aria-describedby": "agent-preview-hint", onchange: event => { d.previewCheck = event.target.checked; renderDetail(); document.getElementById("agent-preview-check")?.focus(); } }), tr("改完界面后自查", "Check UI after changes")),
    h("span", { class: "muted small", id: "agent-preview-hint" }, tr("仅检查当前任务工作副本中的 HTML 页面；找不到可检查入口时，自查受阻，任务不会标为成功。", "Checks HTML in the current task working copy. If no entry can be checked, the check is blocked and the task cannot pass.")),
    field(tr("最多修复轮数", "Maximum repair rounds"), h("input", { class: "input", type: "number", min: 0, max: 5, step: 1, disabled: !d.previewCheck, value: d.previewFixRounds ?? 2, "aria-describedby": "agent-preview-rounds-hint", oninput: event => { d.previewFixRounds = event.target.value === "" ? 2 : Number(event.target.value); } })),
    h("span", { class: "muted small", id: "agent-preview-rounds-hint" }, tr("0–5 轮。设为 0 仍会自查，但不会自动修复。", "0–5 rounds. Zero still runs the check, without automatic repairs.")),
    field(tr("HTML 入口（可选）", "HTML entry (optional)"), h("input", { class: "input mono", disabled: !d.previewCheck, value: d.previewEntry || "", placeholder: "index.html", "aria-describedby": "agent-preview-entry-hint", oninput: bind("previewEntry") })),
    h("span", { class: "muted small", id: "agent-preview-entry-hint" }, tr("相对于当前任务工作副本。留空依次查找 index.html、public/index.html、web/public/index.html。", "Relative to the current task working copy. Leave empty to try index.html, public/index.html, then web/public/index.html.")),
    field(tr("设计稿路径（可选）", "Design path (optional)"), h("input", { class: "input mono", disabled: !d.previewCheck, value: d.previewDesign || "", placeholder: "design/page.html", "aria-describedby": "agent-preview-design-hint", oninput: bind("previewDesign") })),
    h("span", { class: "muted small", id: "agent-preview-design-hint" }, tr("当前任务工作副本中的 HTML 或图片相对路径。", "Relative path to an HTML design or image in the current task working copy."))) : null;
  fill(box,
    h("div", { class: "detail-head" }, agentAvatar(d, 44), h("div", { class: "col" }, h("h2", {}, agentText(d, "name") || "—"), h("span", { class: "muted small" }, d.brand?.label || (d.builtin ? tr("内置", "Built-in") : d.adapter === "builtin" ? tr("自定义 · 基于内置运行时", "Custom · built-in runtime") : tr("外部智能体", "External agent")))),
      h("div", { class: "spacer" }), d.id ? h("button", { type: "button", class: "btn", onclick: check, disabled: saving || h0?.pending }, h0?.pending ? tr("检查中…", "Checking…") : tr("检查连接", "Check")) : null),
    h0 && !h0.pending ? h("div", { class: `status ${h0.ok ? "ok" : "err"}` }, h0.ok && /^\d+ models$/.test(h0.detail) ? formatText(tr("{0} 个模型", "{0} models"), [h0.detail.split(" ")[0]]) : translateError(h0.detail)) : null,
    d.adapter === "a2a" && h0?.ok ? a2aCardDetails(h0.card) : null,
    status ? h("div", { class: `status ${status.ok ? "ok" : "err"}` }, status.text) : null,
    h("div", { class: "card" },
      h("div", { class: "grid-2 tight" }, field(tr("名称", "Name"), h("input", { class: "input", value: agentText(d, "name"), oninput: bind("name") })), field(tr("职责（一句话）", "Role"), h("input", { class: "input", value: agentText(d, "role"), oninput: bind("role") }))),
      field(tr("接入方式", "Connection"), h("select", { class: "input", id: "agent-connection-type", onchange: event => changeAdapter(event.target.value) },
        ...connectionChoices.map(([v, zh, en]) => h("option", { value: v, selected: d.adapter === v, disabled: d.builtin && v !== "builtin" }, tr(zh, en))))),
      d.adapter === "local" ? h("div", { class: "col gap" }, field(tr("本机智能体", "Local agent"), h("select", { class: "input", id: "agent-local-source", onchange: event => {
        cancelCheck(); delete health[d.id]; delete d.brand;
        d.endpoint = event.target.value;
        d.icon = d.endpoint;
        renderDetail();
        document.getElementById("agent-local-source")?.focus({ preventScroll: true });
      } },
        h("option", { value: "openclaw", selected: d.endpoint === "openclaw" }, "OpenClaw"),
        h("option", { value: "hermes", selected: d.endpoint === "hermes" }, "Hermes")),
        tr("复用本机连接。保存后可在此项目的任务和群组中使用。智能体使用自身的权限设置。", "Uses your local connection. Save to use this agent in this project's Tasks and Groups. The agent uses its own permission settings.")),
        h("a", { href: "/#local-agents/setup", target: "_top", class: "small" }, tr("管理本机连接", "Manage local connections"))) : null,
      d.adapter === "http" ? field(tr("接口地址（OpenAI 兼容）", "Endpoint (OpenAI-compatible)"), h("input", { class: "input mono", value: d.endpoint, placeholder: "http://127.0.0.1:8080/v1", oninput: bind("endpoint") }), tr("外部智能体通过它自己的工具工作，Burt 的权限规则管不到它；需要的话在「密钥来源」里引用一个已配置的服务商的密钥。", "External agents use their own tools; Burt's rules don't govern them.")) : null,
      d.adapter === "a2a" ? field(tr("Agent Card 地址或基础 URL", "Agent Card URL or base URL"), h("input", { class: "input mono", value: d.endpoint, placeholder: "https://agent.example/.well-known/agent-card.json", oninput: bind("endpoint") }), tr("仅支持 A2A 1.0 JSON-RPC 和文本。远端智能体不能调用 Burt 工具，远端权限由对方独立管理。", "Supports A2A 1.0 JSON-RPC and text only. Remote agents cannot call Burt tools; remote permissions are managed independently.")) : null,
      d.adapter === "a2a" ? h('p', { class:'muted small', 'data-a2a-network-note':true }, tr('Burt 服务端会按你填写的地址发请求，可以访问本机或内网。认证头只允许 HTTPS（回环 HTTP 除外）；云元数据字面地址和已知主机名被拦截，未进行 DNS 解析校验。', 'Burt sends requests from its server to the address you enter, including local or private networks. Authentication requires HTTPS except on loopback HTTP. Literal metadata addresses and known hostnames are blocked; DNS resolution is not checked.')) : null,
      d.adapter === "cli" ? field(tr("启动命令", "Command"), h("input", { class: "input mono", value: d.endpoint, placeholder: "hermes --oneshot", oninput: bind("endpoint") }), tr("任务从标准输入传入，标准输出作为回复；在任务的独立工作副本里运行。", "The task goes to stdin; stdout is the reply. Runs in the task's own working copy.")) : null,
      (d.adapter === "builtin" || d.adapter === "http") ? h("div", { class: "grid-2 tight" }, field(d.adapter === "http" ? tr("密钥来源", "Key from") : tr("模型来源", "Model from"), providerSel), field(tr("模型（可选）", "Model (optional)"), h("input", { class: "input mono", value: d.model, placeholder: tr("留空用服务商默认", "Provider default"), oninput: bind("model") }))) : null,
      d.adapter !== "builtin" ? field(tr("Harness 标志", "Harness logo"), iconSel) : null),
    d.adapter !== "cli" ? h("div", { class: "card" }, field(tr("职责说明（系统提示）", "Instructions"), h("textarea", { class: "input", rows: 5, value: agentText(d, "prompt"), placeholder: d.id === "burt" ? tr("留空则使用 Burt 默认的编码助手提示词", "Leave empty to use Burt's default coding prompt") : tr("这个角色负责什么、怎么做、输出什么格式", "What this role does, how, and in what format"), oninput: bind("prompt") }))) : null,
    d.adapter === "builtin" ? h("div", { class: "card" },
      h("h3", {}, tr("可用工具", "Tools")),
      h("div", { class: "chip-grid" }, ...TOOLS.map(([id, zh, en]) => h("button", { type: "button", class: "tool-chip", "aria-pressed": String(d.tools.includes(id)), onclick: () => { d.tools = d.tools.includes(id) ? d.tools.filter((t) => t !== id) : [...d.tools, id]; render(); } }, d.tools.includes(id) ? "✓ " : "", tr(zh, en)))),
      h("h3", {}, tr("执行权限", "Permission")),
      h("div", { class: "src-grid" }, ...PERMS.map(([v, zh, en, hz, he]) => h("button", { type: "button", class: "src-opt", role: "radio", "aria-checked": String(d.permission === v), onclick: () => { d.permission = v; render(); } }, h("b", {}, tr(zh, en)), h("span", { class: "muted small" }, tr(hz, he))))),
      h("div", { class: "grid-2 tight" }, field(tr("单次最多轮数", "Max turns"), h("input", { class: "input", type: "number", min: 1, max: 100, value: d.maxTurns, oninput: bind("maxTurns", Number) })), field(tr("单次 token 上限", "Token budget"), h("input", { class: "input", type: "number", min: 1000, value: d.maxTokens, oninput: bind("maxTokens", Number) })))) : null,
    previewSettings,
    d.adapter === "a2a" ? a2aAuthFields(d) : null,
    h("div", { class: "detail-foot" },
      h("label", { class: "check" }, (() => { const c = h("input", { type: "checkbox" }); c.checked = d.enabled; c.addEventListener("change", () => { d.enabled = c.checked; }); return c; })(), tr("启用", "Enabled")),
      h("div", { class: "spacer" }),
      d.id && !(d.builtin && d.id === "burt") ? h("button", { type: "button", class: "btn danger", onclick: remove }, tr("删除", "Delete")) : null,
      d.id ? h("button", { type: "button", class: "btn", onclick: () => exportAgent(d) }, tr("导出配置", "Export")) : null,
      h("button", { type: "button", class: "btn primary", disabled: saving, onclick: save }, saving ? tr("保存中…", "Saving…") : tr("保存", "Save"))));
}

function adaptersCard() {
  const rows = [["OpenClaw", tr("HTTP · OpenAI 兼容网关", "HTTP · OpenAI-compatible gateway"), tr("可用", "Available")], ["Hermes", tr("CLI · 标准输入输出", "CLI · stdio"), tr("可用", "Available")],
    [tr("任意 OpenAI 兼容服务", "Any OpenAI-compatible service"), "HTTP", tr("可用", "Available")], ["MCP", tr("MCP 服务器", "MCP server"), tr("计划中", "Planned")], ["A2A", "A2A 1.0 · JSON-RPC", tr("可用", "Available")],
    [tr("社区适配器", "Community adapters"), tr("npm 包", "npm packages"), tr("需要版本审批", "Version approval required")]];
  return h("div", { class: "card", id: "agent-adapters" }, h("h3", {}, tr("接入方式", "Ways to connect")),
    h("span", { class: "muted small" }, tr("外部智能体可通过 HTTP、命令行或 A2A 接入任务。A2A 只传文本；远端权限独立，不调用 Burt 工具。", "External agents can join tasks over HTTP, a command line or A2A. A2A exchanges text only; remote permissions are independent and Burt tools are unavailable.")),
    h("table", { class: "rules agent-adapters" }, h("tbody", {}, ...rows.map(([n, how, st]) => h("tr", {}, h("td", {}, h("b", {}, n)), h("td", { class: "muted" }, how), h("td", {}, h("span", { class: `spill ${st === tr("可用", "Available") ? "ok" : "muted"}` }, st)))))));
}

function render() {
  if (!document.getElementById("agent-grid")) {
    root().replaceChildren(
      h("header", { class: "agent-hub-head" }, h("h1", {}, tr("智能体", "Agents")),
        h("div", { id: "project-agent-sections", hidden: true })),
      h("div", { class: "row wrap agent-head-actions" },
        h("button", { type: "button", class: "btn", onclick: () => addConnection(templates()[0]) }, tr("添加 OpenClaw", "Add OpenClaw")),
        h("button", { type: "button", class: "btn", onclick: () => addConnection(templates()[1]) }, tr("添加 Hermes", "Add Hermes")),
        h("button", { type: "button", class: "btn primary", onclick: () => startNew() }, tr("新建角色", "New role"))),
      h("div", { class: "two-col" }, h("section", { class: "main-col" }, h("div", { class: "subtabs compact", role: "tablist", id: "agent-kinds" }), h("div", { class: "agent-grid", id: "agent-grid" }), adaptersCard()), h("aside", { class: "side-col wide", id: "agent-detail" })));
  }
  updateAgentSections(document.getElementById("project-agent-sections"), "project", agentProject, roleProjects);
  const includeCodex = k => codexAvailable && (k === "all" || k === "external");
  const count = k => agents.filter(a => k === "all" || kindOf(a) === k).length + Number(includeCodex(k));
  const showCustom = kind === "all" || kind === "custom";
  document.getElementById("agent-adapters").hidden = kind !== "all" && kind !== "external";
  document.getElementById("agent-kinds").replaceChildren(...[["all", "全部", "All"], ["builtin", "内置", "Built-in"], ["external", "外部", "External"], ["custom", "自定义", "Custom"]].map(([k, zh, en]) =>
    h("button", { type: "button", role: "tab", class: "subtab", "aria-current": String(kind === k), "aria-selected": String(kind === k), tabindex: kind === k ? "0" : "-1", onclick: () => {
      if (kind === k) return;
      kind = k;
      const next = visibleSelection();
      if (next === selectedId) render();
      else select(next);
      document.querySelector('#agent-kinds [aria-selected="true"]')?.focus({ preventScroll: true });
    } }, `${tr(zh, en)} · ${count(k)}`)));
  const codex = includeCodex(kind) ? h("a", { id: "agent-codex", class: "agent-card codex-entry", href: "#agents/codex" },
    h("div", { class: "row" }, codexLogo(40), h("div", { class: "col" }, h("b", {}, "Codex"), h("span", { class: "muted small" }, "OpenAI"))),
    h("span", { class: "small" }, tr("打开 Codex 聊天", "Open Codex chats"))) : null;
  const createCustom = h("button", { type: "button", class: "agent-card dashed", onclick: () => startNew() },
    h("b", {}, tr("+ 新建自定义角色", "+ New custom role")), h("span", { class: "muted small" }, tr("基于内置运行时，写一段职责说明即可", "Built-in runtime plus your instructions")));
  document.getElementById("agent-grid").replaceChildren(...(codex ? [codex] : []), ...agents.filter(matchesKind).map((a) => h("button", { type: "button", class: "agent-card", "aria-pressed": String(a.id === selectedId), onclick: () => select(a.id) },
    h("div", { class: "row" }, agentAvatar(a, 40), h("div", { class: "col" }, h("b", {}, agentText(a, "name")), a.brand?.label ? h("span", { class: "muted small ellipsis", title: a.brand.label }, a.brand.label) : null),
      h("div", { class: "spacer" }), h("span", { class: `dot ${a.enabled ? "on" : ""}` })),
    h("span", { class: "small" }, agentText(a, "role") || "—"),
    h("div", { class: "row wrap" }, h("span", { class: "pill" }, tr(...(ADAPTERS.find((x) => x[0] === a.adapter) ?? ADAPTERS[0]).slice(1))),
      a.adapter === "local" ? null : h("span", { class: "pill" }, a.adapter === "a2a" ? tr("远端权限", "Remote permissions") : tr(...(PERMS.find((x) => x[0] === a.permission) ?? PERMS[1]).slice(1, 3))))),
  ), ...(showCustom ? [createCustom] : []));
  renderDetail();
}

registerView("agents", { show(sub) { active = true; if (sub) kind = "all"; void load(sub || undefined); }, hide() { rememberDraft(); active = false; pause(); clearA2aDraft(); } });
document.addEventListener("keydown", event => {
  if (!visible() || !draft || event.defaultPrevented || !(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "s") return;
  event.preventDefault();
  void save();
});
window.addEventListener("message", event => {
  if (event.origin !== location.origin || event.source !== window.parent || !window.frameElement || event.data?.type !== "burt:projects") return;
  roleProjects = event.data.localAgents ? event.data.projects : [];
  agentProject = roleProjects.find(item => item.id === event.data.selected) || null;
  const slot = document.getElementById("project-agent-sections");
  if (slot) updateAgentSections(slot, "project", agentProject, roleProjects);
  const available = event.data.codex === true;
  if (available === codexAvailable) return;
  codexAvailable = available;
  if (visible()) render();
});
document.addEventListener("visibilitychange", () => { if (document.hidden) pause(); else if (active) { if (draft) render(); else void load(selectedId); } });
document.addEventListener("burt:lang", () => { const r = root(); if (r) r.replaceChildren(); });
