import { totalInputTokens, usageData } from "../../core/usage.js";
/**
 * Run one agent on one prompt and record everything in the run log.
 *
 * builtin — Burt's own loop with this agent's tools, permission level, prompt,
 *           memory and skills.
 * http    — an OpenAI-compatible endpoint (e.g. an external agent's API);
 *           runs without Burt's tools.
 * cli     — a local command; the prompt goes to stdin, stdout streams back.
 */

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { MaximumTurnsError, queryLoop } from "../../core/query.js";
import { runToolUse, type ExecutorOptions } from "../../core/tool-executor.js";
import type { Message } from "../../core/types.js";
import type { Tool } from "../../core/tool.js";
import { getAllTools } from "../../core/tool-registry.js";
import { guardTools } from "./sandbox.js";
import { createPermissionContext } from "../../permissions/permission.js";
import type { PermissionRule } from "../../permissions/permission.js";
import type { Provider } from "../../providers/index.js";
import { summarizeToolInput } from "../permission-broker.js";
import { permissionMetadata } from "../permission-metadata.js";
import type { PermissionBroker } from "../permission-broker.js";
import type { Agent, PlatformStore, RunEvent } from "./store.js";
import { READ_TOOLS } from "./store.js";
import { memoryPrompt, rememberTool, skillsIndexPrompt, useSkillTool } from "./knowledge.js";
import type { Skill } from "./knowledge.js";
import { reviewCommentTool } from "./reviews.js";
import { previewCheckTool } from "./preview-check.js";
import { createAutoPreviewController, type AutoPreviewController } from "./auto-preview.js";
import type { PreviewCheckSummary } from "./preview-check-types.js";
import { runRemoteAgent } from "./a2a-runner.js";
import { askLocalAgent, isLocalAgent, loadLocalConnections } from "../local-agent-connections.js";

export interface ResolvedModel { provider: Provider; model: string; label: string }

export interface RunEnv {
  store: PlatformStore;
  broker: PermissionBroker;
  resolveModel: (agent: Agent) => ResolvedModel;
  skills: () => Skill[];
  baseSystemPrompt: (cwd: string) => string;
  maxTokens: number;
  temperature?: number;
  /** Rules from the config file; checked before the UI rules. */
  configRules: PermissionRule[];
  emit: (ev: RunEvent) => void;
  /** Tools from enabled plugins (command tools and MCP servers). */
  pluginTools?: (cwd: string) => Promise<Tool[]>;
  /** Wraps tools with the pre/post hooks of enabled plugins. */
  hookTools?: (tools: Tool[], cwd: string) => Tool[];
  /** Resolve only this agent's origin-bound credentials; never expose them in Agent JSON. */
  a2aHeaders?: (agent: Agent) => Record<string, string>;
  /** Desktop profile containing the explicitly selected local connections. */
  localAgentDataDir?: string;
}

export interface AgentRunOptions {
  runId: string;
  cwd: string;
  signal: AbortSignal;
  title: string;
  history?: Message[];
  groupId?: string;
  /** Force read-only tools (e.g. debate proposals). */
  readOnly?: boolean;
  /** Extra text appended to the system prompt (group context, role in group). */
  extraSystem?: string;
  /** Commit the working copy as a checkpoint (task runs only). */
  checkpoint?: (label: string) => Promise<void>;
}

export interface AgentRunResult { ok: boolean; text: string; inputTokens: number; outputTokens: number; stopped: boolean; error?: string }

/** UI rules for this agent, in order, as executor permission rules. */
export function rulesFor(store: PlatformStore, agentId: string, configRules: PermissionRule[]): PermissionRule[] {
  const ui = store.listRules()
    .filter((r) => r.scope === "*" || r.scope === agentId)
    .map((r) => ({ tool: r.tool, behavior: r.action, inputPattern: r.pattern || undefined, reason: r.reason }));
  return [...configRules, ...ui];
}

function record(env: RunEnv, runId: string, agentId: string, type: string, text: string, data: Record<string, unknown> = {}): void {
  env.emit(env.store.appendEvent(runId, agentId, type, text, data));
}

export async function runAgent(agent: Agent, prompt: string, env: RunEnv, opts: AgentRunOptions): Promise<AgentRunResult> {
  record(env, opts.runId, agent.id, "agent_start", agent.name, { adapter: agent.adapter });
  const over = env.store.overBudget();
  if (over) { record(env, opts.runId, agent.id, "error", over); return { ok: false, text: "", inputTokens: 0, outputTokens: 0, stopped: false, error: over }; }
  try {
    if (agent.adapter === "cli") return await runCli(agent, prompt, env, opts);
    if (agent.adapter === "a2a") return await runRemoteAgent(agent, prompt, env, opts);
    if (agent.adapter === "local") return await runLocalAgent(agent, prompt, env, opts);
    return await runLoop(agent, prompt, env, opts);
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    record(env, opts.runId, agent.id, "error", error);
    return { ok: false, text: "", inputTokens: 0, outputTokens: 0, stopped: opts.signal.aborted, error };
  }
}

async function runLocalAgent(agent: Agent, prompt: string, env: RunEnv, opts: AgentRunOptions): Promise<AgentRunResult> {
  const dir = env.localAgentDataDir;
  const source = agent.endpoint;
  if (!dir || !isLocalAgent(source)) throw new Error("Check this agent in Local setup");
  const config = await loadLocalConnections(dir);
  const label = source === "openclaw" ? "OpenClaw" : "Hermes";
  const task = [agent.role, agent.prompt, opts.extraSystem, prompt].filter(Boolean).join("\n\n");
  record(env, opts.runId, agent.id, "model", label);
  const text = await askLocalAgent(source, config, dir, opts.cwd, `${opts.runId}-${agent.id}`, task, opts.signal, () => {});
  record(env, opts.runId, agent.id, "message", text);
  record(env, opts.runId, agent.id, "usage_unavailable", "", { model: label, usageUnknown: true });
  record(env, opts.runId, agent.id, "agent_end", "done");
  return { ok: true, text, inputTokens: 0, outputTokens: 0, stopped: false };
}

async function runLoop(agent: Agent, prompt: string, env: RunEnv, opts: AgentRunOptions): Promise<AgentRunResult> {
  const { provider, model, label } = env.resolveModel(agent);
  record(env, opts.runId, agent.id, "model", label, { model });
  const builtin = agent.adapter === "builtin";
  const autoPreview = builtin && !!opts.checkpoint && !opts.readOnly && agent.permission !== "readonly" && agent.previewCheck === true;
  let previewController: AutoPreviewController | undefined;
  let latestPreview: PreviewCheckSummary | null = null;
  const skills = builtin ? env.skills() : [];
  const allowed = new Set(opts.readOnly || agent.permission === "readonly" ? agent.tools.filter((t) => READ_TOOLS.includes(t) || t === "remember") : agent.tools);
  const tools: Tool[] = builtin ? getAllTools().filter((t) => allowed.has(t.name)) : [];
  if (builtin && (allowed.has("preview_check") || autoPreview)) tools.push(previewCheckTool({
    store: env.store, runId: opts.runId, agentId: agent.id, emit: env.emit, workspace: opts.cwd,
    onResult: async summary => { latestPreview = summary; await previewController?.onResult(summary); },
  }));
  if (builtin && allowed.has("review_comment")) tools.push(reviewCommentTool(env.store, opts.runId, agent.id, env.emit));
  if (builtin && allowed.has("remember")) tools.push(rememberTool(env.store, opts.cwd, agent.name, { agentId: agent.id, groupId: opts.groupId }));
  if (builtin && allowed.has("use_skill") && skills.some((s) => s.enabled)) tools.push(useSkillTool(skills));
  if (builtin && allowed.has("plugins") && env.pluginTools) tools.push(...await env.pluginTools(opts.cwd));

  const mem = builtin ? memoryPrompt(env.store, { agentId: agent.id, groupId: opts.groupId }) : { text: "", count: 0 };
  const system = (builtin ? env.baseSystemPrompt(opts.cwd) : "") + `\n\n## Your role\nYou are "${agent.name}" (${agent.role}).\n${agent.prompt}` +
    mem.text + (builtin ? skillsIndexPrompt(skills) : "") + (opts.extraSystem ?? "") + (autoPreview ?
      `\n\n## Mandatory frontend verification\nWhen you modify frontend files, use preview_check on this task worktree's HTML entry after your final edit. ` +
      `Check all three default sizes, with ${agent.previewDesign ? `design ${JSON.stringify(agent.previewDesign)}` : "no design comparison"}. ` +
      `${agent.previewEntry ? `Use path ${JSON.stringify(agent.previewEntry)}. ` : "Choose index.html, public/index.html or web/public/index.html when available. "}` +
      `URL checks cannot verify task worktree changes. Serious issues allow at most ${agent.previewFixRounds ?? 2} repair round(s), within the existing total turn/token/cost limits. ` +
      `If no static HTML entry is available or inspection is blocked, report that limitation; do not claim that frontend verification passed.` : "");

  const rules = rulesFor(env.store, agent.id, env.configRules);
  const mode = agent.permission === "auto" ? "permissive" : "normal";
  // Read-only agents never receive write tools (see `allowed`), so the ordinary rules apply.
  const permissionContext = createPermissionContext(mode, rules);
  permissionContext.runOverrides = env.store.runPermissionOverrides(opts.runId, agent.id);

  const messages: Message[] = [...(opts.history ?? []), { role: "user", content: prompt }];
  let text = "";
  let segment = "";
  let inputTokens = 0;
  let outputTokens = 0;
  const flush = () => { if (segment.trim()) record(env, opts.runId, agent.id, "message", segment.trim()); segment = ""; };
  // Budget stops end this agent's loop without aborting the whole run's signal.
  const local = new AbortController();
  let budgetStop: string | null = null;
  let queryFailure: string | null = null;
  const abortLocal = () => local.abort();
  if (opts.signal.aborted) local.abort(); else opts.signal.addEventListener("abort", abortLocal, { once: true });

  const guarded = guardTools(tools, env.store.sandbox(), { checkpoint: opts.checkpoint });
  const sandboxed = builtin && env.hookTools ? env.hookTools(guarded, opts.cwd) : guarded;
  const executorOptions: ExecutorOptions = {
      permissionContext,
      onPermissionAsk: async (toolName, input, decision) => {
        if (local.signal.aborted) return false;
        const summary = summarizeToolInput(toolName, decision.updatedInput ?? input);
        const { info, reply } = env.broker.request(opts.runId, toolName, summary, {
          runId: opts.runId, agentId: agent.id, agentName: agent.name, title: opts.title, reason: decision.message,
          ...permissionMetadata(toolName, input, decision, permissionContext),
        });
        env.store.updateRun(opts.runId, { status: "awaiting" });
        record(env, opts.runId, agent.id, "permission_request", summary, { requestId: info.id, toolName, reason: decision.message ?? null, rule: info.rule, impact: info.impact, scopes: info.scopes });
        const onAbort = () => env.broker.resolve(info.id, { decision: "deny", scope: "once" });
        local.signal.addEventListener("abort", onAbort, { once: true });
        const answer = await reply;
        local.signal.removeEventListener("abort", onAbort);
        if (env.store.isRunLive(opts.runId)) env.store.updateRun(opts.runId, { status: env.broker.list().some(request => request.runId === opts.runId) ? "awaiting" : "running" });
        let allowed = answer.decision === "allow" && !local.signal.aborted;
        if (allowed && answer.scope === "session") permissionContext.sessionOverrides.set(toolName, "allow");
        if (allowed && answer.scope === "run") allowed = env.store.allowRunTool(opts.runId, agent.id, toolName);
        record(env, opts.runId, agent.id, "permission_resolved", `${toolName}: ${answer.decision}`, { requestId: info.id, decision: answer.decision, scope: answer.scope });
        return allowed;
      },
    };
  if (autoPreview) previewController = await createAutoPreviewController({
    workspace: opts.cwd, maxFixRounds: agent.previewFixRounds, entry: agent.previewEntry, design: agent.previewDesign,
    check: async (context, input) => {
      latestPreview = null;
      const result = await runToolUse({ type: "tool_use", id: randomUUID(), name: "preview_check", input }, sandboxed, context, executorOptions);
      record(env, opts.runId, agent.id, "tool", `preview_check: ${summarizeToolInput("preview_check", input)}`, { toolName: "preview_check", ok: !result.isError, automatic: true });
      if (result.isError) throw new Error(typeof result.content === "string" ? result.content : "Automatic preview_check execution failed");
      return latestPreview;
    },
    onBlocked: (reason, path) => {
      const result: PreviewCheckSummary = { id: randomUUID(), source: "path", target: path ?? agent.previewEntry ?? "", ...(path ? { path } : {}), design: agent.previewDesign ?? "", sizes: [], blocked: true, serious: true, summary: reason };
      record(env, opts.runId, agent.id, "preview_check", reason, result as unknown as Record<string, unknown>);
    },
    onFailure: reason => { queryFailure = reason; record(env, opts.runId, agent.id, "error", reason); local.abort(); },
  });
  try {
  for await (const ev of queryLoop({
    provider, model, messages, systemPrompt: system, tools: sandboxed, cwd: opts.cwd,
    maxTokens: env.maxTokens, temperature: env.temperature, maxTurns: agent.maxTurns, abortSignal: local.signal,
    executorOptions,
    beforeComplete: previewController?.beforeComplete,
  })) {
    switch (ev.type) {
      case "text_delta": text += ev.text; segment += ev.text; break;
      case "tool_use_start": flush(); break;
      case "tool_result": {
        const call = [...messages].reverse().flatMap((m) => (typeof m.content === "string" ? [] : m.content))
          .find((b) => b.type === "tool_use" && b.id === ev.toolUseId) as { input?: Record<string, unknown> } | undefined;
        record(env, opts.runId, agent.id, "tool", `${ev.toolName}: ${summarizeToolInput(ev.toolName, call?.input ?? {})}`, { toolName: ev.toolName, ok: !ev.isError });
        break;
      }
      case "message_complete": flush(); break;
      case "usage_report":
        if (ev.usage) {
          inputTokens += totalInputTokens(ev.usage); outputTokens += ev.usage.outputTokens;
          env.store.updateRun(opts.runId, { addInput: totalInputTokens(ev.usage), addOutput: ev.usage.outputTokens });
          record(env, opts.runId, agent.id, "usage", "", usageData(model, ev.usage));
          const cap = env.store.budget().perTaskUsd;
          const run = env.store.getRun(opts.runId);
          const over = env.store.overBudget() ?? (cap && run && run.costUsd >= cap ? `Per-run cost limit reached ($${run.costUsd.toFixed(2)} of $${cap.toFixed(2)})` : null);
          if (over && !local.signal.aborted) { record(env, opts.runId, agent.id, "error", over); budgetStop = over; local.abort(); }
        } else record(env, opts.runId, agent.id, "usage_unavailable", "", { model, usageUnknown: true });
        break;
      case "error":
        record(env, opts.runId, agent.id, "error", ev.error.message);
        if (!ev.recoverable || ev.error instanceof MaximumTurnsError) queryFailure = ev.error.message;
        break;
      default: break;
    }
  }
  } finally { opts.signal.removeEventListener("abort", abortLocal); }
  flush();
  const stopped = opts.signal.aborted;
  record(env, opts.runId, agent.id, "agent_end", stopped ? "stopped" : budgetStop ? "budget" : queryFailure ? "failed" : "done", { inputTokens, outputTokens });
  if (budgetStop) return { ok: false, text: text.trim(), inputTokens, outputTokens, stopped: false, error: budgetStop };
  if (queryFailure) return { ok: false, text: text.trim(), inputTokens, outputTokens, stopped, error: queryFailure };
  return { ok: !stopped, text: text.trim(), inputTokens, outputTokens, stopped };
}

/** Split a configured command line into argv (quotes supported, no shell). */
export function splitCommand(line: string): string[] {
  const out: string[] = [];
  let cur = ""; let quote: string | null = null; let had = false;
  for (const ch of line.trim()) {
    if (quote) { if (ch === quote) quote = null; else cur += ch; continue; }
    if (ch === '"' || ch === "'") { quote = ch; had = true; continue; }
    if (/\s/.test(ch)) { if (cur || had) out.push(cur); cur = ""; had = false; continue; }
    cur += ch;
  }
  if (quote) throw new Error("Unterminated quote in command");
  if (cur || had) out.push(cur);
  return out;
}

async function runCli(agent: Agent, prompt: string, env: RunEnv, opts: AgentRunOptions): Promise<AgentRunResult> {
  const argv = splitCommand(agent.endpoint);
  if (!argv.length) throw new Error("This CLI agent has no command configured");
  record(env, opts.runId, agent.id, "model", argv[0], {});
  return await new Promise<AgentRunResult>((resolveRun) => {
    const child = spawn(argv[0], argv.slice(1), { cwd: opts.cwd, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, BURT_TASK_TITLE: opts.title } });
    let out = ""; let buf = ""; let err = "";
    const timer = setTimeout(() => child.kill("SIGTERM"), 15 * 60 * 1000);
    const onAbort = () => child.kill("SIGTERM");
    opts.signal.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", (d: Buffer) => {
      const s = d.toString("utf8"); out += s; buf += s;
      const lines = buf.split("\n"); buf = lines.pop() ?? "";
      if (lines.join("").trim()) record(env, opts.runId, agent.id, "message", lines.join("\n").slice(0, 4000));
    });
    child.stderr.on("data", (d: Buffer) => { err += d.toString("utf8"); if (err.length > 8000) err = err.slice(-8000); });
    child.on("error", (e) => { clearTimeout(timer); record(env, opts.runId, agent.id, "error", e.message); resolveRun({ ok: false, text: out, inputTokens: 0, outputTokens: 0, stopped: false, error: e.message }); });
    child.on("close", (code) => {
      clearTimeout(timer); opts.signal.removeEventListener("abort", onAbort);
      if (buf.trim()) record(env, opts.runId, agent.id, "message", buf.slice(0, 4000));
      const ok = code === 0 && !opts.signal.aborted;
      if (!ok && err.trim()) record(env, opts.runId, agent.id, "error", err.trim().slice(-2000));
      record(env, opts.runId, agent.id, "agent_end", ok ? "done" : `exit ${code}`, {});
      resolveRun({ ok, text: out.trim(), inputTokens: 0, outputTokens: 0, stopped: opts.signal.aborted, error: ok ? undefined : `exit ${code}` });
    });
    child.stdin.end(prompt);
  });
}
