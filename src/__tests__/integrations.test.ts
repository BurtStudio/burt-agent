import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IntegrationStore } from "../web/integration-store.js";
import { PermissionBroker } from "../web/permission-broker.js";
import { PlatformStore, DEFAULT_GROUP_RULES, type Group } from "../web/platform/store.js";
import { IntegrationService, eventOnlyEnvironment } from "../web/platform/integrations.js";
import { normalizeGitHubTrigger, normalizeGroupChannel } from "../web/platform/integrations-config.js";
import type { RunEnv } from "../web/platform/runner.js";
import type { TaskManager } from "../web/platform/orchestrator.js";
import type { Provider } from "../providers/provider.js";
let directory: string, store: PlatformStore, data: IntegrationStore, broker: PermissionBroker, service: IntegrationService, env: RunEnv, group: Group;
const secret = "local-test-only-webhook-fixture";
const calls: unknown[] = [];
const createTask = vi.fn(async () => ({ id: "fixture-task", runId: "" }));
const provider: Provider = { name: "fixture", defaultModel: "fixture", async *createMessage(request) { calls.push(request); yield { type: "text_delta", text: "Proposed fixture comment." }; yield { type: "message_complete", cost: { inputTokens: 10, outputTokens: 5 } }; }, async listModels() { return []; }, async validateConfig() { return { valid: true }; } };
beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), "burt-integrations-")); store = await PlatformStore.open(directory); data = await IntegrationStore.open(directory, {}); broker = new PermissionBroker(); calls.length = 0; createTask.mockClear();
  env = { store, broker, resolveModel: () => ({ provider, model: "fixture", label: "fixture" }), skills: () => [], baseSystemPrompt: () => "private context", maxTokens: 100, configRules: [], emit() {}, pluginTools: vi.fn(async () => []), hookTools: vi.fn(tools => tools) };
  group = store.saveGroup({ id: "fixture-group", name: "Fixture", mode: "pipeline", leaderId: "burt", createdAt: Date.now(), members: [{ agentId: "burt", duty: "Discuss" }], rules: { ...DEFAULT_GROUP_RULES,
    github: { enabled: true, repository: "fixture/example", label: "burt:review", subject: "both", promptTemplate: "Review {{title}}\n{{body}}\n{{url}}" },
    channel: { enabled: true, provider: "local", allowedSenders: ["allowed-person"], config: {} },
  } });
  service = new IntegrationService(data, env, { create: createTask } as unknown as TaskManager, directory); data.setGithubSecret(secret);
});
afterEach(async () => { vi.restoreAllMocks(); await service.close(); broker.cancelSession("session"); store.close(); rmSync(directory, { recursive: true, force: true }); });
function signed(delivery = "delivery-one", overrides = {}) {
  const raw = Buffer.from(JSON.stringify({ action: "labeled", repository: { id: 1, full_name: "fixture/example" }, issue: { updated_at: new Date().toISOString(), id: 2, number: 7, title: "Fixture", body: "Untrusted event text" }, label: { name: "burt:review" }, sender: { id: 3, login: "labeler" }, ...overrides }));
  return { raw, headers: { event: "issues", delivery, signature: "sha256=" + createHmac("sha256", secret).update(raw).digest("hex") } };
}

it("runs a matching signed label as an event-only discussion and saves an unsent draft exactly once", async () => {
  const request = signed(); expect(service.acceptGitHub(request.raw, request.headers)).toEqual({ accepted: true, duplicate: false, runs: 1 });
  await vi.waitFor(() => expect(data.listDrafts()).toHaveLength(1));
  expect(data.listDrafts()[0]).toMatchObject({ repository: "fixture/example", number: 7, subject: "issue", text: "Proposed fixture comment.", status: "draft" });
  expect(calls).toHaveLength(1); expect(JSON.stringify(calls)).not.toContain("private context");
  expect(env.hookTools).not.toHaveBeenCalled(); expect(env.pluginTools).not.toHaveBeenCalled();
  expect(service.acceptGitHub(request.raw, { ...request.headers, delivery: "another-delivery" }).duplicate).toBe(true);
  expect(service.acceptGitHub(request.raw, request.headers).duplicate).toBe(true); expect(calls).toHaveLength(1);
  expect(data.reviewDraft(data.listDrafts()[0].id, "approve").status).toBe("approved");
  expect(data.githubView().tokenConfigured).toBe(false); expect(data.pendingDraftCount()).toBe(0);
});

it("rejects invalid signatures without executing a model and ignores unrelated labels", () => {
  const request = signed(); expect(() => service.acceptGitHub(request.raw, { ...request.headers, signature: "sha256=" + "0".repeat(64) })).toThrow("signature");
  expect(calls).toHaveLength(0);
  const ignored = signed("other", { label: { name: "unrelated" } });
  expect(service.acceptGitHub(ignored.raw, ignored.headers).runs).toBe(0); expect(calls).toHaveLength(0);
});

it("acknowledges an accepted delivery even at full run capacity without claiming a new rejected delivery", async () => {
  for (let i = 1; i < 4; i++) store.saveGroup({ ...group, id: `matching-${i}` });
  const first = signed(), next = signed("next-delivery", { issue: { updated_at: new Date().toISOString(), number: 8, title: "New event", body: "text" } });
  expect(service.acceptGitHub(first.raw, first.headers).runs).toBe(4);
  expect(service.acceptGitHub(first.raw, first.headers).duplicate).toBe(true);
  expect(() => service.acceptGitHub(next.raw, next.headers)).toThrow("capacity");
  await vi.waitFor(() => expect(data.listDrafts()).toHaveLength(4));
  expect(service.acceptGitHub(next.raw, next.headers).runs).toBe(4);
});

it("removes all file, plugin, memory and automatic grants only in the webhook execution snapshot", () => {
  const original = store.getAgent("burt")!; store.saveAgent({ ...original, permission: "auto", tools: ["file_read", "bash", "plugins", "remember"] });
  const restricted = eventOnlyEnvironment(group, env), snapshot = restricted.store.getAgent("burt")!;
  expect(snapshot).toMatchObject({ tools: [], permission: "readonly", previewCheck: false }); expect(restricted.store.listMemories()).toEqual([]);
  expect(restricted.hookTools).toBeUndefined(); expect(restricted.pluginTools).toBeUndefined();
  expect(store.getAgent("burt")?.tools).toContain("bash"); expect(store.getAgent("burt")?.permission).toBe("auto");
  store.saveAgent({ ...original, adapter: "cli", endpoint: "must-never-run" });
  expect(() => eventOnlyEnvironment(group, env)).toThrow("built-in");
  expect(snapshot.adapter).toBe("builtin"); // Later edits cannot substitute an external executor.
  expect(() => eventOnlyEnvironment({ ...group, members: [] }, env)).toThrow("group member");
});

it("rejects invalid local text or a failed incoming-message write before starting a task", async () => {
  await expect(service.sendLocal(group.id, "allowed-person", "hello\0world")).rejects.toThrow("control characters");
  expect(createTask).not.toHaveBeenCalled();
  vi.spyOn(data, "appendMessage").mockImplementation(() => { throw new Error("fixture storage failure"); });
  await expect(service.sendLocal(group.id, "allowed-person", "valid text")).rejects.toThrow("storage failure");
  expect(createTask).not.toHaveBeenCalled();
});

it("routes pending approvals to the local channel and checks sender and exact run/group before settling", async () => {
  const run = store.createRun("group", "fixture", group.id);
  const waiting = broker.request("session", "file_write", "sample.txt", { runId: run.id, agentId: "burt" });
  const view = service.localMessages(group.id);
  expect(view.messages.some(message => message.kind === "approval" && message.requestId === waiting.info.id)).toBe(true);
  expect(view.pending.map(request => request.id)).toEqual([waiting.info.id]);
  expect(() => service.replyLocal(group.id, "stranger", { requestId: waiting.info.id, decision: "allow" })).toThrow("not allowed");
  const other = store.saveGroup({ ...group, id: "other-group" });
  expect(() => service.replyLocal(other.id, "allowed-person", { requestId: waiting.info.id, decision: "allow" })).toThrow("does not belong");
  expect(() => service.replyLocal(group.id, "allowed-person", { requestId: waiting.info.id, decision: "allow", text: "not a tool answer" })).toThrow("does not match");
  service.replyLocal(group.id, "allowed-person", { requestId: waiting.info.id, decision: "allow" });
  expect(await waiting.reply).toEqual({ decision: "allow", scope: "once" }); expect(store.runPermissionOverrides(run.id, "burt").size).toBe(0);
  expect(() => service.replyLocal(group.id, "allowed-person", { requestId: waiting.info.id, decision: "allow" })).toThrow("does not belong");
});

it("validates trigger and public channel settings without storing external secrets", () => {
  expect(normalizeGitHubTrigger({ enabled: true, repository: "owner/repo", label: "review", subject: "pr", promptTemplate: "{{title}}" })?.subject).toBe("pr");
  expect(() => normalizeGitHubTrigger({ enabled: true, repository: "https://github.com/repo", label: "review" })).toThrow();
  expect(() => normalizeGroupChannel({ provider: "telegram", enabled: true, allowedSenders: ["123"], config: {} })).toThrow("no live connection");
  expect(() => normalizeGroupChannel({ provider: "telegram", enabled: false, allowedSenders: [], config: { botToken: "fixture-only" } })).toThrow("public fields only");
  expect(() => normalizeGroupChannel({ provider: "local", enabled: true, allowedSenders: [], config: {} })).toThrow("allowed sender");
  expect(normalizeGroupChannel({ provider: "local", enabled: true, allowedSenders: ["alice", "alice"], config: {} })?.allowedSenders).toEqual(["alice"]);
});

it.each([undefined,'invalid','2026-02-30T00:00:00Z',new Date(Date.now()-25*3600_000).toISOString()])('acknowledges expired or undated packets without claiming or running %#',updated_at=>{
 const claim=vi.spyOn(data,'claimDelivery'),request=signed('old-packet',{issue:{number:7,title:'Old',body:'text',updated_at}});
 expect(service.acceptGitHub(request.raw,request.headers)).toEqual({accepted:true,duplicate:false,runs:0});expect(claim).not.toHaveBeenCalled();expect(calls).toHaveLength(0);
});
it('does not replay an old signed packet after dedup retention expires',async()=>{
 const now=Date.now(), clock=vi.spyOn(Date,'now').mockReturnValue(now), request=signed();expect(service.acceptGitHub(request.raw,request.headers).runs).toBe(1);await vi.waitFor(()=>expect(data.listDrafts()).toHaveLength(1));
 clock.mockReturnValue(now+8*24*3600_000);const claim=vi.spyOn(data,'claimDelivery');expect(service.acceptGitHub(request.raw,request.headers).runs).toBe(0);expect(claim).not.toHaveBeenCalled();expect(calls).toHaveLength(1);
});
