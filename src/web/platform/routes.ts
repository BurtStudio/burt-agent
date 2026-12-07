/**
 * HTTP API for the platform screens: agents, groups, tasks, runs, permission
 * rules + inbox, memory, skills/plugins, context stats, preview helpers.
 * Mounted behind the server's auth + exact-Origin checks.
 */

import { randomUUID } from "node:crypto";
import { createReadStream, existsSync, realpathSync, statSync } from "node:fs";
import type http from "node:http";
import { extname, relative, resolve } from "node:path";
import { createPermissionContext, explainPermission } from "../../permissions/permission.js";
import type { PermissionBroker } from "../permission-broker.js";
import type { Agent, Group, GroupMode, GroupSchedule, PermissionLevel, PlatformStore, Rule } from "./store.js";
import { ALL_TOOLS, DEFAULT_GROUP_RULES, DEFAULT_UI_RULES } from "./store.js";
import { priceTable, validPrice } from "./pricing.js";
import { importFolder, pluginStatus } from "./plugins.js";
import { interject } from "./orchestrator.js";
import { dockerVersion, normalizePolicy } from "./sandbox.js";
import { findChrome } from "./inspect.js";
import { inspectPreview } from "./preview.js";
import { discoverDesigns } from "./design.js";
import { readPreviewPNG } from "./preview-files.js";
import type { Price } from "./pricing.js";
import type { RunEnv } from "./runner.js";
import { rulesFor, splitCommand } from "./runner.js";
import { runGroup } from "./orchestrator.js";
import type { TaskManager } from "./orchestrator.js";
import { addMemory, discoverPlugins, discoverSkills, setPluginEnabled, setSkillEnabled, syncProjectMemoryFile } from "./knowledge.js";
import { probeModels } from "../provider-store.js";
import type { ProviderStore } from "../provider-store.js";
import { applyReview, reviewFile } from "./reviews.js";
import { workspaceActivity } from "./activity.js";
import { sidebarSnapshot } from "./sidebar.js";
import { a2aOrigin, validateA2AHeaders, type A2ACredentialStore } from "../a2a-credentials.js";
import { A2AError, discoverA2A } from "./a2a-client.js";
import { IntegrationError, normalizeGitHubTrigger, normalizeGroupChannel } from "./integrations-config.js";
import { eventOnlyEnvironment, type IntegrationService } from "./integrations.js";
import { channelCatalog } from "./channel-adapters.js";
import { approvePanels, approvedPanel, availablePanels, panelContext, panelReview, revokePanels, PANEL_CSP } from "./panels.js";
import { installCatalog, readCatalog } from "./catalog.js";
import { configuredAgentBrand } from "../agent-brand.js";
import { connectionState, isLocalAgent, loadLocalConnections } from "../local-agent-connections.js";

export interface PlatformDeps {
  store: PlatformStore;
  tasks: TaskManager;
  env: RunEnv;
  broker: PermissionBroker;
  providers: ProviderStore | null;
  sharedModels?: boolean;
  a2aCredentials?: A2ACredentialStore | null;
  integrations?: IntegrationService | null;
  cwd: string;
  dataDir: string;
  catalogFile?: string;
  readJsonBody: (req: http.IncomingMessage, maxBytes?: number) => Promise<unknown>;
  lastContext: (sessionId?: string) => Record<string, unknown> | null;
  defaultAgentModel?: () => { providerId: string; model: string } | null;
}

type Res = http.ServerResponse;
const send = (res: Res, status: number, body: unknown) => {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
};
class BadRequest extends Error {}
const str = (v: unknown, max: number, field: string, required = false): string => {
  if (v === undefined || v === null) { if (required) throw new BadRequest(`${field} is required`); return ""; }
  if (typeof v !== "string") throw new BadRequest(`${field} must be text`);
  const s = v.trim();
  if (required && !s) throw new BadRequest(`${field} is required`);
  if (s.length > max) throw new BadRequest(`${field} is too long`);
  return s;
};

const ID = /^[a-z0-9][a-z0-9-]{0,40}$/;
const PERMISSIONS: PermissionLevel[] = ["readonly", "confirm", "auto"];
const MODES: GroupMode[] = ["leader", "debate", "pipeline", "free"];
const groupRuns = new Map<string, AbortController>();
const listeners = new Map<string, Set<Res>>();

/** Fan-out of run events to SSE subscribers. */
export function publish(ev: { runId: string }): void {
  for (const res of listeners.get(ev.runId) ?? []) res.write(`data: ${JSON.stringify(ev)}\n\n`);
}

function agentFromBody(body: Record<string, unknown>, prev: Agent | null, localAgentDataDir?: string): Agent {
  const adapter = (body.adapter ?? prev?.adapter ?? "builtin") as Agent["adapter"];
  if (!["builtin", "http", "cli", "a2a", "local"].includes(adapter)) throw new BadRequest("Unknown adapter");
  const permission = (body.permission ?? prev?.permission ?? "confirm") as PermissionLevel;
  if (!PERMISSIONS.includes(permission)) throw new BadRequest("Unknown permission level");
  const tools = Array.isArray(body.tools) ? body.tools.filter((t): t is string => typeof t === "string" && (ALL_TOOLS as readonly string[]).includes(t)) : (prev?.tools ?? ["file_read", "grep", "glob"]);
  const endpoint = body.endpoint !== undefined ? str(body.endpoint, 500, "endpoint") : (prev?.endpoint ?? "");
  if (adapter === "http" && endpoint && !/^https?:\/\//.test(endpoint)) throw new BadRequest("HTTP endpoint must start with http:// or https://");
  if (adapter === "cli" && endpoint) splitCommand(endpoint);
  if (adapter === "a2a") a2aOrigin(endpoint);
  if (adapter === "local" && (!localAgentDataDir || !isLocalAgent(endpoint) || prev?.builtin)) throw new BadRequest("Select a local OpenClaw or Hermes connection");
  const num = (v: unknown, d: number, min: number, max: number) => (typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.round(v))) : d);
  return {
    id: prev?.id ?? "", name: body.name !== undefined ? str(body.name, 40, "name", true) : prev!.name,
    role: body.role !== undefined ? str(body.role, 60, "role") : (prev?.role ?? ""),
    prompt: body.prompt !== undefined ? str(body.prompt, 8000, "prompt") : (prev?.prompt ?? ""),
    adapter, endpoint, providerId: body.providerId !== undefined ? str(body.providerId, 41, "providerId") : (prev?.providerId ?? ""),
    model: body.model !== undefined ? str(body.model, 200, "model") : (prev?.model ?? ""), tools, permission,
    maxTurns: num(body.maxTurns, prev?.maxTurns ?? 25, 1, 100), maxTokens: num(body.maxTokens, prev?.maxTokens ?? 400_000, 1000, 10_000_000),
    previewCheck: typeof body.previewCheck === "boolean" ? body.previewCheck : prev?.previewCheck ?? false,
    previewFixRounds: num(body.previewFixRounds, prev?.previewFixRounds ?? 2, 0, 5),
    previewEntry: body.previewEntry !== undefined ? str(body.previewEntry, 300, "previewEntry") : prev?.previewEntry ?? "",
    previewDesign: body.previewDesign !== undefined ? str(body.previewDesign, 300, "previewDesign") : prev?.previewDesign ?? "",
    color: body.color !== undefined ? str(body.color, 20, "color") : (prev?.color ?? "#E7E5E4"),
    icon: body.icon !== undefined ? str(body.icon, 20, "icon") : (prev?.icon ?? ""),
    builtin: prev?.builtin ?? false, enabled: typeof body.enabled === "boolean" ? body.enabled : (prev?.enabled ?? true), createdAt: prev?.createdAt ?? Date.now(),
  };
}

function scheduleFromBody(v: unknown, prev: GroupSchedule | undefined): GroupSchedule | undefined {
  if (v === undefined) return prev;
  if (v === null) return undefined;
  const o = v as Record<string, unknown>;
  const time = typeof o.time === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(o.time) ? o.time : "02:00";
  const days = Array.isArray(o.days) ? [...new Set(o.days.map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))] : [0, 1, 2, 3, 4, 5, 6];
  const prompt = str(o.prompt, 2000, "schedule prompt");
  if (o.enabled === true && !prompt) throw new BadRequest("A scheduled run needs a task description");
  return { enabled: o.enabled === true, time, days: days.length ? days : [0, 1, 2, 3, 4, 5, 6], prompt };
}

function groupFromBody(body: Record<string, unknown>, prev: Group | null, store: PlatformStore): Group {
  const mode = (body.mode ?? prev?.mode ?? "leader") as GroupMode;
  if (!MODES.includes(mode)) throw new BadRequest("Unknown mode");
  const members = Array.isArray(body.members)
    ? body.members.slice(0, 12).map((m) => ({ agentId: str((m as Record<string, unknown>).agentId, 41, "agentId", true), duty: str((m as Record<string, unknown>).duty, 80, "duty") }))
    : (prev?.members ?? []);
  for (const m of members) if (!store.getAgent(m.agentId)) throw new BadRequest(`Unknown agent ${m.agentId}`);
  const r = (body.rules ?? {}) as Record<string, unknown>;
  const pr = prev?.rules ?? DEFAULT_GROUP_RULES;
  const share = (r.share ?? {}) as Record<string, unknown>;
  return {
    id: prev?.id ?? randomUUID().slice(0, 8), name: body.name !== undefined ? str(body.name, 40, "name", true) : prev!.name, mode,
    leaderId: body.leaderId !== undefined ? str(body.leaderId, 41, "leaderId") : (prev?.leaderId ?? members[0]?.agentId ?? ""), members,
    rules: {
      maxRounds: typeof r.maxRounds === "number" ? Math.min(10, Math.max(1, Math.round(r.maxRounds))) : pr.maxRounds,
      threshold: (["majority", "two_thirds", "unanimous"].includes(r.threshold as string) ? r.threshold : pr.threshold) as Group["rules"]["threshold"],
      budgetTokens: typeof r.budgetTokens === "number" ? Math.max(0, Math.round(r.budgetTokens)) : pr.budgetTokens,
      onStall: (r.onStall === "ask" || r.onStall === "leader" ? r.onStall : pr.onStall) as Group["rules"]["onStall"],
      share: { workspace: typeof share.workspace === "boolean" ? share.workspace : pr.share.workspace, history: typeof share.history === "boolean" ? share.history : pr.share.history,
        memory: typeof share.memory === "boolean" ? share.memory : pr.share.memory, proposals: typeof share.proposals === "boolean" ? share.proposals : pr.share.proposals },
      schedule: scheduleFromBody(r.schedule, pr.schedule),
      github: normalizeGitHubTrigger(r.github, pr.github),
      channel: normalizeGroupChannel(r.channel, pr.channel),
    },
    createdAt: prev?.createdAt ?? Date.now(),
  };
}

export async function handlePlatform(req: http.IncomingMessage, res: Res, url: URL, d: PlatformDeps): Promise<boolean> {
  const path = url.pathname;
  if (!/^\/api\/(agents|groups|tasks|runs|reviews|rules|memories|skills|plugins|inbox|context|preview|pricing|sandbox|reply-language|integrations|channels|hooks|workspace\/(raw|stream|activity|sidebar))(\/|$)/.test(path)) return false;
  const method = req.method ?? "GET";
  const body = async () => ((await d.readJsonBody(req, seg[0] === "agents" ? 128_000 : undefined)) ?? {}) as Record<string, unknown>;
  const seg = path.split("/").slice(2); // e.g. ["agents", "<id>", "health"]
  try {
    if (seg[0] === "integrations" || seg[0] === "channels") {
      const service = d.integrations;
      if (!service) throw new IntegrationError("Integration service is unavailable", 503);
      const input = async () => (await d.readJsonBody(req, 100_000) ?? {}) as Record<string, unknown>;
      if (path === "/api/integrations/github") {
        if (method === "GET") return send(res, 200, service.data.githubView()), true;
        if (method === "PUT") { const b = await input(); service.data.setGithubSecret(b.secret as string | null | undefined); d.store.integrationsChanged("integrations"); return send(res, 200, service.data.githubView()), true; }
      }
      if (seg[0] === "integrations" && seg[1] === "drafts" && seg[2] && seg[3] === "review" && seg.length === 4 && method === "POST") {
        const b = await input(); if (b.decision !== "approve" && b.decision !== "reject") throw new IntegrationError("Invalid draft review decision");
        const draft = service.data.reviewDraft(seg[2], b.decision, b.text === undefined ? undefined : str(b.text, 20_000, "draft text", true));
        d.store.integrationsChanged(); return send(res, 200, { draft, sent: false }), true;
      }
      if (path === "/api/channels/catalog" && method === "GET") return send(res, 200, { channels: channelCatalog() }), true;
      if (seg[0] === "channels" && seg[1] === "local" && seg[2] === "groups" && seg[3] && seg.length === 5) {
        const id = seg[3];
        if (seg[4] === "messages" && method === "GET") {
          const after = Number(url.searchParams.get("after") ?? 0);
          if (!Number.isSafeInteger(after) || after < 0) throw new IntegrationError("Invalid channel message cursor");
          return send(res, 200, service.localMessages(id, after)), true;
        }
        if (seg[4] === "messages" && method === "POST") { const b = await input(); return send(res, 201, await service.sendLocal(id, str(b.senderId, 128, "senderId", true), str(b.text, 8000, "text", true))), true; }
        if (seg[4] === "replies" && method === "POST") {
          const b = await input(); if (b.decision !== "allow" && b.decision !== "deny") throw new IntegrationError("Invalid channel approval decision");
          if (b.scope !== undefined && b.scope !== "once") throw new IntegrationError("Channel approvals are one-time only");
          service.replyLocal(id, str(b.senderId, 128, "senderId", true), { requestId: str(b.requestId, 100, "requestId", true), decision: b.decision, ...(b.text === undefined ? {} : { text: str(b.text, 8000, "text", true) }) });
          return res.writeHead(204).end(), true;
        }
      }
      return res.writeHead(405).end(), true;
    }
    if (path === "/api/workspace/activity" && method === "GET") return send(res, 200, workspaceActivity(d.store, str(url.searchParams.get("runId"), 100, "runId"))), true;
    if (path === "/api/workspace/sidebar" && method === "GET") {
      const limit = Number(url.searchParams.get("limit") ?? 20);
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new BadRequest("Sidebar limit must be 1–200");
      return send(res, 200, sidebarSnapshot(d.store, d.broker, { limit, pendingDrafts: d.integrations?.data.pendingDraftCount() ?? 0 })), true;
    }
    if (path === "/api/workspace/stream" && method === "GET") {
      res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" });
      const stop = d.store.subscribe(event => {
        if (res.writableLength > 256 * 1024) { res.end(); return; }
        res.write(`id: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`);
      });
      // Reconnects resync from a bounded snapshot instead of replaying an unbounded log.
      res.write(`id: ${d.store.workspaceRevision}\ndata: ${JSON.stringify({ type: "resync", seq: d.store.workspaceRevision })}\n\n`);
      const ping = setInterval(() => res.write(": ping\n\n"), 20_000);
      res.on("close", () => { clearInterval(ping); stop(); });
      return true;
    }
    if (seg[0] === "reviews") {
      const id = seg[1];
      if (!id && method === "GET") {
        const file = url.searchParams.get("file");
        const status = url.searchParams.get("status") ?? undefined;
        if (status && !["open", "applied", "dismissed", "all"].includes(status)) throw new BadRequest("Unknown review status");
        return send(res, 200, d.store.reviewPage({ file: file === null ? undefined : reviewFile(file), runId: str(url.searchParams.get("runId"), 100, "runId"),
          status: status as "open" | "applied" | "dismissed" | "all" | undefined, limit: Number(url.searchParams.get("limit") ?? 50), cursor: str(url.searchParams.get("cursor"), 512, "cursor") })), true;
      }
      const review = id ? d.store.getReview(id) : null;
      if (!review) return send(res, 404, { error: "Unknown review comment" }), true;
      if (method === "POST" && seg[2] === "apply") {
        const b = await body();
        const task = await applyReview(d.store, review.id, str(b.agentId, 41, "agentId") || "burt", input => d.tasks.create(input), d.env.emit);
        return send(res, 200, { review: d.store.getReview(review.id), task }), true;
      }
      if (method === "PUT" && !seg[2]) {
        const b = await body();
        if (b.status !== "open" && b.status !== "dismissed") throw new BadRequest("Status must be open or dismissed; use apply to create a task");
        if (review.taskId) throw new BadRequest("This comment already has a task");
        const updated = d.store.saveReview({ ...review, status: b.status });
        d.env.emit(d.store.appendEvent(review.runId, "user", "review_status", b.status, { reviewId: review.id }));
        return send(res, 200, { review: updated }), true;
      }
      return res.writeHead(405).end(), true;
    }
    // ---------------------------------------------------------- agents
    if (seg[0] === "agents") {
      const id = seg[1];
      const fallback = d.defaultAgentModel?.() ?? null;
      const view = (agent: Agent) => ({
        ...agent, brand: configuredAgentBrand(agent, fallback, d.providers?.connection(agent.providerId)?.defaultModel),
        ...(agent.adapter === "a2a" ? { a2aAuth: d.a2aCredentials?.view(agent.id, agent.endpoint) ?? { configured: false, headerNames: [] } } : {}),
      });
      const saveAuth = (agent: Agent, b: Record<string, unknown>) => {
        if (b.a2aHeaders === undefined) return;
        if (agent.adapter !== "a2a") throw new BadRequest("A2A headers require an A2A agent");
        if (!d.a2aCredentials) throw new BadRequest("A2A credential storage unavailable");
        d.a2aCredentials.set(agent.id, agent.endpoint, validateA2AHeaders(b.a2aHeaders));
      };
      if (!id && method === "GET") return send(res, 200, { agents: d.store.listAgents().map(view), tools: ALL_TOOLS }), true;
      if (!id && method === "POST") {
        const b = await body();
        const a = agentFromBody(b, null, d.env.localAgentDataDir);
        a.id = (typeof b.id === "string" && ID.test(b.id) && !d.store.getAgent(b.id)) ? b.id : `agent-${randomUUID().slice(0, 6)}`;
        saveAuth(a, b);
        return send(res, 201, { agent: view(d.store.saveAgent(a)) }), true;
      }
      const prev = id ? d.store.getAgent(id) : null;
      if (!prev) return send(res, 404, { error: "Unknown agent" }), true;
      if (method === "PUT" && !seg[2]) {
        const b = await body(), next = { ...agentFromBody(b, prev, d.env.localAgentDataDir), id };
        saveAuth(next, b);
        return send(res, 200, { agent: view(d.store.saveAgent(next)) }), true;
      }
      if (method === "DELETE" && !seg[2]) {
        if (prev.builtin && id === "burt") return send(res, 400, { error: "The built-in Burt agent cannot be removed" }), true;
        d.store.deleteAgent(id);
        d.a2aCredentials?.delete(id);
        return res.writeHead(204).end(), true;
      }
      if (method === "POST" && seg[2] === "health") {
        if (prev.adapter === "local") {
          const dir = d.env.localAgentDataDir;
          const source = prev.endpoint;
          const state = dir && isLocalAgent(source)
            ? await loadLocalConnections(dir).then(config => connectionState(source, config, dir)).catch(() => "unavailable")
            : "unavailable";
          const detail = state === "ready" ? "Local connection ready" : state === "authentication"
            ? "Update the OpenClaw credential in Local setup" : "Check this agent in Local setup";
          return send(res, 200, { ok: state === "ready", detail }), true;
        }
        if (prev.adapter === "a2a") {
          const controller = new AbortController(), abort = () => controller.abort();
          res.once("close", abort);
          try {
            const card = await discoverA2A(prev.endpoint, { headers: d.env.a2aHeaders?.(prev) ?? {}, signal: controller.signal, timeoutMs: 10_000 });
            const { name, description, version, protocolVersion, streaming, skills } = card;
            return send(res, 200, { ok: true, detail: "A2A 1.0 connected", card: { name, description, version, protocolVersion, streaming, skills } }), true;
          } catch (e) { return send(res, 200, { ok: false, detail: e instanceof A2AError ? e.message : "A2A connection failed" }), true; }
          finally { res.off("close", abort); }
        }
        if (prev.adapter === "builtin") {
          try { const m = d.env.resolveModel(prev); return send(res, 200, { ok: true, detail: m.label }), true; }
          catch (e) { return send(res, 200, { ok: false, detail: (e as Error).message }), true; }
        }
        if (prev.adapter === "http") {
          if (!prev.endpoint) return send(res, 200, { ok: false, detail: "No endpoint configured" }), true;
          const key = prev.providerId && d.providers?.get(prev.providerId)?.configured
            ? d.sharedModels ? d.providers.keyForEndpoint(prev.providerId, prev.endpoint) : d.providers.resolveKey(prev.providerId)
            : "";
          const r = await probeModels("openai", prev.endpoint, key);
          return send(res, 200, { ok: r.ok, detail: r.ok ? `${r.models.length} models` : r.error }), true;
        }
        try {
          const argv = splitCommand(prev.endpoint);
          if (!argv.length) throw new Error("No command configured");
          return send(res, 200, { ok: true, detail: argv[0] }), true;
        } catch (e) { return send(res, 200, { ok: false, detail: (e as Error).message }), true; }
      }
      return res.writeHead(405).end(), true;
    }

    // ---------------------------------------------------------- groups
    if (seg[0] === "groups") {
      const id = seg[1];
      const saveGroup = (group: Group) => { if (group.rules.github?.enabled) eventOnlyEnvironment(group, d.env); return d.store.saveGroup(group); };
      if (!id && method === "GET") return send(res, 200, { groups: d.store.listGroups() }), true;
      if (!id && method === "POST") return send(res, 201, { group: saveGroup(groupFromBody(await body(), null, d.store)) }), true;
      const prev = id ? d.store.getGroup(id) : null;
      if (!prev) return send(res, 404, { error: "Unknown group" }), true;
      if (method === "GET" && seg[2] === "latest-run" && seg.length === 3) return send(res, 200, d.store.latestGroupRun(id)), true;
      if (method === "PUT" && !seg[2]) return send(res, 200, { group: saveGroup({ ...groupFromBody(await body(), prev, d.store), id }) }), true;
      if (method === "DELETE" && !seg[2]) return d.store.deleteGroup(id), res.writeHead(204).end(), true;
      if (method === "POST" && seg[2] === "run") {
        const b = await body();
        const prompt = str(b.prompt, 20_000, "prompt", true);
        const run = d.store.createRun("group", `${prev.name}: ${prompt.slice(0, 80)}`, prev.id);
        d.env.emit(d.store.recordInitialPrompt(run.id, prompt));
        const ctrl = new AbortController();
        groupRuns.set(run.id, ctrl);
        // Discussion runs are read-only by design; implementation goes through a task.
        void runGroup({ ...prev }, prompt, d.env, run.id, d.cwd, ctrl.signal, prev.name, true)
          .then((o) => d.store.updateRun(run.id, { status: ctrl.signal.aborted ? "stopped" : o.ok ? "done" : "failed", endedAt: Date.now(), summary: o.text.slice(0, 4000) }))
          .catch((e) => { d.store.appendEvent(run.id, "group", "error", (e as Error).message); d.store.updateRun(run.id, { status: "failed", endedAt: Date.now(), summary: (e as Error).message }); })
          .finally(() => groupRuns.delete(run.id));
        return send(res, 202, { runId: run.id }), true;
      }
      return res.writeHead(405).end(), true;
    }

    // ---------------------------------------------------------- tasks
    if (seg[0] === "tasks") {
      const id = seg[1];
      if (!id && method === "GET") {
        const tasks = d.store.listTasks().filter(task => task.status !== "discarded");
        const runs = [...new Set(tasks.map(task => task.runId).filter(Boolean))].flatMap(runId => {
          const run = d.store.getRun(runId); return run ? [{ ...run, live: d.store.isRunLive(runId) }] : [];
        });
        return send(res, 200, { tasks, runs, concurrency: d.tasks.concurrency }), true;
      }
      if (!id && method === "POST") {
        const b = await body();
        return send(res, 201, { task: await d.tasks.create({ title: str(b.title, 120, "title"), prompt: str(b.prompt, 20_000, "prompt", true), agentId: str(b.agentId, 41, "agentId") || undefined, groupId: str(b.groupId, 41, "groupId") || undefined }) }), true;
      }
      if (id === "settings" && method === "PUT") {
        const b = await body();
        const n = Number(b.concurrency);
        if (!Number.isInteger(n) || n < 1 || n > 8) throw new BadRequest("Concurrency must be 1–8");
        d.store.kvSet("task_concurrency", String(n));
        return send(res, 200, { concurrency: n }), true;
      }
      const t = id ? d.store.getTask(id) : null;
      if (!t) return send(res, 404, { error: "Unknown task" }), true;
      if (method === "GET" && !seg[2]) return send(res, 200, { task: t }), true;
      if (method === "GET" && seg[2] === "diff") {
        const available = !!t.worktree && existsSync(t.worktree);
        return send(res, 200, { diff: available ? await d.tasks.diff(id) : "", available }), true;
      }
      if (method === "POST" && seg[2] === "stop") return d.tasks.stop(id), send(res, 200, { ok: true }), true;
      if (method === "POST" && seg[2] === "merge") return await d.tasks.merge(id), send(res, 200, { ok: true }), true;
      if (method === "POST" && seg[2] === "pr") return send(res, 200, await d.tasks.openPr(id)), true;
      if (method === "POST" && seg[2] === "discard") return await d.tasks.discard(id), send(res, 200, { ok: true }), true;
      if (method === "POST" && seg[2] === "rollback") { const b = await body(); await d.tasks.rollback(id, str(b.sha, 40, "sha", true)); return send(res, 200, { ok: true }), true; }
      return res.writeHead(405).end(), true;
    }

    // ---------------------------------------------------------- runs
    if (seg[0] === "runs") {
      const id = seg[1];
      if (!id && method === "GET") {
        const limit = Number(url.searchParams.get("limit") ?? 100);
        if (!Number.isInteger(limit) || limit < 1) throw new BadRequest("Run limit must be a positive integer");
        return send(res, 200, { runs: d.store.listRuns(Math.min(200, limit)).map(run => ({ ...run, live: d.store.isRunLive(run.id) })) }), true;
      }
      const run = id ? d.store.getRun(id) : null;
      if (!run) return send(res, 404, { error: "Unknown run" }), true;
      if (method === "GET" && seg[2] === "preview" && seg.length === 5) {
        try {
          const png = readPreviewPNG(d.dataDir, id, seg[3], seg[4]);
          res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" }); res.end(png); return true;
        } catch { return send(res, 404, { error: "Preview artifact is unavailable" }), true; }
      }
      const after = Number(url.searchParams.get("after") ?? 0);
      if (!Number.isSafeInteger(after) || after < 0) throw new BadRequest("after must be a nonnegative integer");
      if (method === "GET" && !seg[2]) return send(res, 200, { run: { ...run, live: d.store.isRunLive(run.id) }, ...d.store.eventPage(id, after) }), true;
      if (method === "GET" && seg[2] === "stream") {
        res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" });
        for (const ev of d.store.listEvents(id, after)) res.write(`data: ${JSON.stringify(ev)}\n\n`);
        const set = listeners.get(id) ?? new Set<Res>();
        set.add(res); listeners.set(id, set);
        const ping = setInterval(() => res.write(": ping\n\n"), 20_000);
        res.on("close", () => { clearInterval(ping); set.delete(res); if (!set.size) listeners.delete(id); });
        return true;
      }
      if (method === "POST" && seg[2] === "interject") {
        if (run.status !== "running" && run.status !== "awaiting") throw new BadRequest("This run has finished");
        const b = await body();
        interject(run.id, str(b.text, 2000, "text", true));
        return send(res, 200, { ok: true }), true;
      }
      if (method === "POST" && seg[2] === "stop") {
        d.integrations?.stopRun(id);
        groupRuns.get(id)?.abort();
        if (run.kind === "task") { try { d.tasks.stop(run.refId); } catch { /* finished */ } }
        return send(res, 200, { ok: true }), true;
      }
      return res.writeHead(405).end(), true;
    }

    // ---------------------------------------------------------- inbox (pending permissions everywhere)
    if (seg[0] === "inbox" && method === "GET") return send(res, 200, { pending: d.broker.list(), drafts: d.integrations?.data.listDrafts() ?? [], draftCount: d.integrations?.data.pendingDraftCount() ?? 0 }), true;

    // ---------------------------------------------------------- rules
    if (seg[0] === "rules") {
      if (!seg[1] && method === "GET") return send(res, 200, { rules: d.store.listRules(), configRules: d.env.configRules.length }), true;
      if (!seg[1] && method === "PUT") {
        const b = await body();
        if (!Array.isArray(b.rules) || b.rules.length > 200) throw new BadRequest("rules must be a list (≤ 200)");
        const rules: Rule[] = b.rules.map((r, i) => {
          const o = r as Record<string, unknown>;
          const action = o.action as Rule["action"];
          if (!["allow", "ask", "deny"].includes(action)) throw new BadRequest("action must be allow, ask or deny");
          return { id: typeof o.id === "string" && o.id ? o.id : randomUUID(), position: i, tool: str(o.tool, 120, "tool", true), pattern: str(o.pattern, 400, "pattern"), scope: str(o.scope, 41, "scope") || "*", action, reason: str(o.reason, 120, "reason") };
        });
        return send(res, 200, { rules: d.store.replaceRules(rules) }), true;
      }
      if (seg[1] === "reset" && method === "POST") {
        return send(res, 200, { rules: d.store.replaceRules(DEFAULT_UI_RULES.map((r, i) => ({ ...r, id: randomUUID(), position: i }))) }), true;
      }
      if (seg[1] === "test" && method === "POST") {
        const b = await body();
        const tool = str(b.tool, 120, "tool", true);
        const agentId = str(b.agentId, 41, "agentId") || "burt";
        const input = (typeof b.input === "object" && b.input) ? (b.input as Record<string, unknown>) : {};
        const rules = rulesFor(d.store, agentId, d.env.configRules);
        const agent = d.store.getAgent(agentId);
        const r = explainPermission(tool, input, createPermissionContext(agent?.permission === "auto" ? "permissive" : "normal", rules));
        const uiIndex = r.ruleIndex !== null ? r.ruleIndex - d.env.configRules.length : null;
        const uiRules = d.store.listRules().filter((x) => x.scope === "*" || x.scope === agentId);
        return send(res, 200, { behavior: r.decision.behavior, reason: r.decision.message ?? null, source: r.source,
          ruleId: uiIndex !== null && uiIndex >= 0 ? uiRules[uiIndex]?.id ?? null : null, fromConfig: uiIndex !== null && uiIndex < 0 }), true;
      }
      return res.writeHead(405).end(), true;
    }

    // ---------------------------------------------------------- memories
    if (seg[0] === "memories") {
      const id = seg[1];
      if (!id && method === "GET") return send(res, 200, { memories: d.store.listMemories() }), true;
      if (!id && method === "POST") {
        const b = await body();
        const scope = (b.scope ?? "project") as "project" | "user" | "agent" | "group";
        if (!["project", "user", "agent", "group"].includes(scope)) throw new BadRequest("Unknown scope");
        return send(res, 201, { memory: addMemory(d.store, d.cwd, { scope, scopeId: str(b.scopeId, 41, "scopeId"), text: str(b.text, 1000, "text", true), source: "手动添加", status: "approved" }) }), true;
      }
      const m = d.store.listMemories().find((x) => x.id === id);
      if (!m) return send(res, 404, { error: "Unknown memory" }), true;
      if (method === "PUT") {
        const b = await body();
        const next = { ...m, text: b.text !== undefined ? str(b.text, 1000, "text", true) : m.text, status: b.status === "approved" ? "approved" as const : m.status };
        d.store.saveMemory(next); syncProjectMemoryFile(d.store, d.cwd);
        return send(res, 200, { memory: next }), true;
      }
      if (method === "DELETE") { d.store.deleteMemory(id); syncProjectMemoryFile(d.store, d.cwd); return res.writeHead(204).end(), true; }
      return res.writeHead(405).end(), true;
    }

    // ---------------------------------------------------------- skills & plugins
    if (seg[0] === "skills") {
      if (method === "POST" && seg[1] === "import") {
        const b = await body();
        try { const name = importFolder(str(b.path, 1000, "path", true), resolve(d.cwd, ".burt", "skills"), "SKILL.md"); return send(res, 201, { id: `project:${name}` }), true; }
        catch (e) { throw new BadRequest((e as Error).message); }
      }
      if (method === "GET") return send(res, 200, { skills: discoverSkills(d.cwd, d.dataDir, d.store).map(({ body: b, ...s }) => ({ ...s, preview: b.slice(0, 1200) })) }), true;
      if (method === "PUT" && seg[1]) { const b = await body(); setSkillEnabled(d.store, decodeURIComponent(seg[1]), b.enabled === true); return send(res, 200, { ok: true }), true; }
      return res.writeHead(405).end(), true;
    }
    if (seg[0] === "plugins") {
      if (path === "/api/plugins/catalog" && method === "GET") return send(res, 200, { entries: readCatalog(d.catalogFile ?? resolve(d.cwd, "docs/plugins/catalog.json")) }), true;
      if (path === "/api/plugins/catalog/install" && method === "POST") {
        const b = (await d.readJsonBody(req, 4000) ?? {}) as Record<string, unknown>;
        return send(res, 201, await installCatalog(d.catalogFile ?? resolve(d.cwd, "docs/plugins/catalog.json"), d.dataDir, d.store, str(b.id, 64, "id", true), str(b.sha256, 64, "sha256", true))), true;
      }
      if (path === "/api/plugins/panels" && method === "GET") return send(res, 200, { panels: availablePanels(d.dataDir, d.store) }), true;
      if (seg.length === 3 && seg[2] === "review" && method === "GET") return send(res, 200, panelReview(d.dataDir, d.store, seg[1]!)), true;
      if (seg.length === 5 && seg[2] === "panels" && method === "GET") {
        const { panel, html } = approvedPanel(d.dataDir, d.store, seg[1]!, seg[3]!, url.searchParams.get("digest") ?? "");
        if (seg[4] === "document") {
          res.removeHeader("X-Frame-Options");
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": PANEL_CSP, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff" });
          res.end(html); return true;
        }
        if (seg[4] === "context") {
          const api = url.searchParams.get("api") ?? "";
          if (!panel.apis.includes(api)) throw new BadRequest("Panel API is not declared");
          return send(res, 200, panelContext(d.store, api, str(url.searchParams.get("runId"), 100, "runId"))), true;
        }
      }
      if (method === "POST" && seg[1] === "import") {
        const b = await body();
        try { const name = importFolder(str(b.path, 1000, "path", true), resolve(d.dataDir, "plugins"), "burt-plugin.json"); return send(res, 201, { id: name }), true; }
        catch (e) { throw new BadRequest((e as Error).message); }
      }
      if (method === "GET" && seg.length === 1) return send(res, 200, { plugins: discoverPlugins(d.dataDir, d.store), status: await pluginStatus(d.dataDir, d.store, d.cwd), dir: resolve(d.dataDir, "plugins") }), true;
      if (method === "PUT" && seg.length === 2 && seg[1]) {
        const b = await body(), id = decodeURIComponent(seg[1]);
        if (b.enabled === true) approvePanels(d.dataDir, d.store, id, typeof b.digest === "string" ? b.digest : undefined);
        else revokePanels(d.store, id);
        setPluginEnabled(d.store, id, b.enabled === true); d.store.integrationsChanged(); return send(res, 200, { ok: true }), true;
      }
      return res.writeHead(405).end(), true;
    }

    // ---------------------------------------------------------- context & usage
    if (seg[0] === "context" && method === "GET") {
      const start = new Date(); start.setHours(0, 0, 0, 0);
      const usage = d.store.usageSince(start.getTime()).map((u) => ({ ...u, name: d.store.getAgent(u.agentId)?.name ?? u.agentId }));
      const { spentToday, costKnown } = d.store.spendSummarySince(start.getTime());
      const b = d.store.budget();
      const sid = url.searchParams.get("sessionId") ?? "";
      const okSid = /^[A-Za-z0-9_-]{1,128}$/.test(sid);
      const summary = okSid ? JSON.parse(d.store.kvGet(`session_summary:${sid}`) ?? "null") : null;
      const session = okSid ? d.store.sessionCost(sid) : null;
      return send(res, 200, { context: d.lastContext(url.searchParams.get("sessionId") || undefined), usage, spentToday, costKnown, budget: b, summary, session }), true;
    }

    // ---------------------------------------------------------- reply language
    if (seg[0] === "reply-language") {
      if (method === "GET") return send(res, 200, JSON.parse(d.store.kvGet("reply_language") ?? '{"mode":"follow"}')), true;
      if (method === "PUT") {
        const b = await body();
        const mode = b.mode === "ui" || b.mode === "fixed" ? b.mode : "follow";
        const lang = ["zh-CN", "en", "ja"].includes(b.lang as string) ? b.lang as string : "";
        if (mode !== "follow" && !lang) throw new BadRequest("Pick a language");
        d.store.kvSet("reply_language", JSON.stringify({ mode, lang }));
        return send(res, 200, { mode, lang }), true;
      }
      return res.writeHead(405).end(), true;
    }

    // ---------------------------------------------------------- sandbox policy
    if (seg[0] === "sandbox") {
      if (method === "GET") return send(res, 200, { policy: d.store.sandbox(), docker: dockerVersion() }), true;
      if (method === "PUT") {
        const b = await body();
        const p = normalizePolicy(b.policy);
        if (p.mode === "container" && !dockerVersion()) throw new BadRequest("Docker is not available on this machine, so commands cannot run in a container");
        return send(res, 200, { policy: d.store.setSandbox(p), docker: dockerVersion() }), true;
      }
      return res.writeHead(405).end(), true;
    }

    // ---------------------------------------------------------- prices & budget
    if (seg[0] === "pricing") {
      const start = new Date(); start.setHours(0, 0, 0, 0);
      const pricing = () => {
        const { spentToday, costKnown } = d.store.spendSummarySince(start.getTime());
        return { prices: priceTable(d.store.prices()), budget: d.store.budget(), spentToday, costKnown };
      };
      if (method === "GET") return send(res, 200, pricing()), true;
      if (method === "PUT") {
        const b = await body();
        if (b.prices !== undefined) {
          if (typeof b.prices !== "object" || b.prices === null || Object.keys(b.prices).length > 200) throw new BadRequest("prices must be an object (≤ 200 models)");
          const next: Record<string, Price> = {};
          for (const [k, v] of Object.entries(b.prices as Record<string, unknown>)) {
            const key = k.trim();
            const p = validPrice(v);
            if (!key || key.length > 120 || !/^[\w.:/@*-]+$/.test(key) || !p) throw new BadRequest(`Invalid price for "${k}"`);
            next[key] = p;
          }
          d.store.setPrices(next);
        }
        if (b.budget !== undefined) {
          const o = (b.budget ?? {}) as Record<string, unknown>;
          const n = (x: unknown) => { const v = Number(x ?? 0); if (!Number.isFinite(v) || v < 0 || v > 1_000_000) throw new BadRequest("Budget must be a non-negative number"); return v; };
          d.store.setBudget({ dailyUsd: n(o.dailyUsd), perTaskUsd: n(o.perTaskUsd) });
        }
        return send(res, 200, pricing()), true;
      }
      return res.writeHead(405).end(), true;
    }

    // ---------------------------------------------------------- preview helpers
    if (seg[0] === "preview" && seg[1] === "inspect" && method === "POST") {
      // Screenshot the configured app at a device size, collect console output and failed
      // requests, describe elements at the given points and, for a PNG design, diff the two.
      const target = d.store.kvGet("preview_url") ?? "";
      if (!target) throw new BadRequest("Set the app URL first");
      if (!findChrome()) return send(res, 501, { error: "No Chrome or Chromium found on this machine. Install one, or set BURT_CHROME to its path.", code: "NO_CHROME" }), true;
      const b = await body();
      const width = Math.round(Number(b.width)), height = Math.round(Number(b.height));
      if (!(width >= 200 && width <= 2560 && height >= 200 && height <= 2560)) throw new BadRequest("width and height must be 200–2560");
      const points = Array.isArray(b.points) ? b.points.slice(0, 20).map((p: { x?: unknown; y?: unknown }) => ({ x: Math.max(0, Math.min(width - 1, Math.round(Number(p?.x)))), y: Math.max(0, Math.min(height - 1, Math.round(Number(p?.y)))) })).filter((p: { x: number; y: number }) => Number.isFinite(p.x) && Number.isFinite(p.y)) : [];
      const designPath = b.design ? str(b.design, 300, "design") : "";
      const comparison = b.comparison === "styles" ? "styles" : "pixels";
      try { return send(res, 200, await inspectPreview(target, d.cwd, width, height, points, designPath, comparison)), true; }
      catch (e) {
        const code = (e as { code?: string }).code;
        return send(res, code === "BUSY" ? 409 : 502, { error: e instanceof Error ? e.message : String(e) }), true;
      }
    }
    if (seg[0] === "preview") {
      if (method === "GET") {
        const saved = JSON.parse(d.store.kvGet("preview_designs") ?? "[]");
        return send(res, 200, { url: d.store.kvGet("preview_url") ?? "", designs: [...new Set([...(Array.isArray(saved) ? saved : []), ...discoverDesigns(d.cwd)])].slice(0, 200), inspector: !!findChrome() }), true;
      }
      if (method === "PUT") {
        const b = await body();
        const u = b.url === undefined ? d.store.kvGet("preview_url") ?? "" : str(b.url, 300, "url");
        if (u && !/^https?:\/\/[^\s]+$/.test(u)) throw new BadRequest("Preview URL must start with http:// or https://");
        d.store.kvSet("preview_url", u);
        if (Array.isArray(b.designs)) d.store.kvSet("preview_designs", JSON.stringify(b.designs.slice(0, 50).map((x) => str(x, 300, "design"))));
        return send(res, 200, { ok: true }), true;
      }
      return res.writeHead(405).end(), true;
    }
    if (seg[0] === "workspace" && seg[1] === "raw" && method === "GET") {
      const p = url.searchParams.get("path") ?? "";
      const root = resolve(d.cwd);
      const full = resolve(root, p);
      const rel = relative(root, full);
      if (!p || rel.startsWith("..") || resolve(full) === root) return send(res, 400, { error: "Invalid path" }), true;
      const types: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };
      const type = types[extname(full).toLowerCase()];
      if (!type) return send(res, 415, { error: "Only images can be previewed" }), true;
      try {
        const st = statSync(full); if (!st.isFile() || st.size > 20 * 1024 * 1024) throw new Error();
        const realRoot = realpathSync(root), real = realpathSync(full);
        if (relative(realRoot, real).startsWith("..")) throw new Error();
      } catch { return send(res, 404, { error: "Not found" }), true; }
      res.writeHead(200, { "Content-Type": type, "Content-Security-Policy": "default-src 'none'" });
      createReadStream(full).pipe(res);
      return true;
    }
    return false;
  } catch (e) {
    if (e instanceof IntegrationError) return send(res, e.status, { error: e.message }), true;
    if (e instanceof BadRequest || e instanceof SyntaxError) return send(res, 400, { error: e.message }), true;
    if (e instanceof Error && !(e as NodeJS.ErrnoException).code) return send(res, 400, { error: e.message }), true;
    throw e;
  }
}
