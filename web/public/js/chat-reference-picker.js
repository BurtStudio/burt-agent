import { getJson, h } from "./api.js";
import { t } from "./i18n.js";

const key = ({ sessionId, id }) => `${sessionId}/${id}`;
export const referenceAuthor = role => role === "user" ? t("reference.you") : "Burt";
export const closeChatReferencePicker = () => document.querySelector("#chat-reference-picker[open]")?.close();

/** Edit a copy of the draft; only Apply attaches selected text to the composer. */
export function showChatReferencePicker(destination, draft, apply) {
  closeChatReferencePicker();
  const selected = new Map(draft.map(quote => [key(quote), quote]));
  const source = h("select", { id: "chat-reference-source", class: "input", disabled: true });
  const list = h("div", { class: "chat-reference-messages" });
  const status = h("p", { class: "small muted", role: "status" }, t("reference.loading"));
  const error = h("p", { class: "small", role: "alert", hidden: true });
  const insert = h("button", { id: "chat-reference-insert", type: "button", class: "btn primary", onclick: () => {
    apply([...selected.values()]);
    dialog.close();
  } });
  const older = h("button", { id: "chat-reference-older", type: "button", class: "btn small", hidden: true,
    onclick: () => void loadPage(next) }, t("reference.older"));
  const dialog = h("dialog", { class: "chat-reference-dialog", id: "chat-reference-picker", "aria-labelledby": "chat-reference-title" },
    h("h2", { id: "chat-reference-title" }, t("reference.title")),
    h("label", { for: source.id }, t("reference.source")), source, older, list, status, error,
    h("div", { class: "chat-reference-actions" },
      h("button", { type: "button", class: "btn", onclick: () => dialog.close() }, t("reference.cancel")), insert));
  let next = null, request;
  const catalog = new AbortController();
  dialog.addEventListener("close", () => {
    catalog.abort();
    request?.abort();
    dialog.remove();
  });

  function sync() {
    insert.textContent = t("reference.insert", { count: selected.size });
    insert.disabled = selected.size === 0;
  }

  function showError(text) {
    error.textContent = text;
    error.hidden = !text;
  }

  function messageRow(message, page, sessionId) {
    const item = { id: message.id, sessionId, role: message.role, title: page.title };
    const checkbox = h("input", { type: "checkbox", checked: selected.has(key(item)) });
    const excerpt = h("span", { class: "muted small" });
    const text = h("textarea", { class: "chat-reference-text", readonly: true, rows: 3,
      "aria-label": t("reference.messageText"), value: message.text });
    function currentSelection() {
      const quote = selected.get(key(item));
      checkbox.checked = Boolean(quote);
      excerpt.textContent = quote && (quote.start > 0 || quote.end < message.text.length) ? t("reference.partial") : "";
    }
    function choose(start, end) {
      const value = message.text.slice(start, end);
      if (!value.trim()) { showError(t("reference.selectText")); currentSelection(); return; }
      const total = [...selected.values()].reduce((sum, quote) => sum + quote.text.length, 0);
      const previous = selected.get(key(item));
      if ((!previous && selected.size >= page.maxItems) || total - (previous?.text.length ?? 0) + value.length > page.maxChars) {
        showError(t("reference.limit", { items: page.maxItems, chars: page.maxChars }));
      } else {
        selected.set(key(item), { ...item, start, end, text: value });
        showError("");
      }
      currentSelection();
      sync();
    }
    checkbox.addEventListener("change", () => {
      if (checkbox.checked) choose(0, message.text.length);
      else { selected.delete(key(item)); showError(""); currentSelection(); sync(); }
    });
    currentSelection();
    return h("article", { class: "chat-reference-message" },
      h("label", {}, checkbox, referenceAuthor(message.role), excerpt), text,
      message.truncated ? h("span", { class: "muted small" }, t("reference.truncated")) : null,
      h("button", { type: "button", class: "btn small chat-reference-excerpt",
        onclick: () => choose(text.selectionStart, text.selectionEnd) }, t("reference.useSelection")));
  }

  async function loadPage(before = null) {
    request?.abort();
    const controller = new AbortController();
    request = controller;
    const sessionId = source.value;
    const query = new URLSearchParams({ sessionId });
    if (before !== null) query.set("before", before);
    else { list.replaceChildren(); older.hidden = true; next = null; }
    older.disabled = true;
    showError("");
    status.textContent = t("reference.loading");
    try {
      const page = await getJson(`/api/chat/reference-source?${query}`, { signal: controller.signal });
      if (controller.signal.aborted) return;
      list.prepend(...page.items.map(message => messageRow(message, page, sessionId)));
      next = page.next;
      older.hidden = next === null;
      status.textContent = list.children.length ? "" : t("reference.noMessages");
    } catch {
      if (!controller.signal.aborted) status.textContent = t("reference.loadFailed");
    } finally {
      if (request === controller) older.disabled = false;
    }
  }

  source.addEventListener("change", () => void loadPage());
  document.body.append(dialog);
  sync();
  dialog.showModal();
  void getJson("/api/chat/sessions?all=1", { signal: catalog.signal }).then(({ sessions }) => {
    if (catalog.signal.aborted) return;
    const choices = sessions.filter(chat => chat.id !== destination && chat.messages > 0);
    if (!choices.length) { status.textContent = t("reference.noChats"); return; }
    source.replaceChildren(...choices.map(chat => h("option", { value: chat.id }, chat.title || t("reference.untitled"))));
    if (draft.length && choices.some(chat => chat.id === draft[0].sessionId)) source.value = draft[0].sessionId;
    source.disabled = false;
    source.focus();
    void loadPage();
  }).catch(() => {
    if (!catalog.signal.aborted) status.textContent = t("reference.loadFailed");
  });
}
