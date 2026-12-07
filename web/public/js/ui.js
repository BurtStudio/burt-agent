import { agentText } from "./agent-labels.js";
import { foldA2AMessages } from "./a2a-messages.js";
// Shared bits for platform pages: avatars, pills, time, run event rendering, small forms.
import { h, icon, ICONS, sendJson, projectPath } from "./api.js";
import { tr, lang, t, formatTokens, formatText, translateError } from "./i18n.js";
import { providerMark } from "./providers.js";

const SVG_NS = "http://www.w3.org/2000/svg";

export function confirmRemoval(trigger, { title, body, label, remove }) {
  const cancel = h("button", { type: "button", class: "btn" }, tr("取消", "Cancel"));
  const confirm = h("button", { type: "submit", class: "btn primary" }, label);
  const error = h("p", { class: "removal-error small", role: "alert", hidden: true });
  const form = h("form", {}, h("h2", {}, title), h("p", { class: "muted" }, body), error,
    h("div", { class: "removal-actions" }, cancel, confirm));
  const dialog = h("dialog", { class: "removal-dialog", "aria-label": title }, form);
  cancel.addEventListener("click", () => dialog.close());
  dialog.addEventListener("cancel", event => { if (confirm.disabled) event.preventDefault(); });
  dialog.addEventListener("close", () => { dialog.remove(); if (trigger.isConnected) trigger.focus(); });
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (confirm.disabled) return;
    confirm.disabled = cancel.disabled = true;
    error.hidden = true;
    try { await remove(); dialog.close(); }
    catch (cause) { error.textContent = cause.message; error.hidden = false; }
    finally { confirm.disabled = cancel.disabled = false; }
  });
  document.body.append(dialog);
  dialog.showModal();
  cancel.focus();
}

/** Arrow-key navigation for existing radio groups and tabs, including rerendered controls. */
export function initChoiceKeyboard() {
  document.addEventListener("keydown", event => {
    if (event.defaultPrevented || !["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
    const control = event.target.closest?.('[role="radio"], [role="tab"]');
    const list = control?.closest('[role="radiogroup"], [role="tablist"]');
    if (!list) return;
    const selector = control.getAttribute("role") === "tab" ? '[role="tab"]' : '[role="radio"]';
    const choices = [...list.querySelectorAll(selector)].filter(e => !e.disabled);
    const at = choices.indexOf(control); if (at < 0 || !choices.length) return;
    event.preventDefault();
    const next = event.key === "Home" ? 0 : event.key === "End" ? choices.length - 1 : (at + (["ArrowRight", "ArrowDown"].includes(event.key) ? 1 : -1) + choices.length) % choices.length;
    const index = [...document.querySelectorAll('[role="radiogroup"], [role="tablist"]')].indexOf(list);
    choices[next].click();
    queueMicrotask(() => {
      const fresh = list.id ? document.getElementById(list.id) : document.querySelectorAll('[role="radiogroup"], [role="tablist"]')[index];
      fresh?.querySelector('[aria-checked="true"], [aria-selected="true"]')?.focus();
    });
  });
}
/** Burt's bot mark, drawn with theme tokens so it reads in light and dark. */
export function burtMark(size) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 64 64"); svg.setAttribute("width", String(size)); svg.setAttribute("height", String(size)); svg.setAttribute("aria-hidden", "true");
  for (const [x, y, w, hh, rx, cls] of [[30, 8, 4, 9, 2, "logo-bg"], [4, 29, 4, 12, 2, "logo-bg"], [56, 29, 4, 12, 2, "logo-bg"], [9, 16, 46, 38, 17, "logo-bg"], [21, 29, 7, 11, 3, "logo-fg"], [36, 29, 7, 11, 3, "logo-fg"]]) {
    const r = document.createElementNS(SVG_NS, "rect");
    for (const [k, v] of Object.entries({ x, y, width: w, height: hh, rx })) r.setAttribute(k, String(v));
    r.setAttribute("class", cls); svg.append(r);
  }
  return svg;
}

export function codexLogo(size) {
  return h("span", { class: "av mono-av codex-logo",
    style: `width:${size}px;height:${size}px;font-size:${Math.round(size * 0.42)}px`, "aria-hidden": "true" }, "C");
}

export function agentAvatar(agent, size = 28) {
  const brand = agent?.brand;
  if (brand?.kind === "model") return providerMark({ id: brand.logo, name: brand.label }, size);
  const badge = brand?.logo ?? agent?.icon;
  if (badge === "codex") return codexLogo(size);
  if (badge === "burt" || (!badge && agent?.id === "burt")) {
    return h("span", { class: "av burt-av", style: `width:${size}px;height:${size}px;padding:${Math.round(size * 0.14)}px`, "aria-hidden": "true" }, burtMark(size - 2 * Math.round(size * 0.14)));
  }
  const rgb = /^#[\da-f]{6}$/i.test(agent?.color || "") ? agent.color.slice(1).match(/../g).map(v => parseInt(v, 16) / 255).map(v => v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4) : null;
  const luminance = rgb ? rgb.reduce((sum, v, i) => sum + v * [.2126, .7152, .0722][i], 0) : null;
  const ink = luminance === null ? "var(--text)" : (luminance + .05) / .05 >= 1.05 / (luminance + .05) ? "#000000" : "#FFFFFF";
  return h("span", { class: "av mono-av", style: `width:${size}px;height:${size}px;background:${agent?.color || "var(--hover)"};color:${ink};font-size:${Math.round(size * 0.42)}px`, "aria-hidden": "true" },
    (agentText(agent, "name") || "?").slice(0, 1));
}

const STATUS = {
  queued: ["排队中", "Queued", "muted"], running: ["进行中", "Running", "run"], awaiting: ["等你确认", "Needs you", "warn"],
  done: ["完成", "Done", "ok"], failed: ["失败", "Failed", "err"], stopped: ["已停止", "Stopped", "muted"], merged: ["已合并", "Merged", "ok"], discarded: ["已丢弃", "Discarded", "muted"],
};
export function statusPill(status) {
  const pair = STATUS[status];
  return h("span", { class: `spill ${pair?.[2] ?? "muted"}` }, pair ? tr(...pair) : status);
}

/** Card-console primitives. Values and actions remain supplied by each feature. */
export function cardHeader(title, count, href) {
  return h("div", { class: "console-card-head" }, h("h2", {}, title), count !== undefined && count !== null ? h("span", { class: "muted console-count" }, String(count)) : null,
    h("span", { class: "spacer" }), href ? h("a", { class: "console-arrow", href, "aria-label": formatText(tr("查看{0}", "View {0}"), [title]) }, icon(ICONS.arrow ?? ICONS.chevron, 18)) : null);
}

export function segmentTabs(options, value, onchange, label, panelId) {
  const tabs = h("div", { class: "seg console-tabs", role: "tablist", "aria-label": label });
  for (const [key, text] of options) tabs.append(h("button", { type: "button", role: "tab", class: "seg-btn", "aria-selected": String(key === value), tabindex: key === value ? "0" : "-1", "data-tab": key,
    id: panelId ? `${panelId}-tab-${key}` : undefined, "aria-controls": panelId,
    onclick: () => onchange(key), onkeydown: event => {
      const keys = ["ArrowLeft", "ArrowRight", "Home", "End"];
      if (!keys.includes(event.key)) return;
      event.preventDefault();
      const at = options.findIndex(([id]) => id === key);
      const next = event.key === "Home" ? 0 : event.key === "End" ? options.length - 1 : (at + (event.key === "ArrowRight" ? 1 : -1) + options.length) % options.length;
      onchange(options[next][0]);
      // Renderers can replace the tablist; focus its new selected tab by label.
      queueMicrotask(() => { for (const list of document.querySelectorAll('[role="tablist"]')) if (list.getAttribute("aria-label") === label) list.querySelector('[aria-selected="true"]')?.focus(); });
    } }, text));
  return tabs;
}

export function statCard(label, value, detail, ratio) {
  return h("div", { class: "console-stat" }, h("span", { class: "muted small" }, label), h("strong", {}, value), detail ? h("span", { class: "muted small" }, detail) : null,
    typeof ratio === "number" && Number.isFinite(ratio) ? h("div", { class: "tick-meter", role: "meter", "aria-label": label, "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": String(Math.round(Math.max(0, Math.min(1, ratio)) * 100)), style: `--fill:${Math.max(0, Math.min(1, ratio)) * 100}%` }, h("i")) : null);
}

export function attentionRow({ title, status, source, reason, iconName = "shield", tone = "warn", actions = [] }) {
  return h("article", { class: "attention-row" }, h("span", { class: `attention-icon ${["warn", "err", "ok", "info"].includes(tone) ? tone : "info"}`, "aria-hidden": "true" }, icon(ICONS[iconName] ?? ICONS.shield, 20)),
    h("div", { class: "attention-copy" }, h("div", { class: "row wrap" }, h("b", {}, title), status, source ? h("span", { class: "muted small" }, source) : null), reason ? h("div", { class: "small attention-reason" }, reason) : null),
    h("div", { class: "attention-actions" }, ...actions));
}

export function statusLegend() {
  return h("div", { class: "console-legend small" }, ...[["done", tr("完成", "Done")], ["running", tr("进行中", "Running")], ["waiting", tr("等你确认", "Needs you")], ["failed", tr("失败或阻塞", "Failed or blocked")], ["planned", tr("未开始", "Not started")]].map(([key, label]) => h("span", {}, h("i", { class: `legend-swatch ${key}`, "aria-hidden": "true" }), label)));
}

export function ago(ts) {
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return formatText(tr("{0} 秒前", "{0}s ago"), [s]);
  if (s < 3600) return formatText(tr("{0} 分钟前", "{0}m ago"), [Math.round(s / 60)]);
  if (s < 86400) return formatText(tr("{0} 小时前", "{0}h ago"), [Math.round(s / 3600)]);
  return new Date(ts).toLocaleString(lang());
}

export function duration(start, end) {
  const s = Math.max(0, Math.round(((end ?? Date.now()) - start) / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

export const tokens = (n) => formatTokens(n || 0);
/** US dollars: cents precision, more digits for tiny amounts. */
export const usd = (n) => { const v = Number(n) || 0; return v > 0 && v < 0.01 ? `$${v.toFixed(4)}` : `$${v.toFixed(2)}`; };

const EVENT_LABEL = {
  a2a_status: ["状态", "Status"],
  a2a_cancel: ["已停止", "Stopped"],
  preview_check: ["界面自查", "Preview check"],
  plan: ["计划", "Plan"], step_complete: ["步骤完成", "Step completed"],
  agent_start: ["开始", "Start"], agent_end: ["结束", "End"], message: ["发言", "Says"], tool: ["工具", "Tool"],
  permission_request: ["请求确认", "Asks"], permission_resolved: ["已答复", "Answered"], usage: ["用量", "Usage"],
  checkpoint: ["检查点", "Checkpoint"], rollback: ["回退", "Rollback"], error: ["错误", "Error"], step: ["阶段", "Step"], vote: ["投票", "Vote"], model: ["模型", "Model"],
};

/** Group step keys from the server → readable labels. */
export function stepLabel(text) {
  const m = /^(plan|review|proposals|vote|round|cross-examination)(?:\s+(\d+))?$/.exec(text ?? "");
  if (!m) return text;
  const n = m[2];
  return { plan: tr("主持人拆分任务", "Leader splits the work"), review: tr("主持人验收", "Leader reviews"), proposals: tr("各自提出方案", "Proposals"), vote: tr("投票", "Vote"),
    round: formatText(tr("第 {0} 轮", "Round {0}"), [n]), "cross-examination": formatText(tr("互相质询 · 第 {0} 轮", "Cross-examination · round {0}"), [n]) }[m[1]];
}

/** Stable identities translate shipped names; unstructured legacy text stays intact. */
export function stepEventLabel(event, agents, events = []) {
  let id = event.data?.agentId;
  if (!id && event.data?.stepId) {
    const plan = [...events].reverse().find(e => e.type === 'plan' && Array.isArray(e.data?.steps) && e.data.steps.some(s => s.id === event.data.stepId));
    id = plan?.data.steps.find(s => s.id === event.data.stepId)?.agentId;
  }
  const prefix = /^(\d+\/\d+)\s*·/.exec(event.text ?? '')?.[1], agent = typeof id === 'string' ? agents[id] : null, name = agentText(agent, 'name');
  return prefix && typeof name === 'string' && name ? `${prefix} · ${name}` : stepLabel(event.text);
}

function parseLoose(text) {
  const m = /```(?:json)?\s*([\s\S]*?)```/.exec(text) ?? /^\s*(\[[\s\S]*\]|\{[\s\S]*\})\s*$/.exec(text);
  if (!m) return null;
  try { return { value: JSON.parse(m[1]), rest: text.replace(m[0], "").trim() }; } catch { return null; }
}

/** Message body: plan arrays and vote objects render as readable lines instead of raw JSON. */
export function messageBody(text, untrusted = false) {
  if (untrusted) return h("div", { class: "remote-text" }, text);
  const p = parseLoose(text ?? "");
  if (p && Array.isArray(p.value) && p.value.every((x) => x && typeof x.agent === "string" && typeof x.task === "string")) {
    return h("div", { class: "msg-text" }, p.rest ? h("div", {}, p.rest) : null, h("ol", { class: "plan-list" }, ...p.value.map((x) => h("li", {}, h("b", {}, x.agent), " — ", x.task))));
  }
  if (p && p.value && typeof p.value === "object" && typeof p.value.vote === "string") {
    return h("div", { class: "msg-text" }, h("span", { class: "vote-chip" }, formatText(tr("投给 {0}", "Votes for {0}"), [p.value.vote])), p.value.reason ? ` ${p.value.reason}` : "");
  }
  return h("div", { class: "msg-text" }, text);
}

/** Recorded preview artifacts are scoped to the current run and check. */
function previewArtifactUrl(ev, value) {
  if (typeof value !== "string" || !value || typeof ev.data?.id !== "string") return "";
  try {
    const url = new URL(value, location.origin);
    const prefix = `/api/runs/${encodeURIComponent(ev.runId)}/preview/${encodeURIComponent(ev.data.id)}/`;
    if (url.origin !== location.origin || url.username || url.password || url.search || url.hash || !url.pathname.startsWith(prefix)) return "";
    const name = url.pathname.slice(prefix.length);
    return /^[a-zA-Z0-9_-]+\.png$/.test(name) ? projectPath(url.pathname) : "";
  } catch { return ""; }
}

function previewSizeLabel(size) {
  const name = ({ desktop: tr("桌面", "Desktop"), tablet: tr("平板", "Tablet"), phone: tr("手机", "Phone") })[size.name] || size.name || tr("截图", "Screenshot");
  const dimensions = Number.isInteger(size.width) && Number.isInteger(size.height) ? `${size.width}×${size.height}` : "—";
  return `${name} · ${dimensions}`;
}

function openPreviewImage(ev, size, trigger) {
  const options = [["shot", tr("实际截图", "Actual screenshot")], ["designShot", tr("设计稿", "Design")], ["diff", tr("差异图", "Difference image")]]
    .map(([key, label]) => ({ key, label, src: previewArtifactUrl(ev, size[key]) })).filter(item => item.src);
  if (!options.length) return;
  const label = previewSizeLabel(size);
  const dialog = h("dialog", { class: "preview-check-dialog", "aria-label": label });
  const stage = h("div", { class: "preview-check-full" });
  const switcher = h("div", { class: "seg", "aria-label": tr("截图类型", "Screenshot type") });
  const show = selected => {
    stage.replaceChildren(h("img", { src: selected.src, alt: `${label} · ${selected.label}`, decoding: "async", onerror: event => {
      if (stage.firstElementChild !== event.currentTarget) return;
      stage.replaceChildren(h("p", { class: "status err", role: "status" }, tr("截图无法读取", "Screenshot unavailable")));
    } }));
    for (const item of switcher.children) item.setAttribute("aria-pressed", String(item.dataset.imageKind === selected.key));
  };
  for (const option of options) switcher.append(h("button", { type: "button", class: "seg-btn", "data-image-kind": option.key, "aria-pressed": String(option === options[0]), onclick: () => show(option) }, option.label));
  const close = h("button", { type: "button", class: "btn", autofocus: true, onclick: () => dialog.close() }, tr("关闭", "Close"));
  dialog.append(h("div", { class: "preview-check-dialog-head row wrap" }, h("b", {}, label), h("span", { class: "spacer" }), close), options.length > 1 ? switcher : h("span", { class: "muted small" }, options[0].label), stage);
  dialog.addEventListener("close", () => {
    dialog.remove();
    if (trigger?.isConnected) trigger.focus();
    else for (const candidate of document.querySelectorAll("[data-preview-image]")) if (candidate.dataset.previewImage === trigger?.dataset.previewImage) { candidate.focus(); break; }
  }, { once: true });
  dialog.addEventListener("keydown", event => {
    if (event.key !== "Tab") return;
    const controls = [...dialog.querySelectorAll("button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex='-1'])")].filter(node => node.getClientRects().length);
    const first = controls[0], last = controls.at(-1);
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
  });
  // Native modal focus containment and Escape dismissal remain enabled.
  document.body.append(dialog); show(options[0]); dialog.showModal();
}

/** One preview_check event, shared by Timeline and Events. No live inspection. */
export function previewCheckBody(ev) {
  const data = ev.data || {};
  const sizes = Array.isArray(data.sizes) ? data.sizes.filter(size => size && typeof size === "object") : [];
  const blocked = data.blocked === true, serious = data.serious === true;
  const unavailable = !sizes.length;
  const failed = sizes.some(size => typeof size.error === "string" && size.error);
  const state = blocked ? tr("自查受阻", "Check blocked") : unavailable ? tr("自查结果不可用", "Check results unavailable") : failed ? tr("部分检查失败", "Some checks failed") : serious ? tr("发现严重问题", "Serious issues found") : tr("自查已完成", "Check completed");
  const count = value => typeof value === "number" && Number.isFinite(value) && value >= 0 ? String(value) : "—";
  return h("div", { class: "preview-check-result", "data-preview-check": typeof data.id === "string" ? data.id : "" },
    h("div", { class: "row wrap" }, h("span", { class: `spill ${blocked || failed ? "err" : unavailable ? "muted" : serious ? "warn" : "ok"}` }, state),
      typeof data.target === "string" ? h("span", { class: "muted small mono preview-check-target", title: data.target }, data.target) : null),
    (data.summary || ev.text) ? h("details", { class: "small preview-check-summary" }, h("summary", {}, tr("原始检查摘要", "Raw inspection summary")),
      h("p", { class: "preview-check-summary" }, typeof data.summary === "string" && data.summary ? data.summary : ev.text)) : null,
    sizes.length ? h("div", { class: "preview-check-grid" }, ...sizes.map((size, index) => {
      const label = previewSizeLabel(size), shot = previewArtifactUrl(ev, size.shot);
      const hasError = typeof size.error === "string" && Boolean(size.error);
      const compared = !hasError && ((typeof size.mismatch === "number" && Number.isFinite(size.mismatch)) || Boolean(previewArtifactUrl(ev, size.designShot)) || Boolean(previewArtifactUrl(ev, size.diff)));
      let thumbnail;
      if (shot) {
        thumbnail = h("button", { type: "button", class: "preview-check-thumb", "data-preview-image": `${ev.runId}:${ev.seq}:${index}`, "aria-label": formatText(tr("放大{0}截图", "Enlarge {0} screenshot"), [label]), onclick: event => openPreviewImage(ev, size, event.currentTarget) },
          h("img", { src: shot, alt: label, loading: "lazy", decoding: "async", onerror: event => {
            thumbnail.disabled = true;
            event.target.replaceWith(h("span", { class: "muted small" }, tr("截图无法读取", "Screenshot unavailable")));
          } }));
      } else thumbnail = h("div", { class: "preview-check-thumb unavailable muted small" }, tr("截图无法读取", "Screenshot unavailable"));
      return h("article", { class: "preview-check-size" }, h("b", { class: "small" }, label), thumbnail,
        h("span", { class: "small" }, compared ? formatText(tr("差异 {0} 处", "{0} differences"), [count(size.differences)]) : tr("未比对", "Not compared")),
        h("span", { class: "muted small" }, formatText(tr("控制台错误 {0} · 请求失败 {1}", "Console errors {0} · Failed requests {1}"), [hasError ? "—" : count(size.consoleErrors), hasError ? "—" : count(size.failedRequests)])),
        hasError ? h("span", { class: "status err small" }, size.error) : null);
    })) : h("span", { class: "muted small" }, tr("没有可用截图", "No screenshots available")));
}

/** One row of a run's event log. `agents` maps id → agent. */
export function eventErrorText(event) {
  if (event.data?.adapter !== "a2a") return event.text;
  const message = translateError(event.text);
  return message + (event.data.cancelConfirmed === true ? " · " + tr("远端已确认取消", "Remote cancellation confirmed")
    : event.data.cancelConfirmed === false ? " · " + tr("远端取消尚未确认", "Remote cancellation is unconfirmed") : "");
}

export function eventRow(ev, agents, start, onRollback, events = []) {
  const a = agents[ev.agentId];
  const label = EVENT_LABEL[ev.type];
  const time = h("span", { class: "ev-time mono" }, duration(start, ev.at));
  const who = a ? h("b", {}, agentText(a, "name")) : ev.agentId === "user" ? h("b", {}, tr("你", "You")) : ev.agentId === "group" ? h("b", {}, tr("群组", "Group")) : ev.agentId === "system" ? h("b", {}, "Burt") : null;
  let body = ev.type === "step" ? stepEventLabel(ev, agents, events) : ev.text;
  if (ev.type === "a2a_status") {
    const state = { TASK_STATE_SUBMITTED: "queued", TASK_STATE_WORKING: "running", TASK_STATE_INPUT_REQUIRED: "awaiting", TASK_STATE_AUTH_REQUIRED: "awaiting", TASK_STATE_COMPLETED: "done", TASK_STATE_FAILED: "failed", TASK_STATE_CANCELED: "stopped", TASK_STATE_REJECTED: "failed" }[ev.text];
    body = state ? tr(...STATUS[state]) : "—";
  }
  if (ev.type === "error" || ev.type === "a2a_cancel") body = eventErrorText(ev);
  if (ev.type === "checkpoint" || ev.type === "rollback") body = progressText(ev.text);
  if ((ev.type === "agent_start" || ev.type === "agent_end") && a && ev.text === a.name) body = "";
  if (ev.type === "usage") body = t("usage.detail", { in: tokens(ev.data.input), out: tokens(ev.data.output) });
  const row = h("div", { class: `ev ev-${ev.type}` }, time, h("span", { class: "ev-kind" }, label ? tr(...label) : ev.type),
    h("div", { class: "ev-body" }, who, who ? " " : null, ev.type === "preview_check" ? previewCheckBody(ev) : ev.type === "message" ? messageBody(body, ev.data?.a2a === true) : h("span", { class: ev.type === "tool" ? "mono" : "" }, body)));
  if (ev.type === "checkpoint" && onRollback && ev.data.sha) {
    row.append(h("button", { type: "button", class: "btn small", onclick: () => onRollback(ev.data.sha) }, tr("回退到这里", "Roll back here")));
  }
  return row;
}

/** Message-style transcript for groups/tasks: one bubble per agent message. */
export function transcript(events, agents, context = events) {
  const out = [];
  for (const ev of foldA2AMessages(events)) {
    const a = agents[ev.agentId];
    if (ev.type === "message" && ev.agentId === "user") out.push(h("div", { class: "msg-user" }, ev.text));
    else if (ev.type === "message" && a) out.push(h("div", { class: "msg-agent" }, agentAvatar(a, 26), h("div", { class: "body-col" }, h("div", { class: "who" }, h("b", {}, agentText(a, "name")), agentText(a, "role") ? ` · ${agentText(a, "role")}` : ""), messageBody(ev.text, ev.data?.a2a === true))));
    else if (ev.type === "step") out.push(h("div", { class: "step-line" }, stepEventLabel(ev, agents, context)));
    else if (ev.type === "vote") out.push(h("div", { class: "vote-card" }, h("b", {}, tr("投票结果", "Vote")), h("span", {}, ev.text),
      ...Object.entries(ev.data.votes ?? {}).map(([name, n]) => h("div", { class: "vote-bar" }, h("span", {}, name), h("div", { class: "bar" }, h("i", { style: `width:${Math.round((n / Math.max(1, ev.data.total)) * 100)}%` })), h("span", { class: "mono" }, String(n))))));
    else if (ev.type === "tool" && a) out.push(h("div", { class: "tool-line" }, agentAvatar(a, 16), h("span", { class: "mono" }, ev.text)));
    else if (ev.type === "permission_request") out.push(h("div", { class: "perm-line" }, icon(ICONS.shield, 14), `${agentText(a, "name") ?? ""} ${tr("请求", "asks")}: `, h("code", {}, ev.text)));
    else if (ev.type === "error") out.push(h("div", { class: "msg-error" }, eventErrorText(ev)));
    else if (ev.type === "a2a_cancel") out.push(h("div", { class: "step-line" }, eventErrorText(ev)));
  }
  return out;
}

export function field(label, input, hint) {
  return h("label", { class: "field" }, h("span", { class: "field-label" }, label), input, hint ? h("span", { class: "muted small" }, hint) : null);
}

export function select(options, value, onchange, attrs = {}) {
  const el = h("select", { class: "input", ...attrs });
  for (const [v, label] of options) el.append(h("option", { value: v, selected: v === value }, label));
  el.addEventListener("change", (e) => onchange(e.target.value));
  return el;
}

export function emptyState(title, body, action) {
  return h("div", { class: "empty-state" }, h("b", {}, title), body ? h("span", { class: "muted" }, body) : null, action ?? null);
}

/** Poll while the page is visible. Returns a stop function. */
export function poll(fn, ms = 2000) {
  let alive = true;
  const tick = async () => { if (!alive) return; if (!document.hidden) { try { await fn(); } catch {} } setTimeout(tick, ms); };
  tick();
  return () => { alive = false; };
}

/** replaceChildren that skips null/false slots (replaceChildren would print "null"). */
export function fill(el, ...kids) {
  el.replaceChildren(...kids.flat().filter((k) => k !== null && k !== undefined && k !== false));
  return el;
}

const REASONS_EN = {
  "只检查页面并保存运行截图": "Only checks pages and saves run screenshots",
  "密钥文件不许写": "Secret files are never written", "破坏性命令": "Destructive command", "会影响远端": "Affects the remote", "只读": "Read-only",
  "只读搜索": "Read-only search", "只读列目录": "Read-only listing", "读取技能说明": "Reads skill instructions", "只提交建议，需你确认": "Only suggests; you confirm",
  "只记录评审意见，不改文件": "Only records review comments; no file changes",
  "访问网络": "Network access", "兜底：其他一律先问": "Fallback: ask for everything else", "手动添加": "Added by you",
};
/** Shipped Chinese reason strings shown in English when the UI is English. */
export function reasonText(text) {
  return Object.hasOwn(REASONS_EN, text) ? tr(text, REASONS_EN[text]) : text;
}

const PROGRESS_EN = {
  "服务重启时中断": "Interrupted by a server restart", "排队中": "Queued", "准备工作副本": "Preparing the working copy",
  "运行中": "Running", "已停止": "Stopped", "完成，没有文件改动": "Done, no files changed", "失败": "Failed",
  "已取消": "Cancelled", "已合并": "Merged", "已丢弃": "Discarded", "开始前": "Before starting", "任务结束": "Task finished",
  "投票未达到阈值，等待用户决定。": "Vote threshold not reached; waiting for your decision.",
};
/** Translate server-owned status text without translating model output or user content. */
export function progressText(text) {
  if (Object.hasOwn(PROGRESS_EN, text)) return tr(text, PROGRESS_EN[text]);
  let match;
  if ((match = /^等你确认 · (.*)$/s.exec(text))) return formatText(tr("等你确认 · {0}", "Needs approval · {0}"), [match[1]]);
  if ((match = /^已回退到 ([a-f0-9]+)$/.exec(text))) return formatText(tr("已回退到 {0}", "Rolled back to {0}"), [match[1]]);
  if ((match = /^回退到 ([a-f0-9]+)$/.exec(text))) return formatText(tr("回退到 {0}", "Rollback to {0}"), [match[1]]);
  return text;
}

/**
 * Push a finished task's branch and open a pull request (GitHub CLI when available,
 * otherwise the compare page). Resolves to the server's answer, or null when cancelled.
 */
export async function openTaskPr(task) {
  if (!window.confirm(formatText(tr("把分支 {0} 推送到 origin 并创建拉取请求？", "Push {0} to origin and open a pull request?"), [task.branch]))) return null;
  const r = await sendJson(`/api/tasks/${task.id}/pr`, {});
  if (r.url) window.open(r.url, "_blank", "noopener");
  else window.alert(tr("分支已推送。这个远程不是 GitHub，请在代码托管网站上手动创建拉取请求。", "The branch is pushed. The remote is not GitHub, so open the pull request on your code host."));
  return r;
}
