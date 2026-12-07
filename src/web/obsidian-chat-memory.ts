import { basename } from "node:path";
import { obsidianMemory } from "../../desktop/obsidian-memory.mjs";

const normalize = (value: string) => value.normalize("NFKC").toLowerCase();
const slug = (value: string) => normalize(value).replace(/[^\p{L}\p{N}]+/gu, "");
const segmenter = new Intl.Segmenter("zh", { granularity: "word" });
const common = new Set("a an and are can could do for from how i in is it me of on or our please that the this to us use was what when where which who why will with would you about project previous memory chat 这个 那个 为了 项目 你好 可以 怎么 什么 哪些 有没有 是否 我们 你们 之前 帮我 关于 记忆 记住 一下".split(" "));
const containsCredential = (value: string) => /(?:api[ _-]?key|password|secret|token|密码|密钥|令牌|私钥)\s*[:=：]|-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk-[A-Za-z\d_-]{16,}|gh[pousr]_[A-Za-z\d]{20,})\b/i.test(value);
const excludedNote = /(?:^|\/)(?:archive|agent-drafts|personal|maintenance)(?:\/|$)|\.sync-conflict-/i;

export function explicitMemoryFact(text: string): string | undefined {
  const match = text.trim().match(/^(?:(?:请(?:你|帮我)?\s*)?记住\s*[:：，,]?\s*|(?:please\s+)?remember(?:\s+that)?(?:\s*[:：]\s*|\s+)|(?:これを)?覚えて(?:おいて)?\s*[:：]\s*)(.+)$/isu);
  const fact = match?.[1].trim();
  if (!fact || /^(?:(?:刚才|上面|前面|这件事|这个|上次|这些)(?:的|说的|提到的|内容|决定|约定|偏好|规则|信息)*[。！!\s]*$|(?:this|that|it|the above|the last (?:decision|message))[.!\s]*$)/i.test(fact)) return undefined;
  return fact;
}

export function asksToRemember(text: string): boolean {
  return !!explicitMemoryFact(text) || /^(?:请(?:你|帮我)?\s*)?记住(?:[：:，,\s]|刚才|这个|这些|之前|$)|(?:请|帮我|把).{0,100}(?:记住|写进记忆)[。！!\s]*$|^(?:please\s+)?remember\b|覚えて(?:おいて)?[。！!\s]*$/iu.test(text.trim());
}

export function obsidianChatMemory(dataDir: string, cwd: string) {
  const vault = obsidianMemory(dataDir);
  const project = basename(cwd);
  const projectKey = slug(project);
  const noteKey = (path: string) => slug(basename(path, ".md"));
  const projectFile = (paths: string[]) => paths.find(path => path.startsWith("projects/") && noteKey(path) === projectKey)
    ?? paths.find(path => !path.includes("/") && noteKey(path) === projectKey);

  return {
    configured: vault.configured,
    references(query: string): { path: string; excerpt: string }[] {
      const terms = [...new Set([...segmenter.segment(normalize(query))].filter(word => word.isWordLike)
        .map(word => word.segment).filter(word => word.length >= 2 && !common.has(word)))].slice(0, 24);
      if (!terms.length || !projectKey) return [];
      try {
        const paths = vault.list().notes.filter(path => !excludedNote.test(path));
        const primary = projectFile(paths);
        const nearby = paths.filter(path => path.startsWith("projects/") && normalize(basename(path)).startsWith(normalize(project) + "-"));
        const shared = paths.filter(path => path === "preferences.md" || /^(?:knowledge|lessons)\//.test(path));
        const candidates = [...new Set([...(primary ? [primary] : []), ...nearby, ...shared])].slice(0, 32);
        const matches = [];
        for (const path of candidates) {
          let note;
          try { note = vault.read(path).note; } catch { continue; }
          for (const paragraph of note.text.split(/\r?\n\s*\r?\n/)) {
            const text = paragraph.trim();
            if (text.length < 12 || !text || containsCredential(text)) continue;
            const hay = normalize(text);
            const hits = terms.filter(term => hay.includes(term));
            if (!hits.length || (hits.length < 2 && hits[0].length < 4 && path !== primary)) continue;
            const offset = Math.max(0, Math.min(...hits.map(term => hay.indexOf(term))) - 140);
            const excerpt = (offset ? "…" : "") + text.slice(offset, offset + 620) + (text.length > offset + 620 ? "…" : "");
            matches.push({ path, excerpt, score: hits.reduce((n, word) => n + Math.min(word.length, 12), 0) * 4 + (path === primary ? 4 : 0) });
          }
        }
        const seen = new Set<string>();
        return matches.sort((a, b) => b.score - a.score).filter(item => {
          if (seen.has(item.path)) return false;
          seen.add(item.path); return true;
        }).slice(0, 3).map(({ path, excerpt }) => ({ path, excerpt }));
      } catch { return []; }
    },
    propose(input: string, personal = false) {
      const text = input.trim().replace(/\s+/g, " ");
      if (!text || text.length > 1000) throw Error("OBSIDIAN_MEMORY_LENGTH");
      if (containsCredential(text)) throw Error("OBSIDIAN_MEMORY_SECRET");
      const { folder, notes } = vault.list();
      if (!folder || !projectKey) throw Error("OBSIDIAN_UNAVAILABLE");
      const paths = notes.filter(path => !excludedNote.test(path));
      const existing = personal ? paths.find(path => path === "preferences.md") : projectFile(paths);
      const slugFile = normalize(project).replace(/[^\p{L}\p{N}-]+/gu, "-").replace(/^-+|-+$/g, "") + ".md";
      const path = existing ?? (personal ? "preferences.md" : (paths.some(file => file.startsWith("projects/")) ? "projects/" : "") + slugFile);
      const note = existing ? vault.read(path).note : null;
      const before = note?.text ?? `# ${personal ? "Preferences" : project}\n`;
      const eol = before.includes("\r\n") && !/(?<!\r)\n/.test(before) ? "\r\n" : "\n";
      const entry = `- ${text}`;
      const next = before.split(/\r?\n/).some(line => line === entry) ? before
        : before + (before.endsWith(eol + eol) ? "" : before.endsWith(eol) ? eol : eol + eol) + entry + eol;
      return { path, text, createsFile: !note, write() {
        if (vault.folder() !== folder) throw Error("OBSIDIAN_CHANGED");
        if (note) vault.save(path, note.revision, next);
        else vault.create(folder, path, next);
      } };
    },
  };
}
