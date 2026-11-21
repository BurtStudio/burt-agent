import { expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PermissionBroker } from "../web/permission-broker.js";
import { TaskManager } from "../web/platform/orchestrator.js";
import { PlatformStore, type Task } from "../web/platform/store.js";
import type { RunEnv } from "../web/platform/runner.js";

it("records the real task prompt before setup, including when worktree setup fails", async () => {
  const directory = mkdtempSync(join(tmpdir(), "burt-task-initial-"));
  const store = await PlatformStore.open(join(directory, "data"));
  try {
    const task: Task = { id: "initial-fixture", title: "Short title", prompt: "Exact prompt before any model call", agentId: "burt", groupId: "", branch: "burt/initial-fixture", worktree: join(directory, "worktrees", "fixture"), status: "queued", runId: "", progress: "", createdAt: Date.now(), updatedAt: Date.now() };
    store.saveTask(task);
    const env = { store, broker: new PermissionBroker(), emit() {}, resolveModel() { throw new Error("Must not call a model"); } } as unknown as RunEnv;
    // Deliberately not a Git repository: execution fails during setup without
    // modifying a project checkout or invoking a provider.
    const manager = new TaskManager(env, directory, join(directory, "data"));
    await (manager as unknown as { execute(task: Task): Promise<void> }).execute(task);
    const saved = store.getTask(task.id)!;
    expect(saved.status).toBe("failed");
    const events = store.listEvents(saved.runId).filter(event => event.agentId === "user" && event.type === "message");
    expect(events).toHaveLength(1); expect(events[0]).toMatchObject({ text: task.prompt, data: { initial: true } });
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});
