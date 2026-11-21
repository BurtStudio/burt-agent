import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type http from "node:http";
import { PlatformStore, DEFAULT_GROUP_RULES, type Group, type Task } from "../web/platform/store.js";
import { handlePlatform, type PlatformDeps } from "../web/platform/routes.js";
import { PermissionBroker } from "../web/permission-broker.js";

vi.mock("../web/platform/orchestrator.js", () => ({ runGroup: vi.fn(async () => ({ ok: true, text: "fixture result" })), interject: vi.fn() }));
let directory: string, store: PlatformStore, group: Group;
beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), "burt-group-latest-")); store = await PlatformStore.open(directory);
  group = store.saveGroup({ id: "mobile-fixture", name: "Mobile fixture", mode: "free", leaderId: "burt", members: [{ agentId: "burt", duty: "fixture" }], rules: structuredClone(DEFAULT_GROUP_RULES), createdAt: Date.now() });
});
afterEach(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });

async function request(path: string, method = "GET", body: unknown = {}) {
  let status = 0, payload: any;
  const response = { writeHead(code: number) { status = code; return this; }, end(value?: string) { payload = value ? JSON.parse(value) : undefined; return this; } } as unknown as http.ServerResponse;
  const deps = { store, broker: new PermissionBroker(), env: { emit() {} }, readJsonBody: async () => body, cwd: directory, dataDir: directory } as unknown as PlatformDeps;
  expect(await handlePlatform({ method } as http.IncomingMessage, response, new URL(path, "http://localhost"), deps)).toBe(true);
  return { status, payload };
}

it("returns null for a group without runs and 404 for an unknown group", async () => {
  expect(await request(`/api/groups/${group.id}/latest-run`)).toEqual({ status: 200, payload: { run: null, prompt: "" } });
  expect((await request("/api/groups/no-such-group/latest-run")).status).toBe(404);
});

it("filters by actual group association before limiting unrelated history", async () => {
  const old = store.createRun("group", "old discussion", group.id); store.recordInitialPrompt(old.id, "real original question");
  store.updateRun(old.id, { status: "done", endedAt: Date.now() });
  for (let i = 0; i < 205; i++) store.createRun("chat", "unrelated", "other-session");
  const response = await request(`/api/groups/${group.id}/latest-run`);
  expect(response.payload.run.id).toBe(old.id); expect(response.payload.run.live).toBe(false);
  expect(response.payload.prompt).toBe("real original question");
});

it("includes newer tasks assigned to that group but excludes other tasks", async () => {
  store.createRun("group", "discussion", group.id);
  const task: Task = { id: "group-task", title: "work", prompt: "task source", agentId: "", groupId: group.id, branch: "fixture", worktree: directory, status: "running", runId: "", progress: "", createdAt: Date.now(), updatedAt: Date.now() };
  store.saveTask(task);
  const run = store.createRun("task", "work", task.id); store.saveTask({ ...task, runId: run.id }); store.recordInitialPrompt(run.id, task.prompt);
  const other = { ...task, id: "other-task", groupId: "different" }; store.saveTask(other); store.createRun("task", "other", other.id);
  const response = await request(`/api/groups/${group.id}/latest-run`);
  expect(response.payload.run).toMatchObject({ id: run.id, live: true, kind: "task" }); expect(response.payload.prompt).toBe("task source");
});

it("does not invent or backfill an old prompt from title, task data or an interjection", async () => {
  const run = store.createRun("group", "title is not a prompt snapshot", group.id);
  store.appendEvent(run.id, "user", "message", "a later interjection");
  const before = store.listEvents(run.id);
  expect((await request(`/api/groups/${group.id}/latest-run`)).payload.prompt).toBe("");
  expect(store.listEvents(run.id)).toEqual(before);
});

it("records a real initial user message when starting a new discussion", async () => {
  const prompt = "Keep this exact initial question: " + "x".repeat(5000);
  const started = await request(`/api/groups/${group.id}/run`, "POST", { prompt });
  expect(started.status).toBe(202);
  const messages = store.listEvents(started.payload.runId).filter(event => event.agentId === "user" && event.type === "message");
  expect(messages).toHaveLength(1); expect(messages[0]).toMatchObject({ text: prompt, data: { initial: true } });
  expect((await request(`/api/groups/${group.id}/latest-run`)).payload.prompt).toBe(prompt);
});
