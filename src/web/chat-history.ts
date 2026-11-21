/**
 * Compact, display-only view of a stored conversation for the web UI.
 * Tool results and raw tool inputs stay on the server; the browser only needs
 * what the user saw: who said what, and which tools ran.
 */

import type { ContentBlock, Message } from "../core/types.js";

export interface HistoryEntry {
  role: "user" | "assistant";
  text: string;
  tools: string[];
  model?: string;
  toolStates?: { id: string; name: string; status: "done" | "error" | "denied" | "cancelled" | "unknown" }[];
}

function textOf(content: string | ContentBlock[]): string {
  if (typeof content === "string") return content;
  return content
    .filter((b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text")
    .map((b) => b.text)
    .join("");
}

function toolsOf(content: string | ContentBlock[]): string[] {
  if (typeof content === "string") return [];
  return content
    .filter((b): b is Extract<ContentBlock, { type: "tool_use" }> => b.type === "tool_use")
    .map((b) => b.name);
}

export function summarizeHistory(messages: Message[], limit = 200): HistoryEntry[] {
  const out: HistoryEntry[] = [];
  const results = new Map<string, Extract<ContentBlock, { type: "tool_result" }>>();
  for (const m of messages) if (Array.isArray(m.content)) for (const b of m.content) {
    if (b.type === "tool_result") results.set(b.tool_use_id, b);
  }
  for (const m of messages) {
    if (m.role !== "user" && m.role !== "assistant") continue;
    const text = textOf(m.content);
    const tools = m.role === "assistant" ? toolsOf(m.content) : [];
    // A user message made only of tool results is plumbing, not something the user typed.
    if (!text.trim() && tools.length === 0) continue;
    const entry: HistoryEntry = { role: m.role, text, tools };
    if (m.role === "assistant" && m.model) entry.model = m.model;
    if (m.role === "assistant" && Array.isArray(m.content) && tools.length) {
      entry.toolStates = m.content.filter((b): b is Extract<ContentBlock, { type: "tool_use" }> => b.type === "tool_use").map(b => {
        const result = results.get(b.id);
        const detail = result && textOf(result.content);
        const status = !result ? "unknown" : !result.is_error ? "done" : /cancelled|canceled/i.test(detail || "") ? "cancelled" : /permission.*denied|denied.*permission|user denied/i.test(detail || "") ? "denied" : "error";
        return { id: b.id, name: b.name, status };
      });
    }
    out.push(entry);
  }
  return out.slice(-limit);
}
