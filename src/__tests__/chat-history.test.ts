import { expect, it } from "vitest";
import type { Message } from "../core/types.js";
import { summarizeHistory } from "../web/chat-history.js";
import { referencePage, resolveChatReferences } from "../web/chat-references.js";
import { withChatReferences } from "../core/chat-references.js";
import { transcript } from "../web/compaction.js";

const conversation: Message[] = [
  { role: "user", content: "write the file" },
  {
    role: "assistant",
    content: [
      { type: "text", text: "Writing it now." },
      { type: "tool_use", id: "t1", name: "bash", input: { command: "echo sample > f" } },
    ],
  },
  { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
  { role: "assistant", content: [{ type: "text", text: "Done." }] },
];

it("keeps what the user saw and drops tool plumbing", () => {
  expect(summarizeHistory(conversation)).toEqual([
    { role: "user", text: "write the file", tools: [] },
    { role: "assistant", text: "Writing it now.", tools: ["bash"], toolStates: [{ id: "t1", name: "bash", status: "done", detail: { text: "echo sample > f" } }] },
    { role: "assistant", text: "Done.", tools: [] },
  ]);
});

it("preserves each turn's recorded model without assigning the current model to older turns", () => {
  const entries = summarizeHistory([
    { role: "assistant", content: "old reply" },
    { role: "assistant", content: "Qwen reply", model: "qwen3.7-plus" },
    { role: "assistant", content: "other reply", model: "MiniMax-M2.5" },
  ]);
  expect(entries.map(e => e.model)).toEqual([undefined, "qwen3.7-plus", "MiniMax-M2.5"]);
});

it("returns each message's recorded time and leaves older messages untimed", () => {
  const sent = Date.UTC(2026, 11, 4, 10, 11, 12), replied = sent + 4_250;
  const history = summarizeHistory([
    { role: "user", content: "old" },
    { role: "user", content: "new", createdAt: sent },
    { role: "assistant", content: "answer", createdAt: replied },
  ]);
  expect(history.map(message => message.createdAt)).toEqual([undefined, sent, replied]);
  expect(history[0]).not.toHaveProperty("createdAt");
});

it("keeps denied, failed, cancelled and unknown results distinct without exposing raw results", () => {
  const calls = ["denied", "failed", "cancelled", "missing"].map(id => ({ type: "tool_use" as const, id, name: "bash", input: {} }));
  const entries = summarizeHistory([
    { role: "assistant", content: calls },
    { role: "user", content: [
      { type: "tool_result", tool_use_id: "denied", content: "User denied permission for bash", is_error: true },
      { type: "tool_result", tool_use_id: "failed", content: "private tool output", is_error: true },
      { type: "tool_result", tool_use_id: "cancelled", content: "Tool execution cancelled", is_error: true },
    ] },
  ]);
  expect(entries[0].toolStates?.map(t => t.status)).toEqual(["denied", "error", "cancelled", "unknown"]);
  expect(JSON.stringify(entries)).not.toContain("private tool output");
});

it("shows the file path, hides credential-bearing commands and omits raw input fields and results", () => {
  const entries = summarizeHistory([{ role: "assistant", content: [
    { type: "tool_use", id: "file", name: "file_write", input: { file_path: "src/a.ts", content: "fixture-write-body" } },
    { type: "tool_use", id: "command", name: "bash", input: { command: "QWEN_API_KEY='fake-value' node ./script.mjs" } },
    { type: "tool_use", id: "request", name: "web_fetch", input: { url: "https://example.invalid/?password=fixture-secret" } },
  ] }]);
  expect(entries[0].toolStates?.map(tool => tool.detail)).toEqual([{ text: "src/a.ts" }, { redacted: true }, undefined]);
  expect(JSON.stringify(entries)).not.toMatch(/fixture-write-body|fake-value|fixture-secret|tool_result/);
});

it("keeps exact command spacing and line breaks without mislabeling compound commands", () => {
  const commands = ["ls   receipts", "ls && touch a", "printf 'ls receipts'\nls receipts"];
  const calls = commands.map((command, i) => ({
    type: "tool_use" as const, id: String(i), name: "bash", input: { command },
  }));
  const entries = summarizeHistory([{ role: "assistant", content: calls }]);
  expect(entries[0].toolStates?.map(tool => tool.action)).toEqual(["listFiles", undefined, undefined]);
  expect(entries[0].toolStates?.map(tool => tool.detail)).toEqual(commands.map(text => ({ text })));
});

it("returns only the most recent entries", () => {
  const many: Message[] = Array.from({ length: 10 }, (_, i) => ({ role: "user", content: `m${i}` }));
  expect(summarizeHistory(many, 3).map((e) => e.text)).toEqual(["m7", "m8", "m9"]);
});

it("resolves only the selected excerpt from saved text and keeps its provenance out of the model prompt", () => {
  const source: Message[] = [
    { role: "user", content: "Source title stays local" },
    { role: "assistant", content: [{ type: "thinking", thinking: "hidden reasoning" },
      { type: "text", text: "Before\r\nSelected excerpt\r\nAfter" },
      { type: "tool_use", id: "one", name: "bash", input: { command: "raw tool input" } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "one", content: "raw tool output" }] },
  ];
  const page = referencePage(source);
  expect(page.items).toHaveLength(2);
  const quote = page.items[1];
  const start = quote.text.indexOf("Selected excerpt");
  const selection = { sessionId: "source", id: quote.id, start, end: start + "Selected excerpt".length };
  const refs = resolveChatReferences([selection], "destination", () => source);
  expect(refs).toEqual([{ sessionId: "source", title: "Source title stays local", role: "assistant", text: "Selected excerpt" }]);
  const saved: Message = { role: "user", content: "Continue from this", chatReferences: refs };
  expect(summarizeHistory([saved])[0]).toMatchObject({ text: "Continue from this", references: refs });
  const prompt = JSON.stringify(withChatReferences(saved));
  expect(prompt).toContain("Selected excerpt");
  for (const omitted of ["Before", "After", "Source title stays local", "hidden reasoning", "raw tool input", "raw tool output"]) {
    expect(prompt).not.toContain(omitted);
  }
  expect(transcript([saved])).toContain("Selected excerpt");
  expect(() => resolveChatReferences([selection], "source", () => source)).toThrow("Invalid chat reference");
  expect(() => resolveChatReferences([selection], "destination", () => [])).toThrow("Chat reference has changed");
  expect(() => resolveChatReferences([selection], "destination", () => source.slice(1))).toThrow("Chat reference has changed");
  expect(() => resolveChatReferences([selection, selection], "destination", () => source)).toThrow("Invalid chat reference");
});

it("pages through older referenceable messages without returning summaries or exceeding the quote budget", () => {
  const messages: Message[] = Array.from({ length: 23 }, (_, i) => ({ role: "user", content: `message ${i}` }));
  messages.unshift({ role: "user", content: "[Summary of the earlier conversation]\nPrivate summary" });
  const recent = referencePage(messages);
  expect(recent.items).toHaveLength(20);
  expect(recent.items[0].text).toBe("message 3");
  expect(recent.next).not.toBeNull();
  const older = referencePage(messages, recent.next!);
  expect(older.items.map(item => item.text)).toEqual(["message 0", "message 1", "message 2"]);
  expect(older.next).toBeNull();

  const large: Message[] = [{ role: "user", content: "a".repeat(16_001) }, { role: "assistant", content: "b" }];
  const page = referencePage(large);
  expect(page.items[0].truncated).toBe(true);
  const selections = page.items.map(item => ({ sessionId: "long", id: item.id, start: 0, end: item.text.length }));
  expect(() => resolveChatReferences(selections, "destination", () => large)).toThrow("Invalid chat reference");
});
