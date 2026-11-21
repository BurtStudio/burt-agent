import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PlatformStore } from "../web/platform/store.js";
import type { RunEvent, Task } from "../web/platform/store.js";
import { applyReview, reviewCommentTool, reviewFile } from "../web/platform/reviews.js";
import type { ToolUseContext } from "../core/tool.js";
import { createPermissionContext, evaluatePermission } from "../permissions/permission.js";
import { rulesFor } from "../web/platform/runner.js";

describe("workspace review comments", () => {
  let dir: string, store: PlatformStore, context: ToolUseContext, runId: string;
  let events: RunEvent[];
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "burt-review-"));
    mkdirSync(join(dir, "ws"));
    writeFileSync(join(dir, "ws", "app.ts"), "export const ok = true;\n// check this\n");
    store = await PlatformStore.open(join(dir, "data"));
    runId = store.createRun("group", "review", "g").id;
    events = [];
    context = { cwd: join(dir, "ws"), abortSignal: new AbortController().signal, getTools: () => [], getMessages: () => [], sessionData: new Map() };
  });
  afterEach(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const payload = { file: "app.ts", line: 2, text: "Verify the condition before editing.", severity: "warning" };
  async function comment() {
    const tool = reviewCommentTool(store, runId, "auditor", ev => events.push(ev));
    const input = tool.inputSchema.parse(payload);
    await tool.call(input, context);
    return store.listReviews()[0];
  }
  it("persists an annotation with its actual source, publishes an event, and leaves the file unchanged", async () => {
    const review = await comment();
    expect(review).toMatchObject({ runId, agentId: "auditor", file: "app.ts", line: 2, status: "open", taskId: "" });
    expect(events[0]).toMatchObject({ type: "review_comment", data: { reviewId: review.id } });
    expect(readFileSync(join(context.cwd, "app.ts"), "utf8")).toBe("export const ok = true;\n// check this\n");
    store.close(); store = await PlatformStore.open(join(dir, "data"));
    expect(store.listReviews("app.ts")).toEqual([review]);
    expect(store.listReviews("other.ts")).toEqual([]);
    const permission = createPermissionContext("normal", rulesFor(store, "auditor", []));
    expect(evaluatePermission("review_comment", payload, permission).behavior).toBe("allow");
  });
  it("rejects traversal, absolute paths, symlink escapes and invalid line numbers", async () => {
    writeFileSync(join(dir, "outside.ts"), "private\n");
    symlinkSync(join(dir, "outside.ts"), join(context.cwd, "escape.ts"));
    const tool = reviewCommentTool(store, runId, "auditor", () => {});
    for (const file of ["../outside.ts", join(dir, "outside.ts"), "escape.ts", "a/../../outside.ts", "a\\..\\outside.ts"]) {
      await expect(tool.call({ ...payload, file }, context)).rejects.toThrow();
    }
    await expect(tool.call({ ...payload, line: 100 }, context)).rejects.toThrow("line");
    expect(() => tool.inputSchema.parse({ ...payload, line: 0 })).toThrow();
    expect(() => tool.inputSchema.parse({ ...payload, text: " " })).toThrow();
    expect(() => tool.inputSchema.parse({ ...payload, severity: "fatal" })).toThrow();
    expect(store.listReviews()).toEqual([]);
    expect(reviewFile("./src//app.ts")).toBe("src/app.ts");
  });
  it("creates one linked task for concurrent or repeated apply requests", async () => {
    const review = await comment();
    const create = vi.fn(async (input: { title: string; prompt: string; agentId: string }) => {
      await new Promise(r => setTimeout(r, 10));
      const task = { ...input, id: "fix1", groupId: "", branch: "burt/fix1", worktree: "", status: "queued", runId: "", progress: "", createdAt: Date.now(), updatedAt: Date.now() } as Task;
      store.saveTask(task); return task;
    });
    const apply = () => applyReview(store, review.id, "burt", create, ev => events.push(ev));
    const [a, b] = await Promise.all([apply(), apply()]);
    expect(a.id).toBe(b.id);
    expect((await apply()).id).toBe(a.id);
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][0]).toMatchObject({ agentId: "burt", prompt: expect.stringContaining(review.text) });
    expect(store.getReview(review.id)).toMatchObject({ status: "applied", taskId: a.id });
    expect(events.filter(e => e.type === "review_status")).toHaveLength(1);
  });
  it("keeps a comment open when task creation fails and supports dismiss/reopen", async () => {
    const review = await comment();
    await expect(applyReview(store, review.id, "burt", async () => { throw new Error("No Git repository"); }, () => {})).rejects.toThrow("No Git");
    expect(store.getReview(review.id)?.status).toBe("open");
    store.saveReview({ ...review, status: "dismissed" });
    await expect(applyReview(store, review.id, "burt", vi.fn(), () => {})).rejects.toThrow("Reopen");
    store.saveReview({ ...review, status: "open" });
    await expect(applyReview(store, review.id, "missing", vi.fn(), () => {})).rejects.toThrow("enabled agent");
  });
  it("migrates existing readers once, then preserves a user's disabled review tool and deny rule", async () => {
    const auditor = store.getAgent("auditor")!;
    store.saveAgent({ ...auditor, tools: ["file_read"] });
    store.kvSet("review_tools_v1", "");
    store.close(); store = await PlatformStore.open(join(dir, "data"));
    expect(store.getAgent("auditor")!.tools).toContain("review_comment");
    store.saveAgent({ ...store.getAgent("auditor")!, tools: ["file_read"] });
    store.replaceRules([{ id: "custom-deny", position: 0, tool: "review_comment", action: "deny", scope: "*", pattern: "", reason: "User preference" }, ...store.listRules()]);
    store.close(); store = await PlatformStore.open(join(dir, "data"));
    expect(store.getAgent("auditor")!.tools).toEqual(["file_read"]);
    expect(evaluatePermission("review_comment", payload, createPermissionContext("normal", rulesFor(store, "auditor", []))).behavior).toBe("deny");
  });
});
