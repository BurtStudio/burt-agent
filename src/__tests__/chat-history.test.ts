import { expect, it } from "vitest";
import type { Message } from "../core/types.js";
import { summarizeHistory } from "../web/chat-history.js";

const conversation: Message[] = [
  { role: "user", content: "write the file" },
  {
    role: "assistant",
    content: [
      { type: "text", text: "Writing it now." },
      { type: "tool_use", id: "t1", name: "bash", input: { command: "echo secret-ish > f" } },
    ],
  },
  { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
  { role: "assistant", content: [{ type: "text", text: "Done." }] },
];

it("keeps what the user saw and drops tool plumbing", () => {
  expect(summarizeHistory(conversation)).toEqual([
    { role: "user", text: "write the file", tools: [] },
    { role: "assistant", text: "Writing it now.", tools: ["bash"], toolStates: [{ id: "t1", name: "bash", status: "done" }] },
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

it("never sends raw tool input or results to the browser", () => {
  const json = JSON.stringify(summarizeHistory(conversation));
  expect(json).not.toContain("secret-ish");
  expect(json).not.toContain("tool_result");
});

it("returns only the most recent entries", () => {
  const many: Message[] = Array.from({ length: 10 }, (_, i) => ({ role: "user", content: `m${i}` }));
  expect(summarizeHistory(many, 3).map((e) => e.text)).toEqual(["m7", "m8", "m9"]);
});
