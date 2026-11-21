// Settings → Prices & budget: per-model prices (USD / 1M tokens), daily budget and per-run cap.
import { getJson, sendJson, h } from "./api.js";
import { tr } from "./i18n.js";
import { registerSettingsTab } from "./settings.js";
import { fill, usd } from "./ui.js";

const panel = () => document.getElementById("budget-panel");
let data = { prices: [], budget: { dailyUsd: 0, perTaskUsd: 0 }, spentToday: 0 };
let user = {};
let status = null;

async function load() {
  data = await getJson("/api/pricing");
  user = Object.fromEntries(data.prices.filter((p) => p.source === "user").map(({ match, source, ...p }) => [match, p]));
  render();
}

async function save(body, okText) {
  try { data = await sendJson("/api/pricing", body, "PUT"); status = { ok: true, text: okText }; }
  catch (e) { status = { ok: false, text: e.message }; }
  await load();
}

function render() {
  const p = panel();
  if (!p) return;
  const daily = h("input", { class: "input mono", type: "number", min: 0, step: "0.5", value: data.budget.dailyUsd || "", placeholder: tr("不限", "No limit") });
  const perTask = h("input", { class: "input mono", type: "number", min: 0, step: "0.1", value: data.budget.perTaskUsd || "", placeholder: tr("不限", "No limit") });
  const pct = data.budget.dailyUsd ? Math.min(100, (data.spentToday / data.budget.dailyUsd) * 100) : 0;
  const m = h("input", { class: "input mono", placeholder: tr("模型 id，或前缀加 *，如 deepseek-*", "Model id, or a prefix with *, e.g. deepseek-*") });
  const pin = h("input", { class: "input mono", type: "number", min: 0, step: "0.01", placeholder: tr("输入", "Input") });
  const pout = h("input", { class: "input mono", type: "number", min: 0, step: "0.01", placeholder: tr("输出", "Output") });
  const pcache = h("input", { class: "input mono", type: "number", min: 0, step: "0.01", placeholder: tr("缓存读", "Cache read") });
  const pwrite = h("input", { class: "input mono", type: "number", min: 0, step: "0.01", placeholder: tr("缓存写入（5 分钟）", "Cache write (5 minutes)") });
  const pwrite1h = h("input", { class: "input mono", type: "number", min: 0, step: "0.01", placeholder: tr("缓存写入（1 小时）", "Cache write (1 hour)") });
  for (const input of [m, pin, pout, pcache, pwrite, pwrite1h]) input.setAttribute("aria-label", input.placeholder);
  const add = () => {
    const key = m.value.trim();
    if (!key || pin.value === "" || pout.value === "") { status = { ok: false, text: tr("填写模型和输入 / 输出价格", "Fill in the model and input / output prices") }; render(); return; }
    save({ prices: { ...user, [key]: { input: Number(pin.value), output: Number(pout.value), cacheRead: Number(pcache.value || 0), ...(pwrite.value === "" ? {} : { cacheWrite: Number(pwrite.value) }), ...(pwrite1h.value === "" ? {} : { cacheWrite1h: Number(pwrite1h.value) }) } } }, tr("价格已保存", "Price saved"));
  };
  fill(p,
    h("div", { class: "card" },
      h("h3", {}, tr("预算", "Budget")),
      h("div", { class: "meter" }, h("div", { class: "row small" }, h("span", {}, tr("今日已花费", "Spent today")), h("div", { class: "spacer" }),
        h("b", { class: "mono" }, `${data.costKnown === false ? "—" : usd(data.spentToday)}${data.budget.dailyUsd ? ` / ${usd(data.budget.dailyUsd)}` : ""}`)),
        data.budget.dailyUsd && data.costKnown !== false ? h("div", { class: `bar ${pct >= 100 ? "over" : pct >= 80 ? "near" : ""}` }, h("i", { style: `width:${pct}%` })) : null),
      h("div", { class: "grid-2 tight" },
        h("label", { class: "field" }, h("span", { class: "field-label" }, tr("每日预算（美元）", "Daily budget (USD)")), daily, h("span", { class: "muted small" }, tr("达到后，新的对话、任务和群组运行都会被拒绝，运行中的会在下一次模型调用后停下。", "Once reached, new chats, tasks and group runs are refused; running ones stop after their next model call."))),
        h("label", { class: "field" }, h("span", { class: "field-label" }, tr("单次运行上限（美元）", "Per-run limit (USD)")), perTask, h("span", { class: "muted small" }, tr("一次任务或群组运行花到这个数就停下。", "A task or group run stops when it costs this much.")))),
      h("div", { class: "row" }, h("div", { class: "spacer" }), h("button", { type: "button", class: "btn primary", onclick: () => save({ budget: { dailyUsd: Number(daily.value || 0), perTaskUsd: Number(perTask.value || 0) } }, tr("预算已保存", "Budget saved")) }, tr("保存预算", "Save budget")))),
    status ? h("div", { class: `status ${status.ok ? "ok" : "err"}` }, status.text) : null,
    h("div", { class: "card" },
      h("h3", {}, tr("模型价格（美元 / 百万 token）", "Model prices (USD per 1M tokens)")),
      h("span", { class: "muted small" }, tr("内置的是 Anthropic 官方 API 价格。其他服务商价格经常变、因账号而异，请按你的账单填写；没有价格的模型只统计 token，不算费用。", "Built-in entries are Anthropic's first-party API prices. Other providers change prices often and vary by account, so enter them from your bill; models without a price count tokens only.")),
      h("div", { class: "table-wrap" }, h("table", { class: "rules" },
        h("thead", {}, h("tr", {}, h("th", {}, tr("模型", "Model")), h("th", {}, tr("输入", "Input")), h("th", {}, tr("输出", "Output")), h("th", {}, tr("缓存读", "Cache read")), h("th", {}, tr("缓存写入（5 分钟）", "Cache write (5 minutes)")), h("th", {}, tr("缓存写入（1 小时）", "Cache write (1 hour)")), h("th", {}, tr("来源", "Source")), h("th", {}))),
        h("tbody", {}, ...[...data.prices].sort((a, b) => (a.source === b.source ? 0 : a.source === "user" ? -1 : 1)).map((x) => h("tr", {},
          h("td", { class: "mono" }, x.match), h("td", { class: "mono" }, `$${x.input}`), h("td", { class: "mono" }, `$${x.output}`), h("td", { class: "mono" }, `$${x.cacheRead}`), h("td", { class: "mono" }, x.cacheWrite === undefined ? "—" : `$${x.cacheWrite}`), h("td", { class: "mono" }, x.cacheWrite1h === undefined ? "—" : `$${x.cacheWrite1h}`),
          h("td", {}, h("span", { class: `spill ${x.source === "user" ? "ok" : "muted"}` }, x.source === "user" ? tr("你填写", "Yours") : tr("内置", "Built-in"))),
          h("td", {}, x.source === "user" ? h("button", { type: "button", class: "icon-btn", "aria-label": tr("删除", "Delete"), onclick: () => { const next = { ...user }; delete next[x.match]; save({ prices: next }, tr("已删除", "Removed")); } }, "×") : null)))))),
      h("div", { class: "composer-mini" }, m, pin, pout, pcache, pwrite, pwrite1h, h("button", { type: "button", class: "btn", onclick: add }, tr("添加 / 覆盖", "Add / override")))));
}

registerSettingsTab("budget", () => { load().catch((e) => { status = { ok: false, text: e.message }; render(); }); });
document.addEventListener("burt:lang", () => render());
