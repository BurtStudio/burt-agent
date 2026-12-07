import { getJson, sendJson, h, projectPath } from "./api.js";
import { tr, formatText, translateError } from "./i18n.js";
import { field, emptyState, fill } from "./ui.js";
import { listenWorkspaceEvents } from "./workspace-events.js";

let active = false, metadata = null, metadataController = null, metadataTicket = 0, currentCard = null, local = null;
const conversations = new Map();
const visible = () => active && !document.hidden && !document.getElementById("view-groups")?.hidden;
const sensitiveKey = key => /token|secret|password|credential|authorization|api[_-]?key/i.test(key);
const providerName = id => ({ local: tr("本地测试渠道", "Local test channel"), telegram: "Telegram", feishu: tr("飞书", "Feishu"), wecom: "WeCom" })[id] || id;
function configLabel(key, fallback) {
  const labels = {
    botUsername: ["机器人用户名", "Bot username"], botToken: ["机器人令牌", "Bot token"], webhookSecret: ["Webhook 密钥", "Webhook secret"],
    appId: ["应用 ID", "App ID"], appSecret: ["应用密钥", "App secret"], verificationToken: ["验证令牌", "Verification token"], encryptKey: ["加密密钥", "Encrypt key"],
    corpId: ["企业 ID", "Corp ID"], agentId: ["应用 Agent ID", "Agent ID"], corpSecret: ["企业密钥", "Corp secret"], token: ["回调令牌", "Callback token"], encodingAESKey: ["回调 AES 密钥", "Encoding AES key"],
  };
  return labels[key] ? tr(...labels[key]) : fallback || key;
}
function capture(host) {
  const node = document.activeElement;
  return host.contains(node) && node.dataset.channelField ? { key: node.dataset.channelField, start: node.selectionStart, end: node.selectionEnd, direction: node.selectionDirection, scroll: node.scrollTop } : null;
}
function restore(host, state) {
  if (!state || document.hidden) return;
  const node = [...host.querySelectorAll("[data-channel-field]")].find(item => item.dataset.channelField === state.key);
  if (!node || node.disabled) return;
  node.focus({ preventScroll: true });
  if (Number.isInteger(state.start) && typeof node.setSelectionRange === "function") { try { node.setSelectionRange(state.start, state.end, state.direction); node.scrollTop = state.scroll; } catch {} }
}
async function loadMetadata() {
  if (!visible() || !currentCard?.host.isConnected || metadataController) return;
  const controller = new AbortController(), ticket = ++metadataTicket; metadataController = controller;
  try {
    const [github, catalog] = await Promise.all([getJson("/api/integrations/github", { signal: controller.signal }), getJson("/api/channels/catalog", { signal: controller.signal })]);
    if (controller.signal.aborted || ticket !== metadataTicket || !visible()) return;
    metadata = { github, channels: catalog.channels || [] }; currentCard?.paint();
  } catch (error) { if (error.name !== "AbortError" && ticket === metadataTicket && visible()) currentCard?.setError(error.message); }
  finally { if (metadataController === controller) metadataController = null; }
}
export function groupChannelCard(draft, onChange) {
  currentCard?.clearSecret();
  if (local && local.groupId !== draft.id) local.dialog.close();
  draft.rules.github ??= { enabled: false, repository: "", label: "", subject: "both", promptTemplate: "" };
  draft.rules.channel ??= { enabled: false, provider: "local", allowedSenders: [], config: {} };
  const github = draft.rules.github, channel = draft.rules.channel;
  channel.config ??= {}; channel.allowedSenders ??= [];
  for (const key of Object.keys(channel.config)) if (sensitiveKey(key)) delete channel.config[key];
  if (channel.provider !== "local") channel.enabled = false;
  const host = h("div", { class: "col gap group-integrations" });
  let composing = false, paintDeferred = false;
  host.addEventListener("compositionstart", () => { composing = true; });
  host.addEventListener("compositionend", () => { composing = false; if (paintDeferred) { paintDeferred = false; paint(); } });
  let secret = "", secretMode = "keep", secretBusy = false, status = "", error = "";
  const changed = () => onChange?.();
  const input = (key, value, callback, options = {}) => h("input", { class: "input", value, "data-channel-field": key, oninput: event => { callback(event.target.value); changed(); }, ...options });
  const choose = (key, options, value, callback) => h("select", { class: "input", "data-channel-field": key, onchange: event => { callback(event.target.value); changed(); paint(); } }, ...options.map(([id, label]) => h("option", { value: id, selected: id === value }, label)));
  async function saveSecret() {
    if (secretBusy || secretMode === "keep" || !visible()) return;
    if (secretMode === "replace" && !secret.trim()) { error = tr("请输入新的签名密钥。", "Enter a new signing secret."); paint(); return; }
    secretBusy = true; error = ""; status = "";
    const body = { secret: secretMode === "clear" ? null : secret };
    const request = sendJson("/api/integrations/github", body, "PUT");
    secret = ""; body.secret = null; secretMode = "keep"; clearSecret(); paint();
    try {
      const result = await request;
      if (metadata && typeof result.secretConfigured === "boolean") metadata.github = result;
      status = tr("签名密钥设置已保存。", "Signing secret settings saved.");
      if (visible()) await loadMetadata();
    } catch (failure) { error = failure.message; }
    finally { secretBusy = false; if (host.isConnected && visible()) paint(); }
  }
  function clearSecret() { secret = ""; const node = host.querySelector('[data-channel-field="hook-secret"]'); if (node) node.value = ""; }
  function paint() {
    if (composing) { paintDeferred = true; return; }
    const focus = capture(host), selected = metadata?.channels.find(item => item.id === channel.provider);
    const secretInput = h("input", { class: "input", type: "password", autocomplete: "new-password", disabled: secretBusy || !metadata, "data-channel-field": "hook-secret", oninput: event => { secret = event.target.value; } }); secretInput.value = secret;
    fill(host,
      h("div", { class: "card github-trigger-card" }, h("h3", {}, tr("GitHub 标签触发", "GitHub label trigger")),
        h("label", { class: "check" }, h("input", { type: "checkbox", checked: github.enabled, "data-channel-field": "github-enabled", onchange: event => { github.enabled = event.target.checked; changed(); paint(); } }), tr("启用标签触发", "Enable label trigger")),
        h("p", { class: "small muted" }, tr("仅允许内置成员和主持人讨论事件文本，不读取本机文件或使用工具、记忆和插件。结果只生成评论草稿。", "Built-in members and leaders discuss event text only, without local files, tools, memory or plugins. Results are comment drafts only.")),
        github.enabled ? h("div", { class: "col gap" },
          field(tr("仓库（owner/repo）", "Repository (owner/repo)"), input("github-repository", github.repository, value => { github.repository = value; }, { placeholder: "owner/repo", maxlength: 200 })),
          field(tr("匹配标签", "Matching label"), input("github-label", github.label, value => { github.label = value; }, { placeholder: "agent:review", maxlength: 100 })),
          field(tr("事件对象", "Event subject"), choose("github-subject", [["issue", "Issue"], ["pr", "PR"], ["both", tr("PR 和 Issue", "PR and issues")]], github.subject, value => { github.subject = value; })),
          field(tr("任务模板", "Task template"), h("textarea", { class: "input", rows: 3, maxlength: 4000, value: github.promptTemplate, "data-channel-field": "github-template", oninput: event => { github.promptTemplate = event.target.value; changed(); } })),
          h("span", { class: "small muted" }, tr("可用变量", "Available variables"), ": ", h("code", {}, "{{title}}, {{body}}, {{url}}, {{repository}}, {{number}}, {{label}}"))) : null,
        h("span", { class: "small muted" }, tr("Webhook 接收地址", "Webhook receiver URL")), h("code", { class: "integration-url" }, new URL(projectPath("/api/hooks/github"), location.origin).href),
        h("div", { class: "col gap github-secret" }, h("b", {}, tr("全局 Webhook 签名密钥", "Global webhook signing secret")),
          h("span", { class: "small muted" }, !metadata ? tr("加载中…", "Loading…") : metadata.github.secretConfigured ? tr("已配置；旧值不会显示。", "Configured; the saved value is never shown.") : tr("尚未配置签名密钥", "No signing secret configured")),
          h("div", { class: "col gap", role: "radiogroup", "aria-label": tr("签名密钥更新方式", "Signing secret update") }, ...[["keep", tr("保留已保存的密钥", "Keep the saved secret")], ["replace", tr("替换签名密钥", "Replace signing secret")], ["clear", tr("清空签名密钥", "Clear signing secret")]].map(([mode, label]) => h("label", { class: "check" }, h("input", { type: "radio", name: "github-secret-mode", disabled: secretBusy || !metadata, checked: secretMode === mode, "data-channel-field": "secret-" + mode, onchange: () => { clearSecret(); secretMode = mode; paint(); } }), label))),
          secretMode === "replace" ? field(tr("新的签名密钥", "New signing secret"), secretInput) : null,
          secretMode === "clear" ? h("span", { class: "small muted" }, tr("保存后将清空全局签名密钥。", "Saving will clear the global signing secret.")) : null,
          h("button", { type: "button", class: "btn", disabled: secretBusy || !metadata || secretMode === "keep", onclick: saveSecret }, tr("保存密钥设置", "Save secret settings")),
          h("span", { class: "small muted" }, tr("密钥单独保存，不随群组保存。保存请求发出后输入值会立即清除。", "The secret is saved separately from the group. Its input is cleared as soon as the save request is sent.")))),
      h("div", { class: "card channel-config-card" }, h("h3", {}, tr("接入聊天渠道", "Chat channels")),
        h("span", { class: "pill" }, tr("网页 · 已开启", "Web · Enabled")),
        field(tr("渠道", "Channel"), choose("channel-provider", ["local", "telegram", "feishu", "wecom"].map(id => [id, providerName(id)]), channel.provider, value => { channel.provider = value; channel.enabled = false; channel.config = {}; })),
        channel.provider === "local" ? h("label", { class: "check" }, h("input", { type: "checkbox", checked: channel.enabled, "data-channel-field": "channel-enabled", onchange: event => { channel.enabled = event.target.checked; changed(); paint(); } }), tr("启用本地测试渠道", "Enable local test channel"))
          : h("span", { class: "small muted" }, tr("需要配置后才可用；本版本仅保存公开配置和转换格式，不连接真实平台。", "Configuration required before use. This version only saves public configuration and converts formats; it does not connect to live platforms.")),
        field(tr("允许的发送者 ID（每行一个）", "Allowed sender IDs (one per line)"), h("textarea", { class: "input mono", rows: 3, value: channel.allowedSenders.join("\n"), "data-channel-field": "allowed-senders", oninput: event => { channel.allowedSenders = [...new Set(event.target.value.split(/\r?\n/).map(value => value.trim()).filter(Boolean))]; changed(); } })),
        ...(selected?.fields || []).map(item => item.secret || sensitiveKey(item.key)
          ? h("span", { class: "small muted channel-secret-requirement" }, formatText(tr("配置要求：{0}（本版本不接收密钥）", "Required: {0} (this version does not accept secrets)"), [configLabel(item.key, item.label)]))
          : field(configLabel(item.key, item.label), input("channel-config-" + item.key, channel.config[item.key] || "", value => { channel.config[item.key] = value; }))),
        h("span", { class: "small muted" }, tr("渠道与触发规则使用上方的群组保存按钮。测试前请先保存设置。", "Save channel and trigger rules with the group button above. Save settings before testing.")),
        channel.provider === "local" ? h("button", { type: "button", class: "btn", disabled: !draft.id || !channel.enabled, "data-local-group": draft.id || "", onclick: event => openLocal(draft.id, event.currentTarget) }, tr("打开本地测试窗口", "Open local test window")) : null),
      status ? h("div", { class: "status ok", role: "status" }, status) : null, error ? h("div", { class: "status err", role: "status" }, error) : null);
    restore(host, focus);
  }
  currentCard = { host, paint, clearSecret, setError(value) { error = value; if (host.isConnected) paint(); } };
  paint(); queueMicrotask(() => { if (!metadata) void loadMetadata(); }); return host;
}

function localVisible(state) { return local === state && state.dialog.open && visible(); }
function stopLocalReads(state = local) { if (!state) return; clearTimeout(state.timer); state.controller?.abort(); state.controller = null; state.ticket++; }
function scheduleLocal(state = local) {
  if (!state || !localVisible(state)) return;
  state.again = true;
  if (state.controller || state.timer) return;
  state.timer = setTimeout(() => { state.timer = null; void loadLocal(state); }, 100);
}
async function loadLocal(state) {
  if (!localVisible(state) || state.controller) return;
  const controller = new AbortController(), ticket = ++state.ticket; state.controller = controller; state.again = false;
  try {
    let result;
    for (;;) {
      const after = state.after;
      result = await getJson(`/api/channels/local/groups/${encodeURIComponent(state.groupId)}/messages?after=${after}`, { signal: controller.signal });
      if (!localVisible(state) || controller.signal.aborted || ticket !== state.ticket) return;
      if (!Array.isArray(result.messages) || !Array.isArray(result.pending) || result.messages.some(message => message.groupId !== state.groupId || !Number.isSafeInteger(message.seq))) throw Error(tr("本地渠道响应无效。", "Invalid local channel response."));
      for (const message of result.messages) state.messages.set(message.seq, message);
      state.hasOlder ||= result.hasOlder === true;
      const next = Number.isSafeInteger(result.nextAfter) ? result.nextAfter : Math.max(after, ...result.messages.map(message => message.seq));
      if (result.hasMore && (next <= after || !result.messages.length)) throw Error(tr("本地消息分页未前进。", "Local message pagination did not advance."));
      state.after = Math.max(after, next);
      if (!result.hasMore) break;
    }
    state.pending = result.pending; state.error = "";
    const open = new Set(state.pending.map(request => request.id));
    for (const id of state.draft.replies.keys()) if (!open.has(id)) state.draft.replies.delete(id);
    renderLocal(state);
  } catch (error) { if (error.name !== "AbortError" && localVisible(state) && ticket === state.ticket) { state.error = error.message; renderLocal(state); } }
  finally { if (state.controller === controller) { state.controller = null; if (state.again) scheduleLocal(state); } }
}
function sender(state) {
  const id = state.draft.senderId.trim();
  if (!id) throw Error(tr("请填写模拟发送者 ID。", "Enter a simulated sender ID."));
  return id;
}
async function sendLocal(state) {
  if (!localVisible(state) || state.busy.has("message")) return;
  const text = state.draft.text;
  try {
    const senderId = sender(state);
    if (!text.trim()) throw Error(tr("请输入本地测试消息。", "Enter a local test message."));
    state.busy.add("message"); state.error = ""; updateComposer(state);
    const result = await sendJson(`/api/channels/local/groups/${encodeURIComponent(state.groupId)}/messages`, { senderId, text });
    if (state.draft.text === text) { state.draft.text = ""; state.message.value = ""; }
    state.status = formatText(tr("已创建群组任务 {0}", "Created group task {0}"), [result.taskId]);
  } catch (error) { state.error = error.message; }
  finally { state.busy.delete("message"); if (localVisible(state)) { updateComposer(state); renderLocal(state); scheduleLocal(state); } }
}
async function replyLocal(state, request, decision) {
  if (!localVisible(state) || state.busy.has(request.id)) return;
  try {
    const body = { senderId: sender(state), requestId: request.id, decision };
    if (decision === "allow" && request.kind === "agent-input") {
      body.text = state.draft.replies.get(request.id) || "";
      if (!body.text.trim() || body.text.length > 8000) throw Error(tr("请填写 1–8,000 个字符的回复。", "Enter a reply of 1–8,000 characters."));
    }
    state.busy.add(request.id); state.error = ""; renderPending(state);
    await sendJson(`/api/channels/local/groups/${encodeURIComponent(state.groupId)}/replies`, body);
    state.draft.replies.delete(request.id); state.pending = state.pending.filter(item => item.id !== request.id); state.status = tr("本地确认已处理，仅适用于这一条请求。", "Local approval processed for this request only.");
  } catch (error) { state.error = error.message; }
  finally { state.busy.delete(request.id); if (localVisible(state)) { renderLocal(state); scheduleLocal(state); } }
}
function updateComposer(state) { state.send.disabled = state.busy.has("message"); }
function renderPending(state) {
  if (state.composing && state.pending.some(request => request.id === state.composing)) { state.deferred = true; return; }
  const focus = capture(state.pendingHost);
  state.pendingHost.replaceChildren(...state.pending.map((request, index) => h("article", { class: "card channel-approval", "data-request-id": request.id },
    h("b", {}, request.agentName || request.agentId || "Burt"), h("span", { class: "mono small" }, request.toolName || ""), h("div", { class: "msg-text small" }, translateError(request.summary)),
    request.kind === "agent-input" ? field(tr("回复内容", "Your reply"), h("textarea", { class: "input", rows: 3, maxlength: 8000, required: true, disabled: state.busy.has(request.id), value: state.draft.replies.get(request.id) || "", "data-channel-field": "reply-" + request.id,
      oninput: event => state.draft.replies.set(request.id, event.target.value), oncompositionstart: () => { state.composing = request.id; }, oncompositionend: event => { if (state.pending.some(item => item.id === request.id)) state.draft.replies.set(request.id, event.target.value); state.composing = null; if (state.deferred) { state.deferred = false; renderPending(state); } } })) : null,
    request.kind === "agent-auth" ? h("div", { class: "col gap" }, h("span", { class: "small" }, tr("请在智能体设置中更新认证头，再重新检查。不要在回复中填写密码或令牌。", "Update authentication headers in the agent settings, then recheck. Do not put passwords or tokens in a reply.")), h("a", { class: "btn", href: `#agents/${encodeURIComponent(request.agentId)}` }, tr("配置智能体认证", "Configure agent authentication"))) : null,
    h("div", { class: "row wrap" }, h("button", { type: "button", class: `btn${index === 0 ? " primary" : ""}`, disabled: state.busy.has(request.id), "data-channel-field": "allow-" + request.id, onclick: () => replyLocal(state, request, "allow") }, request.kind === "agent-auth" ? tr("重新检查授权", "Recheck authorization") : request.kind === "agent-input" ? tr("发送回复", "Send reply") : tr("允许一次", "Allow once")),
      h("button", { type: "button", class: "btn danger", disabled: state.busy.has(request.id), "data-channel-field": "deny-" + request.id, onclick: () => replyLocal(state, request, "deny") }, tr("拒绝", "Deny"))),
    h("span", { class: "small muted" }, tr("此回复仅适用于当前这一条请求，发送者由服务端核对白名单。", "This reply applies only to this request. The server checks the sender against the allowlist.")),
    request.runId ? h("a", { href: `#runs/${request.runId}`, class: "small" }, tr("查看运行记录", "View run record")) : null)));
  restore(state.pendingHost, focus);
}
function localMessageText(message) {
  if (message.kind === "system" && message.senderId === "Burt") {
    if (message.text === "Approval request settled" && message.requestId && message.runId) return tr("确认请求已结束", "Approval request settled");
    const task = /^Task queued: ([A-Za-z0-9][A-Za-z0-9-]{0,100})$/.exec(message.text);
    if (task) return formatText(tr("任务已排队：{0}", "Task queued: {0}"), [task[1]]);
  }
  if (message.kind === "user" && message.requestId && message.runId) {
    if (message.text === "Approved once") return tr("已允许一次", "Approved once");
    if (message.text === "Denied") return tr("已拒绝", "Denied");
  }
  return message.text;
}
function renderLocal(state) {
  if (!state.dialog.open) return;
  const top = state.log.scrollTop, pinned = state.log.scrollHeight - top - state.log.clientHeight < 48;
  state.log.replaceChildren(...[...state.messages.values()].sort((a, b) => a.seq - b.seq).map(message => h("article", { class: "channel-message", "data-message-seq": message.seq, "data-message-kind": message.kind },
    h("div", { class: "row small muted" }, h("b", {}, message.senderId), h("span", {}, new Date(message.createdAt).toLocaleTimeString(document.documentElement.lang))), h("div", { class: "msg-text" }, localMessageText(message)),
    message.runId ? h("a", { class: "small", href: `#runs/${message.runId}` }, tr("查看运行记录", "View run record")) : null)));
  state.log.scrollTop = pinned ? state.log.scrollHeight : top;
  fill(state.notice, state.hasOlder ? h("p", { class: "small muted" }, tr("更早的本地消息未显示。", "Earlier local messages are not shown.")) : null, state.error ? h("div", { class: "status err", role: "status" }, state.error) : state.status ? h("div", { class: "status ok", role: "status" }, state.status) : null);
  renderPending(state); updateComposer(state);
}
function openLocal(groupId, trigger) {
  if (!groupId || !visible()) return;
  local?.dialog.close();
  const draft = conversations.get(groupId) || { senderId: "", text: "", replies: new Map() }; conversations.set(groupId, draft);
  const dialog = h("dialog", { class: "local-channel-dialog", "aria-label": tr("本地测试渠道", "Local test channel") });
  const state = { groupId, dialog, draft, messages: new Map(), pending: [], after: 0, ticket: 0, controller: null, timer: null, again: false, composing: null, deferred: false, busy: new Set(), error: "", status: "" };
  state.log = h("div", { class: "channel-log", tabindex: "0", "aria-label": tr("本地消息记录", "Local message history") }); state.pendingHost = h("div", { class: "col gap channel-pending" }); state.notice = h("div");
  state.message = h("textarea", { class: "input", rows: 3, maxlength: 8000, value: draft.text, oninput: event => { draft.text = event.target.value; } });
  state.send = h("button", { type: "button", class: "btn", onclick: () => sendLocal(state) }, tr("发送本地测试消息", "Send local test message"));
  dialog.append(h("div", { class: "row wrap" }, h("h2", {}, tr("本地测试渠道", "Local test channel")), h("span", { class: "spacer" }), h("button", { type: "button", class: "btn", autofocus: true, onclick: () => dialog.close() }, tr("关闭", "Close"))),
    h("p", { class: "small muted" }, tr("这是本地模拟窗口。消息将启动群组任务，不会发送到外部平台。", "This is a local simulation. Messages start group tasks and are not sent to external platforms.")),
    field(tr("模拟发送者 ID", "Simulated sender ID"), h("input", { class: "input mono", value: draft.senderId, maxlength: 128, autocomplete: "off", oninput: event => { draft.senderId = event.target.value; } })),
    h("span", { class: "small muted" }, tr("模拟 ID 用于测试；只有白名单中的发送者可以发起任务或答复确认。", "The simulated ID is for testing. Only allowlisted senders can start tasks or answer approvals.")),
    state.log, state.notice, state.pendingHost, field(tr("消息", "Message"), state.message), state.send);
  dialog.addEventListener("keydown", event => {
    if (event.key !== "Tab") return;
    const nodes = [...dialog.querySelectorAll('button:not(:disabled),a[href],input:not(:disabled),textarea:not(:disabled),[tabindex="0"]')].filter(node => node.getClientRects().length);
    if (!nodes.length) return;
    if (event.shiftKey && document.activeElement === nodes[0]) { event.preventDefault(); nodes.at(-1).focus(); }
    else if (!event.shiftKey && document.activeElement === nodes.at(-1)) { event.preventDefault(); nodes[0].focus(); }
  });
  dialog.addEventListener("close", () => { stopLocalReads(state); if (local === state) local = null; dialog.remove(); if (visible() && trigger?.isConnected) trigger.focus(); }, { once: true });
  local = state; document.body.append(dialog); dialog.showModal(); void loadLocal(state);
}
export function integrationLifecycle(action) {
  if (action === "show") { active = true; if (!metadata) queueMicrotask(loadMetadata); }
  if (action === "hide" || action === "pause") {
    if (action === "hide") active = false;
    metadataController?.abort(); metadataController = null; metadataTicket++; stopLocalReads(); currentCard?.clearSecret();
    if (action === "hide") local?.dialog.close();
  }
}
listenWorkspaceEvents(event => {
  if (event.type === "pause") { integrationLifecycle("pause"); return; }
  if (!visible()) return;
  if (event.type === "resync" || event.reason === "integrations") { metadata = null; void loadMetadata(); scheduleLocal(); return; }
  if (["channels", "permission", "run"].includes(event.reason)) scheduleLocal();
});
document.addEventListener("burt:lang", () => { if (visible()) currentCard?.paint(); });
