import { h, icon, ICONS } from "./api.js";
import { lang, tr } from "./i18n.js";
import { usd } from "./ui.js";

export const receiptIcon = ["M6 3l2 1.5L10 3l2 1.5L14 3l2 1.5L18 3v18l-2-1.5L14 21l-2-1.5L10 21l-2-1.5L6 21z", "M9 9h6M9 13h6M9 17h3"];
export const receiptLabel = () => tr("打印小票", "Print receipt");

function line(label, value, className = "") {
  return h("div", { class: className }, h("dt", {}, label), h("dd", {}, value));
}

export function openSpendReceipt(spend, project, trigger, stale) {
  const { dayStartedAt, timeZone, inputTokens, outputTokens, runCount, spentToday, costKnown, usageKnown, reportedCalls, dailyBudgetUsd, currency } = spend;
  const date = new Intl.DateTimeFormat(lang(), { dateStyle: "medium", timeZone }).format(dayStartedAt);
  const number = new Intl.NumberFormat(lang());
  const known = costKnown !== false;
  const recorded = count => reportedCalls || usageKnown ? number.format(count) : "—";
  const amount = spentToday > 0 && spentToday < 0.0001 ? "<$0.0001" : usd(spentToday);
  const dialog = h("dialog", { class: "spend-receipt-dialog", "aria-labelledby": "spend-receipt-title" });
  const close = h("button", { type: "button", class: "icon-btn", autofocus: true,
    "aria-label": tr("关闭", "Close"), onclick: () => dialog.close() }, icon(ICONS.close, 20));

  const paper = h("article", { class: "spend-receipt-paper" },
    h("header", {},
      h("strong", { class: "spend-receipt-brand" }, "Burt"),
      h("h2", { id: "spend-receipt-title" }, tr("今日花费小票", "Daily spend receipt")),
      h("p", { class: "spend-receipt-date" }, project ? `${date} · ${project}` : date)),
    h("dl", { class: "spend-receipt-lines" },
      line(tr("运行记录", "Recorded runs"), number.format(runCount)),
      line(tr("已记录的输入 Token", "Recorded input tokens"), recorded(inputTokens)),
      line(tr("已记录的输出 Token", "Recorded output tokens"), recorded(outputTokens))),
    h("dl", { class: "spend-receipt-lines" },
      line(tr("今日预估花费", "Today’s estimated spend"), known ? `${amount} ${currency}` : "—", "spend-receipt-total"),
      !known && spentToday > 0 ? line(tr("已计价花费", "Priced usage"), `${amount} ${currency}`) : null,
      line(tr("每日预算", "Daily budget"), dailyBudgetUsd > 0 ? `${usd(dailyBudgetUsd)} ${currency}` : tr("未设预算", "No budget set"))),
    !usageKnown ? h("p", { class: "spend-receipt-note" }, tr("部分调用未返回用量。", "Some calls did not report usage.")) : null,
    stale ? h("p", { class: "spend-receipt-note" }, tr("显示上次同步的数据。", "Showing the last synced figures.")) : null,
    !known && (usageKnown || reportedCalls) ? h("p", { class: "spend-receipt-note" }, tr("花费按已配置的费率估算，可能有用量无法计价。", "Spend is estimated at configured rates. Some usage may be unpriced.")) :
      known ? h("p", { class: "spend-receipt-note" }, tr("花费按已配置的费率估算。", "Spend is estimated at configured rates.")) : null);

  dialog.append(h("div", { class: "spend-receipt-printer" },
    h("div", { class: "spend-receipt-machine", "aria-hidden": "true" }, icon(receiptIcon, 20)),
    close,
    h("div", { class: "spend-receipt-feed" }, paper)));
  dialog.addEventListener("close", () => {
    dialog.remove();
    if (!trigger) window.close();
    else if (trigger.isConnected) trigger.focus();
  }, { once: true });
  document.body.append(dialog);
  dialog.showModal();
  return dialog;
}
