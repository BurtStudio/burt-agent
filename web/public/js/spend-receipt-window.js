import { lang, tr } from "./i18n.js";
import { openSpendReceipt } from "./spend-receipt.js";

const receipt = await window.burtSpendReceipt?.read();
if (receipt) {
  document.documentElement.lang = lang();
  document.title = tr("今日花费小票", "Daily spend receipt");
  const show = () => {
    if (document.hidden) return;
    document.removeEventListener("visibilitychange", show);
    openSpendReceipt(receipt.spend, receipt.project, null, receipt.stale);
  };
  document.addEventListener("visibilitychange", show);
  show();
}
