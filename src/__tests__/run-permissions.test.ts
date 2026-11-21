import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PlatformStore } from "../web/platform/store.js";
import { createPermissionContext, explainPermission } from "../permissions/permission.js";
import type { PermissionBehavior } from "../core/tool.js";

describe("process-local run permission grants", () => {
  let directory: string;
  let store: PlatformStore | undefined;
  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), "burt-run-permissions-"));
    store = await PlatformStore.open(directory);
  });
  afterEach(() => { store?.close(); store = undefined; rmSync(directory, { recursive: true, force: true }); });

  it("shares grants for the exact run and agent while isolating other runs, agents and tools", () => {
    const current = store!, run = current.createRun("task", "first", "task-a"), other = current.createRun("task", "second", "task-b");
    const sameAgent = current.runPermissionOverrides(run.id, "burt");
    const otherAgent = current.runPermissionOverrides(run.id, "auditor");
    const otherRun = current.runPermissionOverrides(other.id, "burt");
    expect(current.isRunLive(run.id)).toBe(true);
    expect(current.runPermissionOverrides(run.id, "burt")).toBe(sameAgent);
    expect(current.allowRunTool(run.id, "burt", "bash")).toBe(true);
    expect(sameAgent.get("bash")).toBe("allow");
    expect(sameAgent.has("file_write")).toBe(false);
    expect(otherAgent.size).toBe(0); expect(otherRun.size).toBe(0);
    expect(current.allowRunTool(other.id, "burt", "file_write")).toBe(true);
    expect(otherRun.get("file_write")).toBe("allow");
    expect(sameAgent.has("file_write")).toBe(false);
  });

  it.each(["done", "failed", "stopped"] as const)("clears grants and previously held context maps when a run becomes %s", status => {
    const current = store!, run = current.createRun("group", "group work", "group-a");
    const overrides = current.runPermissionOverrides(run.id, "burt");
    const context = createPermissionContext(); context.runOverrides = overrides;
    expect(current.allowRunTool(run.id, "burt", "bash")).toBe(true);
    expect(explainPermission("bash", { command: "git status" }, context)).toMatchObject({ source: "run", decision: { behavior: "allow" } });
    current.updateRun(run.id, { status });
    expect(current.isRunLive(run.id)).toBe(false);
    expect(overrides.size).toBe(0);
    expect(explainPermission("bash", { command: "git status" }, context)).toMatchObject({ source: "default", decision: { behavior: "ask" } });
    expect(current.runPermissionOverrides(run.id, "burt").size).toBe(0);
    expect(current.allowRunTool(run.id, "burt", "bash")).toBe(false);
  });

  it("retains run grants across awaiting and running transitions", () => {
    const current = store!, run = current.createRun("task", "active task", "task");
    const overrides = current.runPermissionOverrides(run.id, "burt");
    current.allowRunTool(run.id, "burt", "file_edit");
    current.updateRun(run.id, { status: "awaiting" });
    expect(current.isRunLive(run.id)).toBe(true);
    expect(current.runPermissionOverrides(run.id, "burt")).toBe(overrides);
    expect(overrides.get("file_edit")).toBe("allow");
    current.updateRun(run.id, { status: "running", title: "resumed task" });
    expect(overrides.get("file_edit")).toBe("allow");
  });

  it("clears grants when endedAt is set even if persisted status is still running", () => {
    const current = store!, run = current.createRun("chat", "chat", "session");
    const overrides = current.runPermissionOverrides(run.id, "burt");
    current.allowRunTool(run.id, "burt", "bash");
    current.updateRun(run.id, { endedAt: Date.now() });
    expect(overrides.size).toBe(0);
    expect(current.isRunLive(run.id)).toBe(false);
    expect(current.allowRunTool(run.id, "burt", "bash")).toBe(false);
  });

  it("clears all held maps on close and does not revive grants from persisted running rows", async () => {
    const current = store!, first = current.createRun("task", "first", "a"), second = current.createRun("group", "second", "b");
    const a = current.runPermissionOverrides(first.id, "burt"), b = current.runPermissionOverrides(first.id, "auditor"), c = current.runPermissionOverrides(second.id, "burt");
    current.allowRunTool(first.id, "burt", "bash");
    current.allowRunTool(first.id, "auditor", "web_fetch");
    current.allowRunTool(second.id, "burt", "file_write");
    current.close(); store = undefined;
    expect(a.size).toBe(0); expect(b.size).toBe(0); expect(c.size).toBe(0);
    store = await PlatformStore.open(directory);
    expect(store.getRun(first.id)?.status).toBe("running");
    expect(store.isRunLive(first.id)).toBe(false);
    expect(store.runPermissionOverrides(first.id, "burt").size).toBe(0);
    expect(store.allowRunTool(first.id, "burt", "bash")).toBe(false);
    const fresh = store.createRun("task", "fresh", "c");
    expect(store.runPermissionOverrides(fresh.id, "burt").size).toBe(0);
  });

  it("rejects grants for unknown runs without adding permissions", () => {
    const current = store!;
    expect(current.runPermissionOverrides("missing", "burt").size).toBe(0);
    expect(current.allowRunTool("missing", "burt", "bash")).toBe(false);
    expect(current.runPermissionOverrides("missing", "burt").size).toBe(0);
  });
});

describe("run permission precedence", () => {
  it("uses run grants after ordinary ask rules without making a session override", () => {
    const context = createPermissionContext("normal", [{ tool: "bash", behavior: "ask", reason: "Ask before shell commands" }]);
    context.runOverrides = new Map<string, PermissionBehavior>([["bash", "allow"]]);
    expect(explainPermission("bash", { command: "git status" }, context)).toMatchObject({ source: "run", ruleIndex: null, decision: { behavior: "allow" } });
    expect(context.sessionOverrides.size).toBe(0);
  });

  it.each(["allow", "deny"] as const)("gives an existing session %s override precedence over a run override", behavior => {
    const context = createPermissionContext("normal", [{ tool: "bash", behavior: "ask" }]);
    context.sessionOverrides.set("bash", behavior);
    context.runOverrides = new Map<string, PermissionBehavior>([["bash", behavior === "allow" ? "deny" : "allow"]]);
    expect(explainPermission("bash", { command: "git status" }, context)).toMatchObject({ source: "session", decision: { behavior } });
  });

  it("keeps a matching deny rule ahead of both run and session grants", () => {
    const context = createPermissionContext("normal", [
      { tool: "bash", inputPattern: "git push *", behavior: "deny", reason: "Remote writes denied" },
      { tool: "bash", behavior: "ask" },
    ]);
    context.sessionOverrides.set("bash", "allow");
    context.runOverrides = new Map<string, PermissionBehavior>([["bash", "allow"]]);
    expect(explainPermission("bash", { command: "git push origin main" }, context)).toMatchObject({
      source: "rule", ruleIndex: 0, decision: { behavior: "deny", message: "Remote writes denied" },
    });
  });

  it("matches only the granted tool name and does not treat it as a wildcard", () => {
    const context = createPermissionContext();
    context.runOverrides = new Map<string, PermissionBehavior>([["bash", "allow"]]);
    expect(explainPermission("file_write", { file_path: "src/app.ts" }, context)).toMatchObject({ source: "default", decision: { behavior: "ask" } });
    expect(explainPermission("bash_extra", {}, context)).toMatchObject({ source: "default", decision: { behavior: "ask" } });
  });
});
