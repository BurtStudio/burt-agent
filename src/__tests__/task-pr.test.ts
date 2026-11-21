import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PermissionBroker } from "../web/permission-broker.js";
import { TaskManager } from "../web/platform/orchestrator.js";
import type { RunEnv } from "../web/platform/runner.js";
import { PlatformStore } from "../web/platform/store.js";

const g = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, encoding: "utf8" }).trim();

describe("pull request from a task", () => {
  let dir = "";
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

  it("pushes the task branch to origin and refuses tasks it cannot propose", async () => {
    dir = mkdtempSync(join(tmpdir(), "burt-pr-"));
    const ws = join(dir, "ws"), origin = join(dir, "origin.git"), data = join(dir, "data");
    execFileSync("git", ["init", "-q", "--bare", "--initial-branch=main", origin]);
    execFileSync("git", ["init", "-q", "--initial-branch=main", ws]);
    writeFileSync(join(ws, "a.txt"), "a\n");
    g(ws, "add", "-A"); g(ws, "commit", "-qm", "init");

    const store = await PlatformStore.open(data);
    const env = { store, broker: new PermissionBroker(), skills: () => [], baseSystemPrompt: () => "", maxTokens: 1000, configRules: [], emit: () => {},
      resolveModel: () => { throw new Error("no model in this test"); } } as unknown as RunEnv;
    const tm = new TaskManager(env, ws, data);

    // A finished task: its own worktree and branch with one commit.
    const wt = join(data, "worktrees", "t1");
    g(ws, "worktree", "add", "-q", "-b", "burt/fix-t1", wt, "HEAD");
    writeFileSync(join(wt, "a.txt"), "fixed\n");
    g(wt, "commit", "-qam", "burt: fix");
    store.saveTask({ id: "t1", title: "fix", prompt: "fix a.txt", agentId: "burt", groupId: "", branch: "burt/fix-t1", worktree: wt, status: "awaiting", runId: "", progress: "", createdAt: Date.now(), updatedAt: Date.now() });

    await expect(tm.openPr("t1")).rejects.toThrow(/no 'origin' remote/);
    g(ws, "remote", "add", "origin", origin);
    const r = await tm.openPr("t1");
    expect(g(origin, "rev-parse", "burt/fix-t1")).toBe(g(wt, "rev-parse", "HEAD"));
    expect(r.url).toBeNull();          // not a GitHub remote, so no compare page
    expect(r.created).toBe(false);

    store.saveTask({ ...store.getTask("t1")!, status: "running" });
    await expect(tm.openPr("t1")).rejects.toThrow(/Only finished tasks/);
  }, 30_000);
});
