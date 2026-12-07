// Run-specific remote requests and local review drafts.
import { sendJson, h } from "./api.js";
import { tr, formatText, translateError, lang } from "./i18n.js";
import { fill, agentAvatar } from "./ui.js";
import { agentText } from "./agent-labels.js";

let host, runId, pending = [], agents = {}, error = "", signature = "", refresh;
const sending = new Set(), replyDrafts = new Map();
let commentDrafts = [], draftNotice = "", composingDraft = null;
const commentEdits = new Map(), reviewing = new Set();
let composingRequest = null, renderDeferred = false;
const root = () => host;
const visible = () => host?.isConnected && !host.parentElement.hidden;

export function updateRunRequests(element, { run, requests, roster, drafts, refresh: reload }) {
  const sameHost = host === element;
  host = element;
  if (runId !== run) { runId = run; error = ""; draftNotice = ""; }
  pending = requests;
  agents = roster;
  commentDrafts = drafts;
  refresh = reload;
  const key = JSON.stringify([run, lang(), requests, drafts, requests.map(request => agents[request.agentId]?.name)]);
  if (sameHost && key === signature) return;
  signature = key;
  render();
}

async function answer(request, decision) {
  if (sending.has(request.id)) return;
  const body = { decision, scope: "once" };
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
  try {
    await sendJson(`/api/permissions/${encodeURIComponent(request.id)}`, body);
    replyDrafts.delete(request.id);
    pending = pending.filter(item => item.id !== request.id);
  } catch (e) {
    if (e.status === 404) {
      replyDrafts.delete(request.id);
      pending = pending.filter(item => item.id !== request.id);
    }
    if (runId === request.runId) error = e.status === 404 ? tr("该请求已经结束。", "This request has already ended.") : e.message;
  }
  finally { sending.delete(request.id); if (visible()) render(); refresh(); }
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
  return h("article", { class: "card agent-request-card", "data-permission-id": request.id, "data-request-kind": request.kind, "aria-busy": String(busy) },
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

function keepComment(id, value) { if (commentDrafts.some(item => item.id === id && item.status === "draft")) commentEdits.set(id, value); }
async function reviewComment(draft, decision) {
  if (reviewing.has(draft.id)) return;
  reviewing.add(draft.id); error = ""; render();
  try {
    const body = { decision };
    if (decision === "approve") body.text = commentEdits.get(draft.id) ?? draft.text;
    const result = await sendJson(`/api/integrations/drafts/${encodeURIComponent(draft.id)}/review`, body);
    commentEdits.delete(draft.id);
    commentDrafts = commentDrafts.flatMap(item => item.id !== draft.id ? [item] : result.draft?.status === "approved" ? [result.draft] : []);
  } catch (failure) { if (runId === draft.runId) error = failure.message; }
  finally { reviewing.delete(draft.id); if (visible()) render(); refresh(); }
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
    h("div", { class: "row wrap small" }, draft.groupId ? h("a", { href: `#groups/${encodeURIComponent(draft.groupId)}` }, tr("查看群组", "View group")) : null),
    h("label", { class: "field" }, h("span", { class: "field-label" }, tr("评论内容", "Comment text")), h("textarea", { class: "input comment-draft-input", rows: 5, maxlength: 20000, readonly: approved, disabled: busy, value: approved ? draft.text : commentEdits.get(draft.id) ?? draft.text, "data-request-focus": "comment",
      oninput: event => keepComment(draft.id, event.target.value), oncompositionstart: () => { composingDraft = draft.id; }, oncompositionend: event => { keepComment(draft.id, event.target.value); composingDraft = null; if (renderDeferred) { renderDeferred = false; render(); } } })),
    h("p", { class: "small muted" }, tr("确认只更新本地草稿状态，不会发送 GitHub 评论。", "Confirmation only updates the local draft status; it does not send a GitHub comment.")),
    h("div", { class: "row wrap" }, !approved ? h("button", { type: "button", class: `btn${!pending.length && index === 0 ? " primary" : ""}`, disabled: busy, "data-request-focus": "approve-comment", onclick: () => reviewComment(draft, "approve") }, tr("确认草稿（不发送）", "Confirm draft (not sent)")) : null,
      !approved ? h("button", { type: "button", class: "btn danger", disabled: busy, "data-request-focus": "reject-comment", onclick: () => reviewComment(draft, "reject") }, tr("拒绝草稿", "Reject draft")) : null,
      h("button", { type: "button", class: "btn", disabled: busy, "data-request-focus": "copy-comment", onclick: () => copyComment(draft) }, tr("复制草稿", "Copy draft"))));
}
function render() {
  if ((composingRequest && pending.some(request => request.id === composingRequest) && !sending.has(composingRequest)) ||
      (composingDraft && commentDrafts.some(item => item.id === composingDraft && item.status === "draft") && !reviewing.has(composingDraft))) {
    renderDeferred = true;
    return;
  }
  const focus = preserveReplyFocus();
  host.hidden = !pending.length && !commentDrafts.length && !error;
  fill(host,
    error ? h("div", { class: "status err", role: "status" }, error) : null,
    ...pending.map(remoteApprovalCard),
    draftNotice && commentDrafts.length ? h("span", { class: "small", role: "status" }, draftNotice) : null,
    ...commentDrafts.map(commentCard));
  restoreReplyFocus(focus);
}
