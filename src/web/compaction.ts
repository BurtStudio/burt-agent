/**
 * Conversation compaction for the web chat.
 *
 * Older turns are replaced by a structured summary (goal, decisions, to-dos, referenced
 * files) so long sessions keep the facts that matter without the play-by-play. The most
 * recent turns are kept verbatim. The cut always lands on a plain user message so a
 * tool call is never separated from its result.
 */
import type { Message } from "../core/types.js";
import { withChatReferences } from "../core/chat-references.js";

export interface SessionSummary {
  at: number;
  goal: string;
  decisions: string[];
  todos: string[];
  files: string[];
  compacted: number;
}

export const SUMMARY_MARKER = "【需要压缩的对话】";
export const AUTO_COMPACT_RATIO = 0.8;

const isPlainUser = (m: Message) =>
  m.role === "user" && (typeof m.content === "string" || m.content.every((b) => b.type === "text"));

/** Index where the kept tail starts, or -1 when there is nothing worth compacting. */
export function findCut(messages: Message[], keepTail = 6): number {
  for (let i = messages.length - keepTail; i >= 2; i--) {
    if (i < messages.length && isPlainUser(messages[i])) return i;
  }
  return -1;
}

function textOfBlock(b: Message["content"] extends string | (infer B)[] ? B : never): string {
  const o = b as { type: string; text?: string; name?: string; input?: unknown; content?: unknown };
  if (o.type === "text") return o.text ?? "";
  if (o.type === "tool_use") return `[tool ${o.name}] ${JSON.stringify(o.input ?? {}).slice(0, 300)}`;
  if (o.type === "tool_result") {
    const c = typeof o.content === "string" ? o.content : JSON.stringify(o.content ?? "");
    return `[result] ${c.slice(0, 300)}`;
  }
  return "";
}

/** Plain-text transcript of the given messages, capped to `max` characters (keeps the end). */
export function transcript(messages: Message[], max = 60_000): string {
  const lines = messages.map(withChatReferences).map((m) => {
    const body = typeof m.content === "string" ? m.content : m.content.map((b) => textOfBlock(b)).filter(Boolean).join("\n");
    return `${m.role === "user" ? "USER" : "ASSISTANT"}: ${body}`;
  });
  const t = lines.join("\n\n");
  return t.length > max ? "…\n" + t.slice(-max) : t;
}

export function summaryPrompt(messages: Message[]): string {
  return `${SUMMARY_MARKER}\n${transcript(messages)}\n\n` +
    "Summarize this conversation so work can continue without it. Reply with JSON only: " +
    '{"goal":"one sentence","decisions":["…"],"todos":["…"],"files":["paths that were read or changed"]}. ' +
    "Keep decisions and to-dos concrete; drop exploration details. Use the conversation's language.";
}

function strings(v: unknown, max = 12): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && !!x.trim()).map((x) => x.trim().slice(0, 300)).slice(0, max) : [];
}

/** Parse the model's reply; falls back to using the text as the goal. */
export function parseSummary(text: string, compacted: number): SessionSummary {
  const m = /```(?:json)?\s*([\s\S]*?)```/.exec(text) ?? /(\{[\s\S]*\})/.exec(text);
  let o: Record<string, unknown> = {};
  if (m) { try { o = JSON.parse(m[1]) as Record<string, unknown>; } catch { o = {}; } }
  const goal = typeof o.goal === "string" && o.goal.trim() ? o.goal.trim().slice(0, 400) : text.trim().slice(0, 400);
  return { at: Date.now(), goal, decisions: strings(o.decisions), todos: strings(o.todos), files: strings(o.files, 30), compacted };
}

export function summaryMessage(s: SessionSummary): string {
  const list = (title: string, xs: string[]) => (xs.length ? `\n${title}\n${xs.map((x) => `- ${x}`).join("\n")}` : "");
  return `[Summary of the earlier conversation]\nGoal: ${s.goal}` + list("Decisions:", s.decisions) + list("To-do:", s.todos) +
    list("Files referenced (re-read when needed):", s.files);
}

/** Replace everything before the cut with the summary; returns the new history. */
export function applySummary(messages: Message[], cut: number, s: SessionSummary): Message[] {
  return [
    { role: "user", content: summaryMessage(s) },
    { role: "assistant", content: "Understood — continuing from this summary." },
    ...messages.slice(cut),
  ];
}
