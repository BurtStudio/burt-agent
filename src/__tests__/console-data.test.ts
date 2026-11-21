import { expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

// Tests execute the actual browser module, without a DOM or a second algorithm copy.
const source = readFileSync(new URL("../../web/public/js/console-data.js", import.meta.url), "utf8").replace(/^export /gm, "");
const { timeline, attentionItems, diffFiles, isTestCommand } = runInNewContext(source + "\n({timeline,attentionItems,diffFiles,isTestCommand});");
const run = (status = "done", endedAt: number | null = 1100) => ({ id: "r", status, startedAt: 100, endedAt });
const event = (seq: number, at: number, type: string, data: Record<string, unknown> = {}, text = "", agentId = "a") => ({ runId: "r", seq, at, agentId, type, text, data });
const intervals = (result: any, id = "a") => result.lanes.find((lane: any) => lane.agentId === id)?.segments.map((segment: any) => [segment.kind, segment.start, segment.end]);

it("splits work around request-ID-matched overlapping waits without double-counting time", () => {
  const result = timeline(run(), [
    event(1, 100, "agent_start"), event(2, 200, "permission_request", { requestId: "p1" }),
    event(3, 300, "permission_request", { requestId: "p2" }), event(4, 400, "permission_resolved", { requestId: "p1" }),
    event(5, 600, "permission_resolved", { requestId: "p2" }), event(6, 900, "agent_end", {}, "done"),
  ], 2000);
  expect(intervals(result)).toEqual([["work", 100, 200], ["wait", 200, 600], ["work", 600, 900]]);
  expect(result.lanes[0].segments[1].requestIds).toEqual(["p1", "p2"]);
  expect(result.counts).toEqual({ started: 1, completed: 1, approvalRequests: 2, approvalResolved: 2 });
});

it("pairs interleaved permissions with their actual owner even when resolution has a different agent", () => {
  const result = timeline(run(), [
    event(1, 100, "agent_start", {}, "", "a"), event(2, 100, "agent_start", {}, "", "b"),
    event(3, 200, "permission_request", { requestId: "a-request" }, "", "a"),
    event(4, 300, "permission_request", { requestId: "b-request" }, "", "b"),
    event(5, 400, "permission_resolved", { requestId: "b-request" }, "", "user"),
    event(6, 600, "permission_resolved", { requestId: "a-request" }, "", "user"),
  ]);
  expect(result.lanes.find((lane: any) => lane.agentId === "a").segments.find((segment: any) => segment.kind === "wait")).toMatchObject({ start: 200, end: 600 });
  expect(result.lanes.find((lane: any) => lane.agentId === "b").segments.find((segment: any) => segment.kind === "wait")).toMatchObject({ start: 300, end: 400 });
});

it("clips unresolved permissions at the terminal run end; live waits use now", () => {
  const events = [event(1, 100, "agent_start"), event(2, 300, "permission_request", { requestId: "p" })];
  const terminal = timeline(run("failed", 700), events, 5000);
  expect(intervals(terminal)).toEqual([["work", 100, 300], ["wait", 300, 700]]);
  expect(terminal.lanes[0].segments[1]).toMatchObject({ open: false, incomplete: true });
  const active = timeline(run("awaiting", null), events, 900);
  expect(intervals(active)).toEqual([["work", 100, 300], ["wait", 300, 900]]);
  expect(active.lanes[0].segments[1].open).toBe(true);
});

it("preserves separate repeated executions, ignores duplicate seq and never invents missing starts", () => {
  const events = [event(1, 100, "agent_start"), event(2, 200, "agent_end", {}, "done"), event(3, 400, "agent_start"), event(4, 500, "agent_end", {}, "stopped")];
  const result = timeline(run(), [...events].reverse().concat(events[1]), 9999);
  expect(intervals(result)).toEqual([["work", 100, 200], ["work", 400, 500]]);
  expect(result.counts.started).toBe(2); expect(result.counts.completed).toBe(1);
  const missing = timeline(run(), [event(1, 500, "agent_end", {}, "done")]);
  expect(missing.lanes[0].segments).toEqual([]); expect(missing.issues.missingStarts).toBe(1);
});

it("does not extend interrupted persisted runs to now or invent a terminal timestamp", () => {
  const result = timeline({ ...run("running", null), live: false }, [event(1, 100, "agent_start"), event(2, 400, "error", {}, "lost")], 10000);
  expect(result).toMatchObject({ live: false, end: 400, endKnown: false });
  expect(intervals(result)).toEqual([["work", 100, 400]]);
  expect(result.lanes[0].segments[0].incomplete).toBe(true);
});

it("marks errors and failed tests as points only; requires a nonzero recorded exitCode for test failures", () => {
  const result = timeline(run(), [
    event(1, 200, "tool", { toolName: "bash", command: "npm test", ok: false }),
    event(2, 300, "tool", { toolName: "bash", command: "npm test", exitCode: 1, ok: false }),
    event(3, 400, "tool", { toolName: "bash", command: 'echo "pytest"', exitCode: 1 }),
    event(4, 500, "tool", { toolName: "bash", command: "vitest", exitCode: 0, ok: true }),
    event(5, 600, "error", {}, "provider failed"), event(6, 700, "checkpoint", { sha: "abc123" }, "after test", "system"),
  ]);
  expect(result.markers.map((marker: any) => marker.kind)).toEqual(["error", "test-failed", "error", "error", "checkpoint"]);
  expect(result.lanes[0].segments).toEqual([]);
  expect(result.markers.at(-1)).toMatchObject({ at: 700, sha: "abc123" });
  expect(isTestCommand("python3 -m pytest tests")).toBe(true);
  expect(isTestCommand("printf 'npm test failed'")).toBe(false);
  expect(isTestCommand("npm test && false")).toBe(false);
});

it("does not infer plans from group config, prose or step labels; explicit plans have no ETAs", () => {
  const existing = timeline({ ...run("running", null), group: { mode: "pipeline", members: ["a", "b"] } }, [event(1, 200, "step", {}, "2/3 · b")], 400);
  expect(existing.planned).toEqual([]);
  const planned = timeline(run("running", null), [
    event(1, 110, "plan", { steps: [{ id: "one", agentId: "a", title: "Read" }, { id: "two", agentId: "b", title: "Test" }] }, "", "group"),
    event(2, 120, "step_complete", { stepId: "one" }, "", "group"),
  ], 500);
  expect(planned.planned).toEqual([{ id: "two", agentId: "b", title: "Test", status: "pending", sourceSeq: 1 }]);
  expect(planned.planned[0].start).toBeUndefined(); expect(planned.planned[0].end).toBeUndefined();
});

it("uses nonnegative bounded intervals when recorded clocks move backwards", () => {
  const result = timeline(run("done", 500), [event(1, 300, "agent_start"), event(2, 200, "agent_end", {}, "done")]);
  expect(result.issues.clockSkew).toBe(true);
  expect(intervals(result)).toEqual([["work", 300, 300]]);
  expect(result.start).toBe(100); expect(result.end).toBe(500);
});

it("counts distinct attention tasks separately from all current permission requests", () => {
  const tasks = [
    { id: "merge", runId: "m", status: "awaiting", createdAt: 1 }, { id: "live", runId: "r", status: "running", createdAt: 2 },
    { id: "failed", runId: "f", status: "failed", createdAt: 3 }, { id: "archived", runId: "x", status: "discarded", createdAt: 4 },
    { id: "fixed", runId: "fixed", status: "done", createdAt: 5 },
  ];
  const pending = [{ id: "p1", runId: "r", createdAt: 1 }, { id: "p2", runId: "r", createdAt: 2 }, { id: "chat", createdAt: 3 }];
  const input = JSON.stringify({ tasks, pending });
  const result = attentionItems([...tasks, tasks[0]], [...pending, pending[0]], [{ id: "m", status: "failed" }, { id: "fixed", status: "failed" }]);
  expect(result.taskCount).toBe(3); expect(result.permissionCount).toBe(3);
  expect(result.tasks[0].reasons).toEqual(["merge", "failed"]);
  expect(result.tasks[1].reasons).toEqual(["permission"]); expect(result.tasks[1].pending).toHaveLength(2);
  expect(JSON.stringify({ tasks, pending })).toBe(input);
});

it("counts only hunk content, including content beginning with +++/---, and preserves rename/binary facts", () => {
  const diff = [
    "diff --git a/file.txt b/file.txt", "--- a/file.txt", "+++ b/file.txt", "@@ -1,2 +1,2 @@", "---code", "+++code", " same",
    "diff --git a/a/old.txt b/a/new.txt", "similarity index 100%", "rename from a/old.txt", "rename to a/new.txt",
    "diff --git a/image.png b/image.png", "Binary files a/image.png and b/image.png differ",
  ].join("\n");
  expect(diffFiles(diff)).toEqual([
    { file: "file.txt", oldFile: "file.txt", add: 1, del: 1, binary: false },
    { file: "a/new.txt", oldFile: "a/old.txt", add: 0, del: 0, binary: false },
    { file: "image.png", oldFile: "image.png", add: null, del: null, binary: true },
  ]);
});

it("handles deleted/new files and Git octal-quoted UTF-8 names", () => {
  const quoted = String.raw`"b/\346\265\213\350\257\225.txt"`;
  const diff = ["diff --git a/old.txt b/old.txt", "--- a/old.txt", "+++ /dev/null", "@@ -1 +0,0 @@", "-gone",
    `diff --git ${quoted.replace('b/', 'a/')} ${quoted}`, "--- /dev/null", `+++ ${quoted}`, "@@ -0,0 +1 @@", "+new"].join("\n");
  expect(diffFiles(diff)).toEqual([
    { file: "old.txt", oldFile: "old.txt", add: 0, del: 1, binary: false },
    { file: "测试.txt", oldFile: null, add: 1, del: 0, binary: false },
  ]);
});
