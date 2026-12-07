import { createHash } from "node:crypto";
import type { ChatReference, Message } from "../core/types.js";
import { textOf } from "./chat-history.js";
import { isValidSessionId, sessionTitle } from "./session-store.js";

const MAX_ITEMS = 12;
const MAX_CHARS = 16_000;
const PAGE_SIZE = 20;

interface ReferencePreview {
  id: string;
  role: ChatReference["role"];
  text: string;
  truncated: boolean;
}

function preview(message: Message | undefined, index: number): ReferencePreview | null {
  if (!message || (message.role !== "user" && message.role !== "assistant")) return null;
  const content = textOf(message.content).replace(/\r\n?/g, "\n");
  if (!content.trim() || content.startsWith("[Summary of the earlier conversation]") ||
      content === "Understood — continuing from this summary.") return null;
  const text = content.slice(0, MAX_CHARS);
  const hash = createHash("sha256").update(message.role).update("\0").update(text).digest("base64url");
  return { id: `${index}.${hash}`, role: message.role, text, truncated: text.length < content.length };
}

export function referencePage(messages: Message[], before = messages.length) {
  const items: ReferencePreview[] = [];
  let next: number | null = null;
  for (let index = Math.min(before, messages.length) - 1; index >= 0; index--) {
    const item = preview(messages[index], index);
    if (!item) continue;
    if (items.length === PAGE_SIZE) { next = index + 1; break; }
    items.push(item);
  }
  return { title: sessionTitle(messages), items: items.reverse(), next, maxItems: MAX_ITEMS, maxChars: MAX_CHARS };
}

export class ChatReferenceError extends Error {
  constructor(readonly stale = false) { super(stale ? "Chat reference has changed." : "Invalid chat reference."); }
}

/** Resolve only the selected saved text in the destination project's session store. */
export function resolveChatReferences(
  raw: unknown,
  destinationId: string,
  load: (id: string) => Message[],
): ChatReference[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > MAX_ITEMS) throw new ChatReferenceError();
  const sources = new Map<string, { messages: Message[]; title: string }>();
  const seen = new Set<string>();
  let total = 0;
  return raw.map(selection => {
    const { sessionId, id, start, end } = (selection ?? {}) as Record<string, unknown>;
    if (typeof sessionId !== "string" || !isValidSessionId(sessionId) || sessionId === destinationId ||
        typeof id !== "string" || !Number.isSafeInteger(start) || !Number.isSafeInteger(end)) throw new ChatReferenceError();
    const match = /^(\d{1,12})\.[A-Za-z0-9_-]{43}$/.exec(id);
    if (!match) throw new ChatReferenceError();
    let source = sources.get(sessionId);
    if (!source) {
      const messages = load(sessionId);
      source = { messages, title: sessionTitle(messages) };
      sources.set(sessionId, source);
    }
    const index = Number(match[1]);
    const item = preview(source.messages[index], index);
    if (!item || item.id !== id) throw new ChatReferenceError(true);
    const from = start as number, to = end as number;
    if (from < 0 || to <= from || to > item.text.length) throw new ChatReferenceError();
    const text = item.text.slice(from, to);
    const key = `${sessionId}/${id}/${from}/${to}`;
    total += text.length;
    if (!text.trim() || total > MAX_CHARS || seen.has(key)) throw new ChatReferenceError();
    seen.add(key);
    return { sessionId, title: source.title, role: item.role, text };
  });
}
