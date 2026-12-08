import { h, icon } from "./api.js";
import { bindI18n, lang, t } from "./i18n.js";
import { approvalToolName } from "./approval-data.js";

const states = {
  preparing: "tool.preparing", running: "tool.running", waiting: "tool.waiting", done: "tool.ok",
  denied: "tool.denied", cancelled: "tool.cancelled", error: "tool.error", unknown: "tool.unknown",
};
const actions = new Set(["command", "listFiles", "read", "search", "write", "fetch"]);
const terminal = ["M4 5h16v14H4z", "m7 9 3 3-3 3m6 0h3"];
const chevron = ["m7 10 5 5 5-5"];
let nextToolGroupId = 0;

export function toolActivityRow(name, action = name === "bash" ? "command" : undefined, initial = "preparing", initialDetail) {
  const label = h("span", { class: "tname" });
  const preview = h("code", { class: "tool-activity-preview", hidden: true });
  const status = h("span", { class: "tstat" });
  const decision = h("span", { class: "tool-decision", hidden: true });
  const content = h("code", {});
  const truncated = bindI18n(h("div", { class: "muted small", hidden: true }), "tool.detailTruncated");
  const detailBox = h("div", { class: "tool-activity-details", hidden: true }, h("pre", { tabindex: "0" }, content), truncated);
  const toggle = h("button", { class: "icon-btn tool-activity-toggle", type: "button", hidden: true,
    "aria-label": t("tool.details"), "data-i18n-aria": "tool.details", "aria-expanded": "false",
    onclick: () => {
      detailBox.hidden = !detailBox.hidden;
      toggle.setAttribute("aria-expanded", String(!detailBox.hidden));
    },
  }, icon(chevron, 16));
  const node = h("div", { class: "tool-row tool-activity" },
    h("div", { class: "tool-activity-head" },
      h("span", { class: "tool-activity-icon", "aria-hidden": "true" }, icon(terminal, 16)),
      label, preview, h("span", { class: "tool-activity-pulse", "aria-hidden": "true" }, h("i"), h("i"), h("i")), status, toggle),
    detailBox);
  let detail;
  function update(state, nextAction = action, nextDetail = detail) {
    if (detail !== nextDetail) {
      detail = nextDetail;
      const text = typeof detail?.text === "string" ? detail.text : "";
      preview.hidden = !text && !detail?.redacted;
      label.classList.toggle("sr-only", !preview.hidden);
      if (detail?.redacted) bindI18n(preview, "tool.detailRedacted");
      else { delete preview.dataset.i18n; preview.textContent = text.replace(/\r\n?|\n/g, " ↵ "); }
      content.textContent = text;
      toggle.hidden = !text;
      truncated.hidden = !detail?.truncated;
      if (!text) {
        detailBox.hidden = true;
        toggle.setAttribute("aria-expanded", "false");
      }
    }
    action = nextAction;
    node.dataset.state = state;
    node.classList.toggle("ok", state === "done");
    node.classList.toggle("err", ["error", "denied", "cancelled"].includes(state));
    const described = actions.has(action);
    status.hidden = described && state === "running" && preview.hidden;
    if (described) bindI18n(label, `tool.action.${action}${state === "running" ? ".active" : ""}`);
    else { delete label.dataset.i18n; label.textContent = name; }
    bindI18n(status, states[state] || states.unknown);
  }
  update(initial, action, initialDetail);
  return { node, update, showDecision(key) {
    decision.hidden = false;
    bindI18n(decision, key, { tool: approvalToolName(name) });
    detailBox.after(decision);
  } };
}

export function toolActivityGroup() {
  const list = h("div", { id: `tool-group-${++nextToolGroupId}` });
  const title = h("span", { class: "tool-group-title" });
  const active = h("span", { class: "tool-group-active" });
  const waiting = h("span", { class: "tool-group-waiting" });
  const interrupted = h("span", { class: "tool-group-interrupted" });
  const toggle = h("button", { class: "tool-group-toggle", type: "button", hidden: true,
    "aria-controls": list.id, "aria-expanded": "false", onclick: () => {
      expanded = !expanded;
      if (!expanded) toggle.focus();
      refresh();
    },
  }, title, active, waiting, interrupted, icon(chevron, 16));
  const node = h("div", { class: "tools chat-activity" }, toggle, list);
  const rows = [];
  let expanded = false;
  function refresh() {
    const large = rows.length > 1;
    if (large && list.contains(document.activeElement) && document.activeElement.closest(".tool-activity-head, .tool-activity-details")) {
      expanded = true;
    }
    toggle.hidden = !large;
    toggle.setAttribute("aria-expanded", String(expanded));
    const running = rows.filter(row => row.dataset.state === "running");
    const preparing = rows.filter(row => row.dataset.state === "preparing").length;
    const pending = rows.filter(row => row.dataset.state === "waiting").length;
    const incomplete = rows.filter(row => ["error", "denied", "cancelled", "unknown"].includes(row.dataset.state)).length;
    const current = running.at(-1);
    for (const row of rows) row.hidden = large && !expanded && row.dataset.state !== "waiting" && row !== current;
    if (!large) return;
    bindI18n(title, "tool.groupCount", { n: rows.length.toLocaleString(lang()) });
    active.hidden = pending > 0 || running.length + preparing === 0;
    waiting.hidden = pending === 0;
    interrupted.hidden = incomplete === 0;
    if (!active.hidden) bindI18n(active, "tool.groupActive", { n: (running.length + preparing).toLocaleString(lang()) });
    if (!waiting.hidden) bindI18n(waiting, "tool.groupWaiting", { n: pending.toLocaleString(lang()) });
    if (!interrupted.hidden) bindI18n(interrupted, "tool.groupIncomplete", { n: incomplete.toLocaleString(lang()) });
  }
  return {
    node, refresh, toggle,
    append(row) { rows.push(row); list.append(row); refresh(); },
  };
}

export function tokenActivity(usageKey) {
  const label = h("span", {});
  const node = h("span", { class: "token-activity", hidden: true },
    h("img", { class: "token-activity-mark", src: "./assets/burt-desk-mark.svg", width: 18, height: 18, alt: "" }), label);
  let count, counting = false;
  function render() {
    node.hidden = !counting && count === undefined;
    node.toggleAttribute("data-counting", counting);
    if (count === undefined) bindI18n(label, "tool.countingTokens");
    else bindI18n(label, usageKey, { n: count.toLocaleString(lang()) });
  }
  return {
    node,
    setCounting(active) { counting = active; render(); },
    setCount(value) { count = Number.isSafeInteger(value) && value >= 0 ? value : undefined; render(); },
  };
}
