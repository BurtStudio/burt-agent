import { describe, expect, it } from "vitest";
import type { Message } from "../core/types.js";
import { applySummary, findCut, parseSummary, summaryPrompt } from "../web/compaction.js";

const convo = (): Message[] => [
  { role: "user", content: "add a test" },
  { role: "assistant", content: [{ type: "text", text: "ok" }, { type: "tool_use", id: "t1", name: "bash", input: { command: "ls" } }] },
  { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "a.js" }] },
  { role: "assistant", content: "done" },
  { role: "user", content: "now the login page" },
  { role: "assistant", content: "sure" },
  { role: "user", content: "and docs" },
  { role: "assistant", content: [{ type: "tool_use", id: "t2", name: "bash", input: { command: "cat README.md" } }] },
  { role: "user", content: [{ type: "tool_result", tool_use_id: "t2", content: "# readme" }] },
  { role: "assistant", content: "updated" },
] as Message[];

describe("compaction", () => {
  it("cuts on a plain user message, never on a tool result", () => {
    const m = convo();
    const cut = findCut(m, 4);
    expect(cut).toBe(6);
    expect(findCut(m, 5)).toBe(4); // index 5 is an assistant turn, so it steps back to the user message before it
    expect(m[cut].role).toBe("user");
    expect(typeof m[cut].content).toBe("string");
    expect(findCut(m.slice(0, 3), 4)).toBe(-1);
  });

  it("parses JSON summaries and falls back to text", () => {
    const s = parseSummary('```json\n{"goal":"g","decisions":["d"],"todos":["t"],"files":["a.js"]}\n```', 4);
    expect(s).toMatchObject({ goal: "g", decisions: ["d"], todos: ["t"], files: ["a.js"], compacted: 4 });
    expect(parseSummary("just text", 2).goal).toBe("just text");
  });

  it("replaces the head with the summary and keeps the tail verbatim", () => {
    const m = convo();
    const out = applySummary(m, 4, parseSummary('{"goal":"g","decisions":[],"todos":["t"],"files":[]}', 4));
    expect(out).toHaveLength(2 + m.length - 4);
    expect(String(out[0].content)).toContain("Goal: g");
    expect(String(out[0].content)).toContain("- t");
    expect(out[2]).toEqual(m[4]);
    expect(summaryPrompt(m.slice(0, 4))).toContain("[tool bash]");
  });
});
