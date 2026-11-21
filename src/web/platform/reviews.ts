import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { z } from "zod";
import { buildTool } from "../../core/tool.js";
import type { Tool } from "../../core/tool.js";
import type { PlatformStore, RunEvent, Task } from "./store.js";

/** Workspace-relative identifiers only; realpath is checked again before reading. */
export function reviewFile(file: string): string {
  if (!file || file.includes("\0") || file.includes("\\") || isAbsolute(file) || file.split("/").some(p => p === "..")) throw new Error("Review file must be a workspace-relative path");
  const normalized = file.split("/").filter(p => p && p !== ".").join("/");
  if (!normalized) throw new Error("Review file is required");
  return normalized;
}

export function reviewCommentTool(store: PlatformStore, runId: string, agentId: string, emit: (ev: RunEvent) => void): Tool {
  return buildTool({
    name: "review_comment",
    description: "Leave a review comment on a file line without changing workspace files",
    inputSchema: z.object({ file: z.string().min(1).max(1000), line: z.number().int().min(1).max(1_000_000), text: z.string().trim().min(1).max(4000), severity: z.enum(["info", "warning", "error"]).default("warning") }),
    prompt: () => "Record an actionable review comment on an existing workspace file and line. This only saves an annotation; it does not edit files or start a task. A user can dismiss it or ask an agent to fix it. Use severity info, warning or error.",
    isReadOnly: () => true,
    isConcurrencySafe: () => true,
    async call(input, context) {
      if (context.abortSignal.aborted) throw new Error("Run stopped");
      if (!store.getRun(runId) || !store.getAgent(agentId)) throw new Error("Unknown review source");
      const file = reviewFile(input.file);
      const root = realpathSync(context.cwd);
      const target = realpathSync(resolve(root, file));
      const rel = relative(root, target);
      if (rel === ".." || rel.startsWith("../") || isAbsolute(rel) || !statSync(target).isFile()) throw new Error("Review file is outside the workspace");
      if (statSync(target).size > 2 * 1024 * 1024) throw new Error("Review file is too large");
      if (input.line > readFileSync(target, "utf8").split("\n").length) throw new Error("Review line is outside the file");
      const review = store.saveReview({ id: randomUUID(), runId, agentId, file: rel.split("\\").join("/"), line: input.line, text: input.text, severity: input.severity, status: "open", taskId: "", createdAt: Date.now() });
      emit(store.appendEvent(runId, agentId, "review_comment", review.text, { reviewId: review.id, file: review.file, line: review.line, severity: review.severity }));
      return { data: { id: review.id, file: review.file, line: review.line, status: review.status } };
    },
    formatResult: value => JSON.stringify(value),
  }) as unknown as Tool;
}

// Concurrent clicks share one task; retries after a response disconnect return the saved task.
const applying = new WeakMap<PlatformStore, Map<string, Promise<Task>>>();
export async function applyReview(store: PlatformStore, id: string, agentId: string, create: (input: { title: string; prompt: string; agentId: string }) => Promise<Task>, emit: (ev: RunEvent) => void): Promise<Task> {
  const locks = applying.get(store) ?? new Map<string, Promise<Task>>();
  applying.set(store, locks);
  const current = locks.get(id);
  if (current) return current;
  const review = store.getReview(id);
  if (!review) throw new Error("Unknown review comment");
  if (review.taskId) {
    const task = store.getTask(review.taskId);
    if (!task) throw new Error("Review task is unavailable");
    return task;
  }
  if (review.status !== "open") throw new Error("Reopen the comment before applying it");
  const agent = store.getAgent(agentId);
  if (!agent?.enabled) throw new Error("Pick an enabled agent");
  const work = (async () => {
    const task = await create({ title: `Review: ${review.file}:${review.line}`.slice(0, 120), agentId,
      prompt: `Address this review comment. Inspect the file and verify the finding before editing; line numbers may have changed. Run relevant tests.\n\nFile: ${review.file}\nLine: ${review.line}\nSeverity: ${review.severity}\nReview: ${review.text}\nSource run: ${review.runId}\nReview ID: ${review.id}` });
    store.saveReview({ ...review, status: "applied", taskId: task.id });
    emit(store.appendEvent(review.runId, "user", "review_status", "applied", { reviewId: id, taskId: task.id }));
    return task;
  })();
  locks.set(id, work);
  try { return await work; } finally { locks.delete(id); }
}
