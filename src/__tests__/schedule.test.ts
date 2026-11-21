import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PermissionBroker } from "../web/permission-broker.js";
import { TaskManager } from "../web/platform/orchestrator.js";
import type { RunEnv } from "../web/platform/runner.js";
import { PlatformStore } from "../web/platform/store.js";

describe("group schedules", () => {
  let dir = "";
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

  it("fires once on a matching weekday and time", async () => {
    dir = mkdtempSync(join(tmpdir(), "burt-sched-"));
    const ws = join(dir, "ws");
    execFileSync("git", ["init", "-q", "--initial-branch=main", ws]);
    writeFileSync(join(ws, "a.txt"), "a\n");
    execFileSync("git", ["-C", ws, "add", "-A"]);
    execFileSync("git", ["-C", ws, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "init"]);
    const store = await PlatformStore.open(join(dir, "data"));
    const env = {
      store, broker: new PermissionBroker(), skills: () => [], baseSystemPrompt: () => "", maxTokens: 1000, configRules: [], emit: () => {},
      resolveModel: () => { throw new Error("no model in this test"); },
    } as unknown as RunEnv;
    const tm = new TaskManager(env, ws, join(dir, "data"));
    store.saveGroup({ id: "g1", name: "Nightly", mode: "pipeline", leaderId: "burt", members: [{ agentId: "burt", duty: "fix" }], createdAt: Date.now(),
      rules: { maxRounds: 2, threshold: "majority", budgetTokens: 0, onStall: "leader", share: { workspace: true, history: true, memory: false, proposals: true },
        schedule: { enabled: true, time: "02:00", days: [1], prompt: "fix the tests" } } });

    const monday2am = new Date(2026, 10, 9, 2, 0);   // Mon 9 Nov 2026
    const monday3am = new Date(2026, 10, 9, 3, 0);
    const tuesday2am = new Date(2026, 10, 10, 2, 0);
    expect(await tm.checkSchedules(monday3am)).toHaveLength(0);
    expect(await tm.checkSchedules(tuesday2am)).toHaveLength(0);
    const fired = await tm.checkSchedules(monday2am);
    expect(fired).toHaveLength(1);
    expect(fired[0]).toMatchObject({ groupId: "g1", prompt: "fix the tests", title: "定时 · Nightly" });
    expect(await tm.checkSchedules(monday2am)).toHaveLength(0); // once per day
  }, 20_000);
});
