// Pending approvals: request-time facts, shared SSE, and explicit grant scope.
import { getJson, sendJson, h, icon, ICONS } from "./api.js";
import { tr, formatText, translateError } from "./i18n.js";
import { registerView } from "./views.js";
import { ago, emptyState, fill, reasonText, agentAvatar } from "./ui.js";
import { agentText } from "./agent-labels.js";
import { approvalFacts } from "./approval-data.js";
import { listenWorkspaceEvents } from "./workspace-events.js";

const root = () => document.getElementById("view-inbox");
let pending = [], agents = {}, error = "", loaded = false, timer, controller, generation = 0;
const sending = new Set();
const replyDrafts = new Map();
let commentDrafts = [], draftCount = 0, draftNotice = "", composingDraft = null;
const commentEdits = new Map(), reviewing = new Set();
let composingRequest = null, renderDeferred = false;
const visible = () => !document.hidden && root() && !root().hidden;

export function updateBadge(n) {
  for (const btn of document.querySelectorAll(".inbox-btn, .mobile-nav-inbox")) {
    let badge = btn.querySelector(".badge");
    if (!badge) { badge = h("span", { class: "badge", "aria-hidden": "true" }); btn.append(badge); }
    badge.hidden = n === 0; badge.textContent = String(n);
    const label = btn.querySelector(".mobile-nav-label")?.textContent || tr("待确认", "Inbox");
    btn.setAttribute("aria-label", label + (n ? ` (${n})` : ""));
  }
}
function pause() { clearTimeout(timer); controller?.abort(); generation++; }
async function load() {
  if (!visible()) return;
  controller?.abort(); controller = new AbortController(); const ticket = ++generation;
  try {
    const [inbox, roster] = await Promise.all([getJson("/api/inbox", { signal: controller.signal }), Object.keys(agents).length ? Promise.resolve(null) : getJson("/api/agents", { signal: controller.signal })]);
    if (ticket !== generation || !visible()) return;
    if (roster) agents = Object.fromEntries(roster.agents.map(agent => [agent.id, agent]));
    pending = [...inbox.pending].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id)); loaded = true;
    commentDrafts = Array.isArray(inbox.drafts) ? inbox.drafts.filter(item => item.status === "draft" || item.status === "approved") : [];
    draftCount = Number.isSafeInteger(inbox.draftCount) && inbox.draftCount >= 0 ? inbox.draftCount : 0;
    const editable = new Set(commentDrafts.filter(item => item.status === "draft").map(item => item.id));
    for (const id of commentEdits.keys()) if (!editable.has(id)) commentEdits.delete(id);
    const open = new Set(pending.filter(request => request.kind === "agent-input").map(request => request.id));
    for (const id of replyDrafts.keys()) if (!open.has(id)) replyDrafts.delete(id);
    updateBadge(pending.length + draftCount); render();
  } catch (e) { if (e.name !== "AbortError" && ticket === generation && visible()) { error = e.message; render(); } }
}
async function answer(request, decision, scope = "once") {
  if (sending.has(request.id)) return;
  const remote = request.kind === "agent-input" || request.kind === "agent-auth";
  const body = { decision, scope: remote ? "once" : scope };
  if (decision === "allow" && request.kind === "agent-input") {
    const value = replyDrafts.get(request.id) || "";
    if (!value.trim() || value.length > 8000) {
      const card = [...root().querySelectorAll("[data-permission-id]")].find(node => node.dataset.permissionId === request.id);
      const input = card?.querySelector("textarea");
      if (input) { input.setCustomValidity(tr("请填写 1–8,000 个字符的回复。", "Enter a reply of 1–8,000 characters.")); input.reportValidity(); input.focus(); }
      return;
    }
    body.text = value;
  }
  sending.add(request.id); error = ""; render();
  try { await sendJson(`/api/permissions/${request.id}`, body); replyDrafts.delete(request.id); }
  catch (e) { if (e.status === 404) replyDrafts.delete(request.id); error = e.status === 404 ? tr("该请求已经结束，列表已刷新。", "This request has already ended. The list has been refreshed.") : e.message; }
  finally { sending.delete(request.id); await load(); if (visible()) render(); }
}

function impactText(kind) {
  return {
    "file-write": tr("将创建或覆盖目标文件。", "Creates or overwrites the target files."),
    "file-edit": tr("将修改目标文件。", "Edits the target files."),
    shell: tr("命令可能修改文件或访问网络，完整影响尚未确定。", "The command may change files or access the network; its full impact is not yet known."),
    network: tr("将访问目标地址，远端的副作用无法预先确定。", "Accesses the target URL; remote side effects cannot be determined in advance."),
    unknown: tr("影响尚未确定，请先查看工具与请求内容。", "The impact is unknown. Review the tool and request first."),
  }[kind];
}
function operationText(request) {
  return request.toolName === "bash" ? tr("想执行命令", "wants to run a command")
    : ["file_write", "file_edit"].includes(request.toolName) ? tr("想修改文件", "wants to change a file")
      : tr("请求操作", "requests an action");
}
function keepReply(id, value) { if (pending.some(request => request.id === id && request.kind === "agent-input")) replyDrafts.set(id, value); }
function preserveReplyFocus() {
  const node = document.activeElement, card = node?.closest?.("[data-permission-id], [data-comment-draft-id]");
  if (!card || !node.dataset.requestFocus) return null;
  const isComment = Boolean(card.dataset.commentDraftId), id = card.dataset.commentDraftId || card.dataset.permissionId;
  if (node.matches("textarea")) { if (isComment) keepComment(id, node.value); else keepReply(id, node.value); }
  return { id, isComment, key: node.dataset.requestFocus, start: node.selectionStart, end: node.selectionEnd, direction: node.selectionDirection, scroll: node.scrollTop };
}
function restoreReplyFocus(saved) {
  if (!saved || !visible()) return;
  const card = [...root().querySelectorAll(saved.isComment ? "[data-comment-draft-id]" : "[data-permission-id]")].find(node => (saved.isComment ? node.dataset.commentDraftId : node.dataset.permissionId) === saved.id);
  const node = card?.querySelector(`[data-request-focus="${saved.key}"]`);
  if (!node || node.disabled) return;
  node.focus({ preventScroll: true });
  if (node.matches("textarea") && Number.isInteger(saved.start)) { node.setSelectionRange(saved.start, saved.end, saved.direction); node.scrollTop = saved.scroll; }
}
function remoteApprovalCard(request, index) {
  const input = request.kind === "agent-input", busy = sending.has(request.id);
  const agent = { ...(agents[request.agentId] || {}), id: request.agentId, name: request.agentName || agents[request.agentId]?.name || "A2A" };
  let reply;
  if (input) {
    reply = h("textarea", { class: "input a2a-input-reply", rows: 4, required: true, maxlength: 8000, disabled: busy, value: replyDrafts.get(request.id) || "", "data-request-focus": "reply", "aria-describedby": `a2a-reply-hint-${request.id}`,
      oninput: event => { keepReply(request.id, event.target.value); event.target.setCustomValidity(""); },
      oncompositionstart: () => { composingRequest = request.id; },
      oncompositionend: event => { keepReply(request.id, event.target.value); composingRequest = null; if (renderDeferred) { renderDeferred = false; render(); } } });
  }
  return h("article", { class: "card perm-card agent-request-card", "data-permission-id": request.id, "data-request-kind": request.kind, "aria-busy": String(busy) },
    h("div", { class: "row wrap" }, agentAvatar(agent, 32), h("b", {}, agentText(agent, "name")), h("span", { class: "muted small" }, request.title || tr("远端智能体", "Remote agent"))),
    h("h3", {}, input ? tr("智能体需要补充信息", "The agent needs more information") : tr("智能体需要认证", "The agent needs authentication")),
    h("div", { class: "msg-text small" }, translateError(request.summary)),
    input ? h("label", { class: "field" }, h("span", { class: "field-label" }, tr("回复内容", "Your reply")), reply,
      h("span", { class: "muted small", id: `a2a-reply-hint-${request.id}` }, tr("仅支持文本，最多 8,000 个字符。", "Text only, up to 8,000 characters.")))
      : h("div", { class: "col gap" }, h("p", { class: "small" }, tr("请在智能体设置中更新认证头，再重新检查。不要在回复中填写密码或令牌。", "Update authentication headers in the agent settings, then recheck. Do not put passwords or tokens in a reply.")),
        request.agentId ? h("a", { class: "btn", href: `#agents/${encodeURIComponent(request.agentId)}`, "data-request-focus": "configure" }, tr("配置智能体认证", "Configure agent authentication")) : null),
    h("span", { class: "small muted" }, tr("拒绝会请求取消远端任务；取消结果见运行记录。", "Rejecting requests remote cancellation. Check the run record for the result.")),
    h("div", { class: "row wrap a2a-request-actions" },
      h("button", { type: "button", class: `btn a2a-submit${index === 0 ? " primary" : ""}`, disabled: busy, "data-request-focus": "submit", onclick: () => answer(request, "allow") }, input ? tr("发送回复", "Send reply") : tr("重新检查授权", "Recheck authorization")),
      h("button", { type: "button", class: "btn danger", disabled: busy, "data-request-focus": "deny", onclick: () => answer(request, "deny") }, tr("拒绝并取消任务", "Reject and cancel task"))));
}

function approvalCard(request, index) {
  if (request.kind === "agent-input" || request.kind === "agent-auth") return remoteApprovalCard(request, index);
  const facts = approvalFacts(request), busy = sending.has(request.id);
  const agent = { ...(agents[request.agentId] || {}), id: request.agentId, name: request.agentName || agents[request.agentId]?.name || "Burt" };
  const rule = facts.rule;
  const reason = rule?.source === "tool" ? tr("工具自身要求确认", "The tool requires confirmation") : reasonText(rule?.reason || request.reason || tr("规则详情不可用", "Rule details unavailable"));
  return h("article", { class: "card perm-card", "data-permission-id": request.id, "aria-busy": String(busy) },
    h("div", { class: "row perm-heading" },
      h("span", { class: "perm-wide-only" }, icon(ICONS.shield, 16)), h("span", { class: "perm-mobile-only perm-avatar" }, agentAvatar(agent, 32)),
      h("div", { class: "perm-identity" }, h("div", { class: "perm-person" }, h("b", {}, agentText(agent, "name")), h("b", { class: "perm-mobile-only" }, operationText(request))),
        h("span", { class: "muted small" }, `${request.title || tr("对话", "Chat")} · ${ago(request.createdAt)}`)),
      h("span", { class: "spacer perm-wide-only" }), request.runId ? h("a", { class: "btn small perm-wide-only", href: `#runs/${request.runId}` }, tr("运行记录", "Run")) : null),
    h("div", { class: "row perm-command" }, h("span", { class: "pill mono" }, request.toolName), h("code", { class: "perm-sum" }, request.summary)),
    h("span", { class: "muted small perm-wide-only" }, reason),
    h("div", { class: "perm-mobile-only perm-details" },
      h("p", {}, h("b", {}, tr("命中规则", "Matched rule")), " · ", reason,
        rule?.tool ? h("span", { class: "mono perm-rule-pattern" }, `${rule.tool}${rule.pattern ? ` · ${rule.pattern}` : ""}`) : null),
      h("p", {}, h("b", {}, tr("影响", "Impact")), " · ", impactText(facts.kind)),
      h("div", { class: "perm-files" }, h("b", {}, tr("拟修改文件", "Proposed file changes")),
        facts.filesKnown ? h("ul", {}, ...facts.files.map(path => h("li", {}, h("code", {}, path))))
          : h("span", { class: "muted small" }, tr("目前无法确定文件列表。", "The file list is not known yet."))),
      request.runId ? h("a", { class: "btn small perm-run-link", href: `#runs/${request.runId}` }, tr("查看运行记录", "View run record")) : null),
    h("div", { class: "perm-actions" },
      h("button", { type: "button", class: `btn perm-allow${index === 0 ? " primary" : ""}`, disabled: busy, onclick: () => answer(request, "allow") }, tr("允许一次", "Allow once")),
      h("button", { type: "button", class: "btn danger perm-deny", disabled: busy, onclick: () => answer(request, "deny") }, tr("拒绝", "Deny")),
      facts.sessionAllowed ? h("button", { type: "button", class: "btn perm-wide-only perm-session", disabled: busy, onclick: () => answer(request, "allow", "session") }, tr("本次会话都允许", "Allow for session")) : null,
      facts.runAllowed ? h("button", { type: "button", class: "btn perm-mobile-only perm-run-allow", disabled: busy, onclick: () => answer(request, "allow", "run") }, tr("本次运行内允许此工具", "Allow this tool for this run")) : null),
    facts.runAllowed ? h("span", { class: "perm-mobile-only small muted perm-scope-hint" }, request.toolName === "bash"
      ? tr("仅限本次运行、该智能体的同一工具。Bash 授权适用于后续命令，不限于当前这一条。", "Only this agent and tool in this run. Bash approval covers later commands, not just this command.")
      : tr("仅限本次运行、该智能体的同一工具。", "Only this agent and tool in this run.")) : null);
}
function keepComment(id, value) { if (commentDrafts.some(item => item.id === id && item.status === "draft")) commentEdits.set(id, value); }
async function reviewComment(draft, decision) {
  if (reviewing.has(draft.id)) return;
  reviewing.add(draft.id); error = ""; render();
  try {
    const body = { decision };
    if (decision === "approve") body.text = commentEdits.get(draft.id) ?? draft.text;
    await sendJson(`/api/integrations/drafts/${encodeURIComponent(draft.id)}/review`, body);
    commentEdits.delete(draft.id);
  } catch (failure) { error = failure.message; }
  finally { await load(); reviewing.delete(draft.id); if (visible()) render(); }
}
async function copyComment(draft) {
  try { await navigator.clipboard.writeText(commentEdits.get(draft.id) ?? draft.text); draftNotice = tr("草稿已复制", "Draft copied"); }
  catch { draftNotice = tr("无法复制草稿。", "Could not copy the draft."); }
  if (visible()) render();
}
function commentCard(draft, index) {
  const busy = reviewing.has(draft.id), approved = draft.status === "approved";
  return h("article", { class: "card github-comment-draft", "data-comment-draft-id": draft.id, "data-draft-status": draft.status, "aria-busy": String(busy) },
    h("div", { class: "row wrap" }, h("h3", {}, tr("GitHub 评论草稿", "GitHub comment draft")), h("span", { class: "spill muted" }, approved ? tr("已确认，未发送（未接入 GitHub）", "Confirmed, not sent (GitHub is not connected)") : tr("草稿 · 未发送", "Draft · Not sent"))),
    h("span", { class: "small mono" }, `${draft.repository} · ${draft.subject === "pr" ? "PR" : "Issue"} #${draft.number}`),
    h("div", { class: "row wrap small" }, draft.groupId ? h("a", { href: `#groups/${encodeURIComponent(draft.groupId)}` }, tr("查看群组", "View group")) : null, draft.runId ? h("a", { href: `#runs/${encodeURIComponent(draft.runId)}` }, tr("查看运行记录", "View run record")) : null),
    h("label", { class: "field" }, h("span", { class: "field-label" }, tr("评论内容", "Comment text")), h("textarea", { class: "input comment-draft-input", rows: 5, maxlength: 20000, readonly: approved, disabled: busy, value: approved ? draft.text : commentEdits.get(draft.id) ?? draft.text, "data-request-focus": "comment",
      oninput: event => keepComment(draft.id, event.target.value), oncompositionstart: () => { composingDraft = draft.id; }, oncompositionend: event => { keepComment(draft.id, event.target.value); composingDraft = null; if (renderDeferred) { renderDeferred = false; render(); } } })),
    h("p", { class: "small muted" }, tr("确认只更新本地草稿状态，不会发送 GitHub 评论。", "Confirmation only updates the local draft status; it does not send a GitHub comment.")),
    h("div", { class: "row wrap" }, !approved ? h("button", { type: "button", class: `btn${!pending.length && index === 0 ? " primary" : ""}`, disabled: busy, "data-request-focus": "approve-comment", onclick: () => reviewComment(draft, "approve") }, tr("确认草稿（不发送）", "Confirm draft (not sent)")) : null,
      !approved ? h("button", { type: "button", class: "btn danger", disabled: busy, "data-request-focus": "reject-comment", onclick: () => reviewComment(draft, "reject") }, tr("拒绝草稿", "Reject draft")) : null,
      h("button", { type: "button", class: "btn", disabled: busy, "data-request-focus": "copy-comment", onclick: () => copyComment(draft) }, tr("复制草稿", "Copy draft"))));
}
function commentSection() {
  if (!commentDrafts.length && !draftCount) return null;
  return h("section", { class: "col gap github-draft-section", "aria-label": tr("GitHub 评论草稿", "GitHub comment draft") },
    h("h2", {}, formatText(tr("待审评论草稿：{0}", "Comment drafts awaiting review: {0}"), [draftCount])),
    draftCount > commentDrafts.filter(item => item.status === "draft").length ? h("span", { class: "small muted" }, tr("这里只显示最近的草稿记录；还有待审草稿未显示。", "Only recent draft records are shown; more drafts await review.")) : null,
    draftNotice ? h("span", { class: "small", role: "status" }, draftNotice) : null,
    ...commentDrafts.map(commentCard));
}

function render() {
  if ((composingRequest && pending.some(request => request.id === composingRequest) && !sending.has(composingRequest)) || (composingDraft && commentDrafts.some(item => item.id === composingDraft && item.status === "draft") && !reviewing.has(composingDraft))) { renderDeferred = true; return; }
  const focus = preserveReplyFocus(), viewScroll = root()?.scrollTop || 0;
  const count = pending.length;
  fill(root(),
    h("header", { class: "page-head" }, h("div", { class: "col" },
      h("h1", {}, h("span", { class: "perm-wide-only" }, tr("待确认", "Inbox")), h("span", { class: "perm-mobile-only" }, tr("待我确认", "Waiting for your approval"))),
      h("span", { class: "muted perm-wide-only" }, tr("所有对话、任务和群组里等你点头的操作都在这里，按时间排序。没人答复的请求 10 分钟后自动拒绝。", "Every action waiting for your OK, from chat, tasks and groups. Unanswered requests are denied after 10 minutes.")),
      loaded ? h("span", { class: "muted small perm-mobile-only" }, count ? formatText(tr("{0} 个操作暂停中，确认前不会继续这一步。", "{0} actions are paused until you decide."), [count]) : tr("当前没有待确认的操作。", "No actions are waiting for approval.")) : null)),
    error ? h("div", { class: "status err", role: "status" }, error) : null,
    h("div", { class: "inbox-list" }, ...(pending.length ? pending.map(approvalCard)
      : [emptyState(loaded ? tr("没有等你确认的操作", "Nothing waiting for you") : tr("正在读取待确认操作…", "Loading approvals…"),
        tr("智能体请求写文件、执行命令等操作时会出现在这里。", "Requests to write files or run commands show up here."))])),
    commentSection());
  root().scrollTop = viewScroll;
  restoreReplyFocus(focus);
}
registerView("inbox", {
  init() {
    listenWorkspaceEvents(event => {
      if (event.type === "pause" || document.hidden) { pause(); return; }
      if (!visible() || (event.type !== "resync" && ! ["permission", "agents", "channels", "run"].includes(event.reason))) return;
      if (event.reason === "agents") agents = {};
      clearTimeout(timer); timer = setTimeout(() => { if (visible()) void load(); }, 100);
    });
  },
  show() { render(); void load(); }, hide: pause,
});
document.addEventListener("burt:lang", () => { if (visible()) { updateBadge(pending.length + draftCount); render(); } });
