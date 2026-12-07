/**
 * Compact, display-only view of a stored conversation for the web UI.
 * Only send display details for the selected chat. Keep full tool input
 * objects and results out of the history projection.
 */

import type { ChatLink, ChatReference, ContentBlock, Message } from "../core/types.js";
import { toolActivity, toolDisplayDetail, type ToolActivity, type ToolDisplayDetail } from "./tool-activity.js";

export interface HistoryEntry {
  role: "user" | "assistant";
  text: string;
  tools: string[];
  createdAt?: number;
  model?: string;
  references?: ChatReference[];
  chatLink?: ChatLink;
  toolStates?: { id: string; name: string; action?: ToolActivity; detail?: ToolDisplayDetail; status: "done" | "error" | "denied" | "cancelled" | "unknown" }[];
}

export function textOf(content: string | ContentBlock[]): string {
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
    if (typeof m.createdAt === "number" && Number.isFinite(m.createdAt)) entry.createdAt = m.createdAt;
    if (m.role === "user" && m.chatReferences?.length) entry.references = m.chatReferences;
    if (m.chatLink) entry.chatLink = m.chatLink;
    if (m.role === "assistant" && m.model) entry.model = m.model;
    if (m.role === "assistant" && Array.isArray(m.content) && tools.length) {
      entry.toolStates = m.content.filter((b): b is Extract<ContentBlock, { type: "tool_use" }> => b.type === "tool_use").map(b => {
        const result = results.get(b.id);
        const resultText = result && textOf(result.content);
        const status = !result ? "unknown" : !result.is_error ? "done" : /cancelled|canceled/i.test(resultText || "") ? "cancelled" : /permission.*denied|denied.*permission|user denied/i.test(resultText || "") ? "denied" : "error";
        const action = toolActivity(b.name, b.input);
        const detail = toolDisplayDetail(b.name, b.input);
        return { id: b.id, name: b.name, status, ...(action && action !== "command" ? { action } : {}), ...(detail ? { detail } : {}) };
      });
    }
    out.push(entry);
  }
  return out.slice(-limit);
}
