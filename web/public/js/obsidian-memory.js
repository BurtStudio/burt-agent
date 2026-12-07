import { h } from "./api.js";
import { tr, translateError } from "./i18n.js";
import { fill } from "./ui.js";

export function obsidianMemoryPanel(saveSelection) {
  const bridge = window.parent.burtMacDesktop?.obsidianMemory;
  if (!bridge || window.parent === window) return null;

  const panel = h("section", { class: "card", id: "obsidian-memory" });
  let library = { folder: null, notes: [] };
  let note = null, draft = "", search = "", feedback = null;
  let busy = false, conflict = false;
  const dirty = () => note && draft !== note.text.replace(/\r\n/g, "\n");
  const openNote = next => {
    note = next;
    draft = next?.text.replace(/\r\n/g, "\n") ?? "";
    conflict = false;
  };
  const updateLibrary = next => {
    if (next.folder !== library.folder) { openNote(null); search = ""; }
    library = next;
  };
  async function action(key, input, onSuccess, message) {
    if (busy) return;
    busy = true;
    feedback = null;
    render();
    try {
      const result = key === "selection" ? await saveSelection(input) : await bridge(key, input);
      if (result?.error) throw Error(result.error);
      if (result?.canceled) return;
      onSuccess?.(result);
      if (message) feedback = { text: message, ok: true };
    } catch (error) {
      if (error.message === "OBSIDIAN_CHANGED") conflict = true;
      feedback = { text: translateError(error.message) };
    } finally { busy = false; render(); }
  }

  function render() {
    const folder = library.folder;
    const noteSelect = h("select", { class: "input", id: "obsidian-note", disabled: busy || dirty(), onchange: event => {
      const path = event.target.value;
      if (path) void action("read", { path }, result => openNote(result.note));
      else { openNote(null); feedback = null; render(); }
    } });
    function filterNotes() {
      const term = search.trim().toLowerCase();
      noteSelect.replaceChildren(h("option", { value: "" }, tr("选择笔记", "Choose a note")),
        ...library.notes.filter(path => !term || path.toLowerCase().includes(term) || path === note?.path)
          .map(path => h("option", { value: path, selected: path === note?.path }, path)));
    }
    filterNotes();
    const editor = h("textarea", { class: "input mono", id: "obsidian-note-text", rows: 12,
      value: draft, spellcheck: "false", disabled: busy, oninput: event => { draft = event.target.value; syncButtons(); }, onselect: () => syncButtons() });
    const selected = () => editor.value.slice(editor.selectionStart, editor.selectionEnd).trim();
    const save = h("button", { type: "button", class: "btn small primary", onclick: () => void action("save", {
      path: note.path, revision: note.revision, text: draft,
    }, result => openNote(result.note), tr("已保存到 Obsidian。", "Saved to Obsidian.")) }, tr("保存到 Obsidian", "Save to Obsidian"));
    const use = h("button", { type: "button", class: "btn small", onclick: () => void action("selection", selected(), null,
      tr("选中的内容已加入项目记忆。", "Selection saved to project memory.")) }, tr("将选中文本存为项目记忆", "Save selection as project memory"));
    const reload = h("button", { type: "button", class: "btn small", onclick: () => void action("read", { path: note.path }, result => openNote(result.note)) },
      tr("重新读取原文件", "Reload from disk"));
    const discard = h("button", { type: "button", class: "btn small", onclick: () => {
      openNote(note); feedback = null; render();
    } }, tr("放弃本次编辑", "Discard edits"));
    const link = h("button", { type: "button", class: "btn small", onclick: () => void action("link", null, updateLibrary) }, folder
      ? tr("更换目录", "Change folder") : tr("选择记忆目录", "Choose memory folder"));
    const refresh = h("button", { type: "button", class: "btn small", onclick: () => void action("list", null, updateLibrary) }, tr("刷新列表", "Refresh list"));
    function syncButtons() {
      const hasEdits = dirty();
      const length = selected().length;
      save.disabled = busy || !hasEdits || conflict;
      use.disabled = busy || length === 0 || length > 1000;
      link.disabled = refresh.disabled = noteSelect.disabled = busy || Boolean(hasEdits);
      reload.disabled = busy || Boolean(hasEdits);
      discard.hidden = !hasEdits;
      discard.disabled = busy;
    }
    syncButtons();
    fill(panel,
      h("div", { class: "row wrap" }, h("h3", {}, "Obsidian"), h("div", { class: "spacer" }), folder ? refresh : null, link),
      folder ? h("span", { class: "muted small", title: folder }, folder) : h("p", { class: "muted small" },
        tr("选择 Obsidian 的记忆目录，即可读取和更新其中的 Markdown 笔记。", "Choose an Obsidian memory folder to read and update its Markdown notes.")),
      feedback ? h("p", { role: "status", class: feedback.ok ? "muted small" : "status err" }, feedback.text) : null,
      folder ? h("div", { class: "col gap" },
        h("input", { type: "search", class: "input", value: search, disabled: busy, placeholder: tr("按名称或路径查找笔记", "Find a note by name or path"),
          "aria-label": tr("查找笔记", "Find notes"), oninput: event => { search = event.target.value; filterNotes(); } }),
        h("label", { class: "field" }, h("span", { class: "field-label" }, tr("笔记", "Note")), noteSelect),
        library.limited ? h("p", { class: "muted small" }, tr("目录中的笔记较多。可选择一个子目录来查看其中的笔记。", "This folder has many notes. Choose a subfolder to browse the notes in it.")) : null,
        library.notes.length ? null : h("p", { class: "muted small" }, tr("此目录中暂无 Markdown 笔记。", "No Markdown notes in this folder yet.")),
        note ? h("div", { class: "col gap" },
          h("label", { class: "field" }, h("span", { class: "field-label" }, tr("Markdown 原文", "Markdown text")), editor),
          h("div", { class: "row wrap" }, use, h("div", { class: "spacer" }), reload, discard, save),
          h("p", { class: "muted small" }, tr("可选中最多 1000 字，存为当前项目的长期记忆。", "Select up to 1,000 characters to save as long-term memory for this project."))) : null) : null);
  }
  document.addEventListener("burt:lang", render);
  void action("list", null, updateLibrary);
  return panel;
}
