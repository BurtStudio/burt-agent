import { totalInputTokens, usageData } from "../core/usage.js";
import { randomUUID } from "node:crypto";
import { ChatRequests } from "./chat-requests.js";
/**
 * Local HTTP server + SSE for the Burt web UI.
 * Binds to loopback only by default.
 */

import { createReadStream, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { stat } from "node:fs/promises";
import http from "node:http";
import { extname, join, resolve } from "node:path";
import { loadConfig } from "../config/config.js";
import { createProvider } from "../providers/index.js";
import type { ProviderName } from "../providers/index.js";
import { queryLoop } from "../core/query.js";
import type { Message, QueryEvent } from "../core/types.js";
import { getAllTools } from "../core/tool-registry.js";
import {
  listDir,
  readWorkspaceFile,
  writeWorkspaceFile,
  workspaceLabel,
} from "./workspace.js";
import {
  isGitRepo,
  getGitStatus,
  gitAdd,
  gitReset,
  gitCommit,
  gitPush,
  gitDiff,
  gitFileVersions,
  gitLog,
  gitBranches,
  gitCheckout,
  gitCheckoutNew,
} from "./git.js";
import { workspaceSearch } from "./search.js";
import { attachTerminalServer } from "./terminal.js";
import { AUTH_CHALLENGE, loadWebAccessPolicy } from "./access.js";
import { createPermissionContext } from "../permissions/permission.js";
import type { PermissionContext } from "../permissions/permission.js";
import { DEFAULT_RULES } from "../permissions/rules.js";
import {
  PermissionBroker,
  parsePermissionReply,
  validPermissionReply,
  summarizeToolInput,
} from "./permission-broker.js";
import { permissionMetadata } from "./permission-metadata.js";
import { isValidSessionId, openSessionStore } from "./session-store.js";
import { VERSION } from "../version.js";
import { summarizeHistory } from "./chat-history.js";
import { PRESETS, ProviderError, ProviderStore, probeModels } from "./provider-store.js";
import { A2ACredentialStore } from "./a2a-credentials.js";
import { IntegrationStore } from "./integration-store.js";
import { IntegrationService } from "./platform/integrations.js";
import { handleGitHubHook } from "./platform/github-hook-route.js";
import type { ProviderUpdate } from "./provider-store.js";
import { defaultDataDir } from "./session-store.js";
import type { Provider } from "../providers/index.js";
import type { PermissionRule } from "../permissions/permission.js";
import { PlatformStore } from "./platform/store.js";
import type { Agent } from "./platform/store.js";
import type { ResolvedModel, RunEnv } from "./platform/runner.js";
import { rulesFor } from "./platform/runner.js";
import { TaskManager } from "./platform/orchestrator.js";
import { handlePlatform, publish } from "./platform/routes.js";
import { discoverSkills, memoryPrompt, rememberTool, skillsIndexPrompt, useSkillTool } from "./platform/knowledge.js";

import "../tools/index.js";
import { pluginHooks, pluginTools, withHooks } from "./platform/plugins.js";
import { guardTools } from "./platform/sandbox.js";
import { AUTO_COMPACT_RATIO, applySummary, findCut, parseSummary, summaryPrompt } from "./compaction.js";
import type { SessionSummary } from "./compaction.js";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".json": "application/json; charset=utf-8",
};

const PERMISSION_PATH_RE = /^\/api\/permissions\/([0-9a-f-]{36})$/;
const PROVIDER_PATH_RE = /^\/api\/providers\/([a-z][a-z0-9-]{1,40})(\/test|\/default)?$/;

function serializeEvent(ev: QueryEvent): Record<string, unknown> {
  if (ev.type === "error") {
    return {
      type: "error",
      error: { message: ev.error.message, name: ev.error.name },
      recoverable: ev.recoverable,
    };
  }
  return { ...(ev as unknown as Record<string, unknown>) };
}

function writeSse(res: http.ServerResponse, data: unknown): void {
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

async function readJsonBody(req: http.IncomingMessage, maxBytes = Infinity): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += Buffer.byteLength(chunk);
    if (size > maxBytes) throw new Error("Request body is too large");
    chunks.push(chunk as Buffer);
  }
  const raw = Buffer.concat(chunks).toString("utf-8");
  if (!raw.trim()) return null;
  return JSON.parse(raw) as unknown;
}

export interface WebServerOptions {
  cwd: string;
  port: number;
  host?: string;
}

export async function startWebServer(options: WebServerOptions): Promise<void> {
  const { cwd, port, host = "127.0.0.1" } = options;
  // Serve the UI that ships with Burt (dist/../web/public), whatever workspace is open.
  const bundledUi = resolve(fileURLToPath(new URL("../web/public", import.meta.url)));
  const staticRoot = existsSync(join(bundledUi, "index.html")) ? bundledUi : resolve(join(cwd, "web", "public"));

  // Validate access before loading providers or accepting any connection.
  const access = loadWebAccessPolicy();
  const config = await loadConfig(cwd, {});
  // Environment / config-file provider (kept so existing deployments work unchanged).
  const legacyProvider = createProvider(config.provider, {
    apiKey: config.apiKeys[config.provider],
  });
  const legacyValid = (await legacyProvider.validateConfig()).valid;

  // Providers configured in the UI. If the settings database cannot open, the UI says so.
  let providers: ProviderStore | null = null;
  let providersError = "";
  try {
    providers = await ProviderStore.open(defaultDataDir());
  } catch (e) {
    providersError = e instanceof Error ? e.message : String(e);
  }

  interface Active { provider: Provider; model: string; providerId: string; providerName: string; source: "ui" | "env" }
  const clientCache = new Map<string, Provider>();
  const resolveActive = (): Active | null => {
    const id = providers?.getSetting("default_provider");
    if (providers && id) {
      const conn = providers.connection(id);
      if (conn) {
        const cacheKey = `${id}:${conn.updatedAt}`;
        let client = clientCache.get(cacheKey);
        if (!client) {
          const apiKey = providers.resolveKey(id) || "not-required";
          client = createProvider(conn.kind, { apiKey, baseUrl: conn.baseUrl });
          clientCache.clear();
          clientCache.set(cacheKey, client);
        }
        return { provider: client, model: conn.defaultModel || client.defaultModel, providerId: id, providerName: conn.name, source: "ui" };
      }
    }
    if (legacyValid) {
      return { provider: legacyProvider, model: config.model, providerId: config.provider, providerName: config.provider, source: "env" };
    }
    return null;
  };

  const tools = getAllTools();

  const store = await openSessionStore();
  const sessionCache = new Map<string, Message[]>();
  const activeChats = new ChatRequests();
  const permissionContexts = new Map<string, PermissionContext>();
  const broker = new PermissionBroker();
  const dataDir = defaultDataDir();
  let a2aCredentials: A2ACredentialStore | null = null;
  try { a2aCredentials = await A2ACredentialStore.open(dataDir); } catch { /* The A2A API reports unavailable storage without exposing filesystem details. */ }
  const baseSystemPrompt = (dir: string) => config.systemPrompt
    .replace("{{cwd}}", dir)
    .replace("{{os}}", process.platform)
    .replace("{{date}}", new Date().toISOString().split("T")[0]) + replyLanguageLine();
  // Settings → General → reply language: follow the user, or always one language.
  const LANG_NAMES: Record<string, string> = { "zh-CN": "Simplified Chinese", en: "English", ja: "Japanese" };
  function replyLanguageLine(): string {
    let pref: { mode?: string; lang?: string } = {};
    try { pref = JSON.parse(platform?.kvGet("reply_language") ?? "{}") as typeof pref; } catch { pref = {}; }
    if ((pref.mode === "ui" || pref.mode === "fixed") && pref.lang && LANG_NAMES[pref.lang]) return `\n\nAlways reply in ${LANG_NAMES[pref.lang]}.`;
    return "\n\nReply in the language the user writes in.";
  }

  // Agents, groups, tasks, runs, rules, memory. Optional: the workspace still works without it.
  let platform: PlatformStore | null = null;
  let platformError = "";
  try {
    platform = await PlatformStore.open(dataDir);
  } catch (e) {
    platformError = e instanceof Error ? e.message : String(e);
  }
  // Install after the asynchronous store initialization, before any HTTP request
  // or task can create a permission. Timeout/cancel changes use the same path.
  const permissionStore = platform;
  const stopPermissionUpdates = permissionStore
    ? broker.subscribe(change => permissionStore.permissionsChanged(change.runId))
    : () => {};
  const configRules = config.permissionRules as PermissionRule[];

  const resolveForAgent = (agent: Agent): ResolvedModel => {
    const keyFor = (id: string) => (id && providers?.get(id)?.configured ? providers.resolveKey(id) : "");
    if (agent.adapter === "http") {
      if (!agent.endpoint) throw new Error(`${agent.name} has no endpoint configured`);
      const client = createProvider("openai", { apiKey: keyFor(agent.providerId) || "not-required", baseUrl: agent.endpoint });
      return { provider: client, model: agent.model || "default", label: `${agent.model || "default"} · ${agent.endpoint}` };
    }
    const conn = agent.providerId ? providers?.connection(agent.providerId) : null;
    if (conn) {
      const client = createProvider(conn.kind, { apiKey: keyFor(agent.providerId) || "not-required", baseUrl: conn.baseUrl });
      const model = agent.model || conn.defaultModel || client.defaultModel;
      return { provider: client, model, label: `${model} · ${conn.name}` };
    }
    const a = resolveActive();
    if (!a) throw new Error("No model is configured yet. Open Settings → Models & keys.");
    const model = agent.model || a.model;
    return { provider: a.provider, model, label: `${model} · ${a.providerName}` };
  };

  let lastContext: Record<string, unknown> | null = null;
  const sessionContexts = new Map<string, Record<string, unknown>>();
  const runEnv: RunEnv | null = platform ? {
    store: platform, broker, resolveModel: resolveForAgent,
    skills: () => discoverSkills(cwd, dataDir, platform!),
    baseSystemPrompt, maxTokens: config.maxTokens, temperature: config.temperature,
    configRules, emit: publish,
    a2aHeaders: agent => {
      if (!a2aCredentials) throw new Error("A2A credential storage unavailable");
      return a2aCredentials.resolve(agent.id, agent.endpoint);
    },
    pluginTools: (wsDir: string) => pluginTools(dataDir, platform!, wsDir),
    hookTools: (list, wsDir) => withHooks(list, pluginHooks(dataDir, platform!), wsDir),
  } : null;
  const taskManager = runEnv ? new TaskManager(runEnv, cwd, dataDir) : null;
  let integrations: IntegrationService | null = null;
  if (runEnv && taskManager) {
    try { integrations = new IntegrationService(await IntegrationStore.open(dataDir), runEnv, taskManager, cwd); }
    catch { /* Other app features remain available; integration routes report a fixed unavailable error. */ }
  }
  taskManager?.startScheduler();

  const getSession = (id: string): Message[] => {
    let messages = sessionCache.get(id);
    if (!messages) {
      messages = store.load(id);
      sessionCache.set(id, messages);
    }
    return messages;
  };

  /** Summarize older turns of a chat session; returns null when there is nothing to compact. */
  const compactChat = async (sessionId: string, active: Active): Promise<SessionSummary | null> => {
    const messages = getSession(sessionId);
    const cut = findCut(messages);
    if (cut < 0) return null;
    const run = platform ? platform.createRun("chat", "压缩对话", sessionId) : null;
    let reply = "";
    for await (const ev of queryLoop({
      provider: active.provider, model: active.model, cwd, maxTokens: 4000, maxTurns: 1, tools: [],
      systemPrompt: "You compress coding-assistant conversations into structured notes.",
      messages: [{ role: "user", content: summaryPrompt(messages.slice(0, cut)) }],
    })) {
      if (ev.type === "text_delta") reply += ev.text;
      else if (ev.type === "message_complete" && ev.usage && run && platform) {
        platform.updateRun(run.id, { addInput: totalInputTokens(ev.usage), addOutput: ev.usage.outputTokens });
        publish(platform.appendEvent(run.id, "burt", "usage", "", usageData(active.model, ev.usage)));
      } else if (ev.type === "error") throw new Error(ev.error.message);
    }
    const summary = parseSummary(reply, cut);
    messages.splice(0, messages.length, ...applySummary(messages, cut, summary));
    store.save(sessionId, messages);
    if (platform) {
      platform.kvSet(`session_summary:${sessionId}`, JSON.stringify(summary));
      if (run) { publish(platform.appendEvent(run.id, "burt", "message", summary.goal)); platform.updateRun(run.id, { status: "done", endedAt: Date.now(), summary: summary.goal }); }
    }
    return summary;
  };
  const historyTokens = (messages: Message[]): number => Math.round(messages.reduce((s, m) => s + (typeof m.content === "string" ? m.content.length : JSON.stringify(m.content).length), 0) / 4);

  // User rules come first so they can override the built-in defaults (first match wins).
  // Rules are re-read on every request so edits in Settings apply immediately;
  // "allow for this session" overrides live as long as the session does.
  const getPermissionContext = (id: string): PermissionContext => {
    const burtAgent = platform?.getAgent("burt");
    const mode = config.permissionMode === "permissive" || burtAgent?.permission === "auto" ? "permissive" : config.permissionMode;
    const rules = platform ? rulesFor(platform, "burt", configRules) : [...configRules, ...DEFAULT_RULES];
    const prev = permissionContexts.get(id);
    // Keep the base session object stable when concurrent chat requests grant
    // a session permission. Each run snapshots it below before model execution.
    if (prev) { prev.mode = mode; prev.rules = rules; return prev; }
    const ctx = createPermissionContext(mode, rules);
    permissionContexts.set(id, ctx);
    return ctx;
  };

  const activeForMeta = (): Active | null => {
    try { return resolveActive(); } catch { return null; }
  };

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", `http://${host}:${port}`);
      const json = (status: number, body: unknown) => {
        res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(body));
      };
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Referrer-Policy", "no-referrer");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("X-Frame-Options", "DENY");
      res.setHeader("Content-Security-Policy", "frame-ancestors 'none'");
      // This exact endpoint carries no provider, workspace or identity metadata.
      if (["GET", "HEAD"].includes(req.method ?? "") && url.pathname === "/healthz" && !url.search) {
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
        res.end(req.method === "HEAD" ? undefined : "ok");
        return;
      }
      // GitHub cannot send the administrator's Basic credentials or browser
      // Origin. Only this exact signed endpoint uses its own narrow capability.
      if (await handleGitHubHook(req, res, url, integrations)) return;
      const denied = access.authorize(req);
      if (denied !== null) {
        res.setHeader("Connection", "close");
        if (denied === 401) res.setHeader("WWW-Authenticate", AUTH_CHALLENGE);
        res.writeHead(denied, { "Content-Type": "text/plain; charset=utf-8" });
        res.end(denied === 401 ? "Authentication required" : "Request origin rejected");
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/meta") {
        const active = activeForMeta();
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end(
          JSON.stringify({
            model: active?.model ?? null,
            provider: active?.providerId ?? null,
            providerName: active?.providerName ?? null,
            runtime: process.env.BURT_DESKTOP === "1" ? "desktop" : "web",
            workspace: workspaceLabel(cwd),
            version: VERSION,
          }),
        );
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/workspace/list") {
        const rel = decodeURIComponent(url.searchParams.get("path") ?? "").replace(
          /\\/g,
          "/",
        );
        try {
          const entries = await listDir(cwd, rel);
          res.writeHead(200, {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
          });
          res.end(JSON.stringify({ path: rel, entries }));
        } catch (e) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: e instanceof Error ? e.message : "list failed",
            }),
          );
        }
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/workspace/file") {
        const rel = decodeURIComponent(url.searchParams.get("path") ?? "").replace(
          /\\/g,
          "/",
        );
        if (!rel) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Missing path" }));
          return;
        }
        try {
          const { content, path } = await readWorkspaceFile(cwd, rel);
          res.writeHead(200, {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
          });
          res.end(JSON.stringify({ path, content }));
        } catch (e) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: e instanceof Error ? e.message : "read failed",
            }),
          );
        }
        return;
      }

      if (req.method === "PUT" && url.pathname === "/api/workspace/file") {
        let body: { path?: string; content?: string };
        try {
          body = (await readJsonBody(req)) as { path?: string; content?: string };
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Invalid JSON" }));
          return;
        }
        const rel =
          typeof body.path === "string"
            ? body.path.replace(/\\/g, "/")
            : "";
        const content = typeof body.content === "string" ? body.content : "";
        if (!rel) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Missing path" }));
          return;
        }
        try {
          await writeWorkspaceFile(cwd, rel, content);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
        } catch (e) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: e instanceof Error ? e.message : "write failed",
            }),
          );
        }
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/git/status") {
        try {
          const status = await getGitStatus(cwd);
          res.writeHead(200, {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
          });
          res.end(JSON.stringify(status));
        } catch (e) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: e instanceof Error ? e.message : "git status failed",
            }),
          );
        }
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/git/add") {
        let body: { paths?: string[] };
        try {
          body = (await readJsonBody(req)) as { paths?: string[] };
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Invalid JSON" }));
          return;
        }
        const paths = Array.isArray(body.paths) ? body.paths : [];
        if (!paths.length) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Missing paths" }));
          return;
        }
        try {
          await gitAdd(cwd, paths);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
        } catch (e) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({ error: e instanceof Error ? e.message : "add failed" }),
          );
        }
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/git/reset") {
        let body: { paths?: string[] };
        try {
          body = (await readJsonBody(req)) as { paths?: string[] };
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Invalid JSON" }));
          return;
        }
        const paths = Array.isArray(body.paths) ? body.paths : [];
        if (!paths.length) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Missing paths" }));
          return;
        }
        try {
          await gitReset(cwd, paths);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
        } catch (e) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({ error: e instanceof Error ? e.message : "reset failed" }),
          );
        }
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/git/push") {
        try {
          const output = await gitPush(cwd);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, output }));
        } catch (e) {
          const msg = e instanceof Error ? ((e as { stderr?: string }).stderr || e.message) : "push failed";
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: String(msg).trim().slice(-1000) }));
        }
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/git/commit") {
        let body: { message?: string };
        try {
          body = (await readJsonBody(req)) as { message?: string };
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Invalid JSON" }));
          return;
        }
        const message = typeof body.message === "string" ? body.message : "";
        if (!message.trim()) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Missing message" }));
          return;
        }
        try {
          await gitCommit(cwd, message);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
        } catch (e) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({ error: e instanceof Error ? e.message : "commit failed" }),
          );
        }
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/git/diff") {
        const path = decodeURIComponent(url.searchParams.get("path") ?? "");
        try {
          const diff = await gitDiff(cwd, path || undefined);
          res.writeHead(200, {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
          });
          res.end(JSON.stringify({ diff }));
        } catch (e) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({ error: e instanceof Error ? e.message : "diff failed" }),
          );
        }
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/git/log") {
        const limit = parseInt(url.searchParams.get("limit") ?? "10", 10);
        try {
          const log = await gitLog(cwd, limit);
          res.writeHead(200, {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
          });
          res.end(JSON.stringify({ log }));
        } catch (e) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({ error: e instanceof Error ? e.message : "log failed" }),
          );
        }
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/git/is-repo") {
        const repo = await isGitRepo(cwd);
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end(JSON.stringify({ isRepo: repo }));
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/git/file-versions") {
        try {
          const versions = await gitFileVersions(cwd, url.searchParams.get("path") ?? "");
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
          res.end(JSON.stringify(versions));
        } catch (e) {
          res.writeHead(400, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: (e as Error).message }));
        }
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/git/diff-workspace") {
        const path = decodeURIComponent(url.searchParams.get("path") ?? "");
        try {
          const diff = await gitDiff(cwd, path || undefined);
          res.writeHead(200, {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
          });
          res.end(JSON.stringify({ diff }));
        } catch (e) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({ error: e instanceof Error ? e.message : "diff failed" }),
          );
        }
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/git/branches") {
        try {
          const branches = await gitBranches(cwd);
          res.writeHead(200, {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
          });
          res.end(JSON.stringify({ branches }));
        } catch (e) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({ error: e instanceof Error ? e.message : "branches failed" }),
          );
        }
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/git/checkout") {
        let body: { branch?: string; new?: boolean };
        try {
          body = (await readJsonBody(req)) as { branch?: string; new?: boolean };
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Invalid JSON" }));
          return;
        }
        const branch = typeof body.branch === "string" ? body.branch : "";
        const createNew = !!body.new;
        if (!branch.trim()) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Missing branch" }));
          return;
        }
        try {
          if (createNew) {
            await gitCheckoutNew(cwd, branch);
          } else {
            await gitCheckout(cwd, branch);
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
        } catch (e) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({ error: e instanceof Error ? e.message : "checkout failed" }),
          );
        }
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/search") {
        const q = decodeURIComponent(url.searchParams.get("q") ?? "");
        if (!q.trim()) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Missing query" }));
          return;
        }
        try {
          const results = await workspaceSearch(cwd, q);
          res.writeHead(200, {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
          });
          res.end(JSON.stringify({ results }));
        } catch (e) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({ error: e instanceof Error ? e.message : "search failed" }),
          );
        }
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/context/compact") {
        let sid = "default";
        try { const b = (await readJsonBody(req)) as { sessionId?: unknown }; if (typeof b.sessionId === "string" && b.sessionId) sid = b.sessionId; } catch { /* default */ }
        if (!isValidSessionId(sid)) { res.writeHead(400, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: "Invalid sessionId" })); return; }
        if (activeChats.has(sid)) { res.writeHead(409, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: "This chat already has a reply in progress.", code: "CHAT_BUSY" })); return; }
        let active: Active | null = null;
        try { active = resolveActive(); } catch { active = null; }
        if (!active) { res.writeHead(409, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: "No model is configured yet.", setup: true })); return; }
        try {
          const summary = await compactChat(sid, active);
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ summary, compacted: !!summary }));
        } catch (e) {
          res.writeHead(502, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: e instanceof Error ? e.message : String(e) }));
        }
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/chat/sessions") {
        // Unsaved in-memory turns (cache) are newer than the store; the store is saved after each turn.
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ sessions: store.list(50).map(s => ({ ...s, busy: activeChats.has(s.id) })) }));
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/chat/cancel") {
        let body: { sessionId?: unknown; requestId?: unknown } | null;
        try { body = await readJsonBody(req) as typeof body; }
        catch { json(400, { error: "Invalid JSON body" }); return; }
        if (!body || typeof body.sessionId !== "string" || !isValidSessionId(body.sessionId) || typeof body.requestId !== "string" || !isValidSessionId(body.requestId)) {
          json(400, { error: "Invalid chat cancellation request" }); return;
        }
        const status = activeChats.cancel(body.sessionId, body.requestId);
        if (status === "mismatch") { json(409, { error: "The active chat request has changed", code: "CHAT_REQUEST_CHANGED" }); return; }
        if (status === "stopping") broker.cancelSession(body.sessionId);
        // The original SSE stays open for final tool results and the stopped event.
        // The conversation lock is released only in the request's finally block.
        json(status === "stopping" ? 202 : 200, { stopping: status === "stopping" }); return;
      }

      if (req.method === "GET" && url.pathname === "/api/chat/history") {
        const sessionId = url.searchParams.get("sessionId") ?? "default";
        if (!isValidSessionId(sessionId)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Invalid sessionId" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ messages: summarizeHistory(getSession(sessionId)) }));
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/setup") {
        const active = activeForMeta();
        json(200, {
          needsSetup: !active,
          providersAvailable: !!providers,
          providersError: providersError || null,
          platformError: platformError || null,
          workspace: workspaceLabel(cwd),
        });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/providers") {
        if (!providers) { json(503, { error: `Provider settings are unavailable: ${providersError}` }); return; }
        const active = activeForMeta();
        json(200, {
          providers: providers.list(),
          defaultProvider: providers.getSetting("default_provider"),
          active: active ? { providerId: active.providerId, providerName: active.providerName, model: active.model, source: active.source } : null,
        });
        return;
      }

      const providerMatch = PROVIDER_PATH_RE.exec(url.pathname);
      if (providerMatch) {
        if (!providers) { json(503, { error: `Provider settings are unavailable: ${providersError}` }); return; }
        const [, id, action] = providerMatch;
        try {
          if (req.method === "PUT" && !action) {
            const body = ((await readJsonBody(req)) ?? {}) as ProviderUpdate;
            json(200, { provider: providers.save(id, body) });
            return;
          }
          if (req.method === "DELETE" && !action) {
            providers.remove(id);
            res.writeHead(204).end();
            return;
          }
          if (req.method === "POST" && action === "/test") {
            const body = ((await readJsonBody(req)) ?? {}) as { apiKey?: string; baseUrl?: string };
            const view = providers.get(id);
            const preset = PRESETS.find((x) => x.id === id);
            const kind = view?.kind ?? preset?.kind ?? "openai";
            const baseUrl = body.baseUrl?.trim() || view?.baseUrl || preset?.baseUrl;
            if (!baseUrl) { json(400, { error: "Base URL is required" }); return; }
            let apiKey = body.apiKey?.trim() ?? "";
            if (!apiKey && view?.configured) apiKey = providers.resolveKey(id);
            if (!apiKey && (preset?.needsKey ?? true)) { json(400, { error: "Paste an API key first" }); return; }
            json(200, await probeModels(kind, baseUrl, apiKey));
            return;
          }
          if (req.method === "POST" && action === "/default") {
            const body = ((await readJsonBody(req)) ?? {}) as { model?: string };
            const view = providers.get(id);
            if (!view?.configured) { json(400, { error: "Configure this provider before making it the default" }); return; }
            const model = typeof body.model === "string" && body.model.trim() ? body.model.trim() : view.defaultModel;
            if (!model) { json(400, { error: "Pick a model" }); return; }
            providers.save(id, { defaultModel: model });
            providers.setSetting("default_provider", id);
            json(200, { ok: true, providerId: id, model });
            return;
          }
          res.writeHead(405).end();
        } catch (e) {
          if (e instanceof ProviderError) json(400, { error: e.message });
          else if (e instanceof SyntaxError) json(400, { error: "Invalid JSON body" });
          else throw e;
        }
        return;
      }

      if (platform && taskManager && runEnv && await handlePlatform(req, res, url, {
        store: platform, tasks: taskManager, env: runEnv, broker, providers, a2aCredentials, integrations, cwd, dataDir, catalogFile: resolve(staticRoot, "../../docs/plugins/catalog.json"), readJsonBody, lastContext: sid => sid ? sessionContexts.get(sid) ?? null : lastContext,
      })) return;

      const permissionMatch = PERMISSION_PATH_RE.exec(url.pathname);
      if (req.method === "POST" && permissionMatch) {
        let reply: ReturnType<typeof parsePermissionReply>;
        try {
          reply = parsePermissionReply(await readJsonBody(req, 40_000));
        } catch {
          reply = null;
        }
        if (!reply) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Expected {decision: allow|deny, scope?: once|run|session}" }));
          return;
        }
        const pending = broker.get(permissionMatch[1]);
        if (pending && !validPermissionReply(pending, reply)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Reply does not match this request; remote input needs one-time text" }));
          return;
        }
        if (pending && reply.scope === "run" && (!pending.runId || !pending.agentId)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Run permission scope requires a run and agent" }));
          return;
        }
        if (!broker.resolve(permissionMatch[1], reply)) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "No pending permission request with that id" }));
          return;
        }
        res.writeHead(204).end();
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/chat") {
        let body: { sessionId?: string; text?: string; requestId?: string };
        try {
          body = (await readJsonBody(req)) as { sessionId?: string; text?: string; requestId?: string };
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Invalid JSON body" }));
          return;
        }

        const sessionId =
          typeof body.sessionId === "string" && body.sessionId.length > 0
            ? body.sessionId
            : "default";
        if (!isValidSessionId(sessionId)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Invalid sessionId" }));
          return;
        }
        const text = typeof body.text === "string" ? body.text : "";
        if (!text.trim()) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Missing text" }));
          return;
        }

        const requestId = typeof body.requestId === "string" ? body.requestId : randomUUID();
        if (!isValidSessionId(requestId)) { json(400, { error: "Invalid requestId" }); return; }
        const chatRequest = activeChats.start(sessionId, requestId);
        if (!chatRequest) {
          json(409, { error: "This chat already has a reply in progress.", code: "CHAT_BUSY" }); return;
        }
        const chatAbort = chatRequest.controller;
        res.on("close", () => { if (!res.writableFinished) { broker.cancelSession(sessionId); chatAbort.abort(); } });
        try {
          if (chatAbort.signal.aborted) {
            res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
            writeSse(res, { type: "stopped" }); res.end(); return;
          }
          let active: Active | null;
          try {
            active = resolveActive();
          } catch (e) {
            res.writeHead(409, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: e instanceof Error ? e.message : "Model provider is not usable", setup: true }));
            return;
          }
          if (!active) {
            res.writeHead(409, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "No model is configured yet. Open Settings → Models & keys.", setup: true }));
            return;
          }
          const overBudget = platform?.overBudget();
          if (overBudget) {
            res.writeHead(402, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: overBudget, budget: true }));
            return;
          }

          const messages = getSession(sessionId);
          // Past 80% of the window: summarize older turns first (decisions, to-dos and file references survive).
          if (historyTokens(messages) > 200_000 * AUTO_COMPACT_RATIO) {
            try { await compactChat(sessionId, active); } catch (e) { console.error("Auto-compaction failed:", e instanceof Error ? e.message : e); }
          }
          messages.push({ role: "user", content: text });
          // Make a newly started chat discoverable even while its first reply is streaming.
          store.save(sessionId, messages);

          // The workspace chat is the "Burt" agent: its prompt, tools and permission level apply.
          const burtAgent = platform?.getAgent("burt") ?? null;
          const skillList = platform ? discoverSkills(cwd, dataDir, platform) : [];
          const mem = platform ? memoryPrompt(platform, { agentId: "burt" }) : { text: "", count: 0 };
          const basePrompt = baseSystemPrompt(cwd) + (burtAgent?.prompt ? `\n\n## Your role\n${burtAgent.prompt}` : "");
          const skillsText = skillsIndexPrompt(skillList);
          const systemPrompt = basePrompt + mem.text + skillsText;
          const allowedTools = new Set(burtAgent?.tools ?? tools.map((t) => t.name));
          const chatTools = tools.filter((t) => allowedTools.has(t.name));
          if (platform && allowedTools.has("remember")) chatTools.push(rememberTool(platform, cwd, "Burt", { agentId: "burt" }));
          if (allowedTools.has("use_skill") && skillList.some((s) => s.enabled)) chatTools.push(useSkillTool(skillList));
          if (platform) chatTools.splice(0, chatTools.length, ...guardTools(chatTools, platform.sandbox()));
          if (platform && allowedTools.has("plugins")) {
            try { chatTools.push(...await pluginTools(dataDir, platform, cwd)); } catch (e) { console.error("Plugin tools unavailable:", e instanceof Error ? e.message : e); }
          }
          if (platform) chatTools.splice(0, chatTools.length, ...withHooks(chatTools, pluginHooks(dataDir, platform), cwd));

          const est = (chars: number) => Math.round(chars / 4);
          let resultChars = 0;
          let historyChars = 0;
          for (const m of messages) {
            if (typeof m.content === "string") { historyChars += m.content.length; continue; }
            for (const b of m.content) {
              const n = JSON.stringify(b).length;
              if (b.type === "tool_result") resultChars += n; else historyChars += n;
            }
          }
          lastContext = {
            at: Date.now(), model: active.model, provider: active.providerName, sessionId, memoryCount: mem.count,
            skills: skillList.filter((s) => s.enabled).length, contextWindow: 200_000,
            parts: { system: est(basePrompt.length), tools: est(JSON.stringify(chatTools.map((t) => t.toAPISchema())).length), memory: est(mem.text.length), skills: est(skillsText.length), history: est(historyChars), toolResults: est(resultChars) },
          };
          sessionContexts.set(sessionId, lastContext);
          const chatRun = platform ? platform.createRun("chat", text.slice(0, 120), sessionId) : null;
          const rec = (type: string, recText: string, data: Record<string, unknown> = {}) => {
            if (chatRun && platform) publish(platform.appendEvent(chatRun.id, "burt", type, recText, data));
          };
          rec("model", `${active.model} · ${active.providerName}`, { model: active.model });
          let segment = "";
          const flush = () => { if (segment.trim()) rec("message", segment.trim()); segment = ""; };

          res.writeHead(200, {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache, no-transform",
            Connection: "keep-alive",
            "X-Accel-Buffering": "no",
          });

          // A closed tab can no longer answer: deny whatever it was asked.
          // Closing the stream (tab closed or the Stop button) also stops the model loop.
          const basePermissionContext = getPermissionContext(sessionId);
          const runOverrides = new Map<string, "allow">();
          const permissionContext: PermissionContext = {
            ...basePermissionContext, rules: [...basePermissionContext.rules], allowedDirs: [...basePermissionContext.allowedDirs],
            sessionOverrides: new Map(basePermissionContext.sessionOverrides), runOverrides,
          };

          let failed = false;
          try {
            writeSse(res, { type: "model", model: active.model, provider: active.providerId, providerName: active.providerName });
            const stream = queryLoop({
              provider: active.provider,
              model: active.model,
              messages,
              systemPrompt,
              tools: chatTools,
              cwd,
              abortSignal: chatAbort.signal,
              maxTokens: config.maxTokens,
              temperature: config.temperature,
              thinking: config.enableThinking
                ? { enabled: true, budgetTokens: config.thinkingBudget }
                : undefined,
              executorOptions: {
                permissionContext,
                // Ask the browser; the tool waits until the user answers or the request expires.
                onPermissionAsk: async (toolName, input, decision) => {
                  if (res.writableEnded || res.destroyed) return false;
                  const { info, reply } = broker.request(
                    sessionId,
                    toolName,
                    summarizeToolInput(toolName, decision.updatedInput ?? input),
                    { runId: chatRun?.id, agentId: "burt", agentName: burtAgent?.name ?? "Burt",
                      title: chatRun?.title ?? text.slice(0, 120), reason: decision.message,
                      ...permissionMetadata(toolName, input, decision, permissionContext) },
                  );
                  rec("permission_request", info.summary, { requestId: info.id, toolName, rule: info.rule, impact: info.impact, scopes: info.scopes });
                  writeSse(res, {
                    type: "permission_request",
                    requestId: info.id,
                    toolName,
                    summary: info.summary,
                    reason: decision.message ?? null,
                    rule: info.rule, impact: info.impact, scopes: info.scopes,
                  });
                  const answer = await reply;
                  const allowed = answer.decision === "allow" && !chatAbort.signal.aborted;
                  if (allowed && answer.scope === "session") {
                    basePermissionContext.sessionOverrides.set(toolName, "allow");
                    permissionContext.sessionOverrides.set(toolName, "allow");
                  } else if (allowed && answer.scope === "run" && chatRun) {
                    runOverrides.set(toolName, "allow");
                  }
                  rec("permission_resolved", `${toolName}: ${answer.decision}`, { requestId: info.id, decision: answer.decision, scope: answer.scope });
                  if (!res.writableEnded && !res.destroyed) {
                    writeSse(res, {
                      type: "permission_resolved",
                      requestId: info.id,
                      decision: answer.decision,
                      scope: answer.scope,
                    });
                  }
                  return allowed;
                },
              },
            });

            for await (const ev of stream) {
              if (ev.type === "text_delta") segment += ev.text;
              else if (ev.type === "tool_use_start") flush();
              else if (ev.type === "tool_result") {
                const call = [...messages].reverse().flatMap((m) => (typeof m.content === "string" ? [] : m.content))
                  .find((b) => b.type === "tool_use" && b.id === ev.toolUseId) as { input?: Record<string, unknown> } | undefined;
                rec("tool", `${ev.toolName}: ${summarizeToolInput(ev.toolName, call?.input ?? {})}`, { toolName: ev.toolName, ok: !ev.isError });
              } else if (ev.type === "message_complete") {
                flush();
                if (ev.usage && chatRun && platform) {
                  platform.updateRun(chatRun.id, { addInput: totalInputTokens(ev.usage), addOutput: ev.usage.outputTokens });
                  rec("usage", "", usageData(active.model, ev.usage));
                }
              } else if (ev.type === "error") { failed = !ev.recoverable; rec("error", ev.error.message); }
              if (!res.writableEnded && !res.destroyed) writeSse(res, serializeEvent(ev));
            }
            flush();
            if (chatRun && platform) platform.updateRun(chatRun.id, { status: chatAbort.signal.aborted ? "stopped" : failed ? "failed" : "done", endedAt: Date.now() });
          } catch (e) {
            if (chatRun && platform) platform.updateRun(chatRun.id, { status: "failed", endedAt: Date.now(), summary: e instanceof Error ? e.message : String(e) });
            writeSse(res, {
              type: "error",
              error: {
                message: e instanceof Error ? e.message : String(e),
                name: e instanceof Error ? e.name : "Error",
              },
              recoverable: false,
            });
          } finally { runOverrides.clear(); }

          try {
            store.save(sessionId, messages);
          } catch (e) {
            console.error(`Could not save session ${sessionId}:`, e instanceof Error ? e.message : e);
          }

          if (chatAbort.signal.aborted && !res.destroyed) writeSse(res, { type: "stopped" });
          res.end();
          return;
        } finally {
          activeChats.finish(sessionId, chatRequest);
        }
      }

      if (req.method === "GET" || req.method === "HEAD") {
        const root = staticRoot;
        const decoded = decodeURIComponent(url.pathname);
        const relative =
          decoded === "/" || decoded === "" ? "index.html" : decoded.replace(/^\/+/, "");
        if (relative.includes("..")) {
          res.writeHead(403).end();
          return;
        }
        const filePath = resolve(join(root, relative));
        if (!filePath.startsWith(root)) {
          res.writeHead(403).end();
          return;
        }

        try {
          const st = await stat(filePath);
          if (!st.isFile()) {
            res.writeHead(404).end();
            return;
          }
        } catch {
          res.writeHead(404).end();
          return;
        }

        const ext = extname(filePath);
        const type = MIME[ext] ?? "application/octet-stream";
        res.writeHead(200, { "Content-Type": type });
        if (req.method === "HEAD") {
          res.end();
          return;
        }
        createReadStream(filePath).pipe(res);
        return;
      }

      res.writeHead(405).end();
    } catch (e) {
      console.error(e);
      if (!res.headersSent) {
        res.writeHead(500).end("Internal error");
      }
    }
  });

  server.once("close", stopPermissionUpdates);
  server.once("close", () => a2aCredentials?.close());
  server.once("close", () => { void integrations?.close().catch(() => {}); });

  await new Promise<void>((resolve, reject) => {
    server.listen(port, host, () => {
      console.log(
        `\n  Burt web UI → http://${host}:${port}\n` +
          (() => {
            const a = activeForMeta();
            return a ? `  Model: ${a.model} (${a.providerName}, ${a.source === "ui" ? "set in the UI" : "from environment"})\n` : `  No model configured yet — open the UI to connect one.\n`;
          })() +
          (config.permissionMode === "permissive"
            ? `  Permissive mode: tools run without confirmation.\n`
            : `  Write and shell tools ask for confirmation in the browser.\n`) +
          `  Sessions: ${store.location}\n` +
          `  Press Ctrl+C to stop.\n`,
      );
      resolve();
    });
    server.on("error", reject);
  });

  attachTerminalServer(server, cwd, access);
}
