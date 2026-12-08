import { h } from "./api.js";

const spans = { paragraph: "p", strong: "strong", em: "em", del: "del", blockquote: "blockquote" };
const alignments = new Set(["left", "center", "right"]);
let parser;

function render(token) {
  const children = () => token.tokens?.map(render) ?? [token.text];
  if (Object.hasOwn(spans, token.type)) return h(spans[token.type], {}, children());
  switch (token.type) {
    case "text": return token.tokens ? h("span", {}, children()) : token.text;
    case "escape": return token.text;
    case "space": return null;
    case "br": return h("br");
    case "hr": return h("hr");
    case "codespan": return h("code", {}, token.text);
    case "code": return h("pre", { tabindex: "0" }, h("code", {}, token.text));
    case "heading": return h("h" + Math.min(6, token.depth + 2), {}, children());
    case "list": return h(token.ordered ? "ol" : "ul", { start: token.ordered ? token.start : null },
      token.items.map(item => h("li", {}, item.tokens.map(render))));
    case "table": {
      const cells = (row, tag) => row.map((cell, index) => h(tag, {
        align: alignments.has(token.align[index]) ? token.align[index] : null,
        scope: tag === "th" ? "col" : null,
      }, cell.tokens.map(render)));
      return h("div", { class: "chat-table-scroll", tabindex: "0" },
        h("table", {}, h("thead", {}, h("tr", {}, cells(token.header, "th"))),
          h("tbody", {}, token.rows.map(row => h("tr", {}, cells(row, "td"))))));
    }
    case "link": {
      let url;
      try { url = new URL(token.href); } catch {}
      return url && (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password
        ? h("a", { href: url.href, target: "_blank", rel: "noopener noreferrer" }, children())
        : h("span", {}, children());
    }
    case "image": return token.text;
    // Model-supplied markup stays text. Never interpret it as DOM.
    default: return token.raw;
  }
}

export function formatChatMarkdown(node) {
  const source = node.textContent;
  if (!source || !/[`*_[<|#>~\n]/.test(source)) return;
  parser ??= import("../assets/marked.js");
  return parser.then(({ marked }) => {
    const fragment = new DocumentFragment();
    for (const token of marked.lexer(source, { gfm: true })) {
      const rendered = render(token);
      if (rendered != null) fragment.append(rendered);
    }
    node.classList.add("chat-markdown");
    node.replaceChildren(fragment);
  }).catch(() => {});
}
