import { VERSION } from "../../version.js";
/**
 * Plugin runtime: tools contributed by enabled plugins.
 *
 * A plugin is a folder in <data>/plugins with a burt-plugin.json manifest:
 *   {
 *     "name": "…", "version": "…",
 *     "tools": [{ "name": "word_count", "description": "…", "command": ["node", "count.js"],
 *                 "input_schema": { "type": "object", "properties": { … } } }],
 *     "mcpServers": [{ "name": "time", "command": ["node", "server.js"] }],
 *     "hooks": [{ "event": "preToolUse", "tools": ["bash", "file_*"], "command": ["node", "guard.js"] }]
 *   }
 *
 * Hooks run around tool calls that the permission rules already allowed. A preToolUse hook
 * gets {event, tool, input} on stdin and blocks the call by printing {"decision":"deny","reason":"…"}
 * or by failing (non-zero exit, timeout); a postToolUse hook also gets the result and may print
 * {"message":"…"}, which is appended to what the agent sees.
 *
 * Command tools get the input as JSON on stdin and answer on stdout. MCP servers speak
 * JSON-RPC over stdio (initialize → tools/list → tools/call). Both run with the plugin
 * folder as cwd, a minimal environment, a time limit and an output cap. Every plugin
 * tool goes through Burt's permission rules like any other tool (no rule → ask).
 */
import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { z } from "zod";
import { buildTool } from "../../core/tool.js";
import type { Tool, ToolUseContext } from "../../core/tool.js";
import type { PlatformStore } from "./store.js";
import { discoverPlugins } from "./knowledge.js";

const NAME_RE = /^[A-Za-z0-9_-]{1,48}$/;
const TIMEOUT_MS = 60_000;
const MAX_OUT = 100_000;

interface CommandToolDef { name: string; description: string; command: string[]; input_schema?: Record<string, unknown> }
interface McpServerDef { name: string; command: string[] }
interface HookDef { event: "preToolUse" | "postToolUse"; command: string[]; tools?: string[] }
export interface PluginManifest { name: string; version?: string; tools?: CommandToolDef[]; mcpServers?: McpServerDef[]; hooks?: HookDef[]; panels?: import("./panels.js").Panel[] }
const HOOK_TIMEOUT_MS = 10_000;

function readManifest(file: string): PluginManifest | null {
  try {
    const m = JSON.parse(readFileSync(file, "utf8")) as PluginManifest;
    return typeof m.name === "string" ? m : null;
  } catch { return null; }
}

const isCmd = (c: unknown): c is string[] => Array.isArray(c) && c.length > 0 && c.length <= 32 && c.every((x) => typeof x === "string" && x.length <= 500);

/** Environment for plugin processes: no inherited secrets, just what a program needs to start. */
function pluginEnv(workspace: string): NodeJS.ProcessEnv {
  const keep = ["PATH", "HOME", "LANG", "TMPDIR", "SystemRoot", "PATHEXT"];
  const env: NodeJS.ProcessEnv = {};
  for (const k of keep) if (process.env[k]) env[k] = process.env[k];
  env.BURT_WORKSPACE = workspace;
  return env;
}

const schemaOf = (s: unknown): Record<string, unknown> =>
  s && typeof s === "object" && (s as { type?: unknown }).type === "object" ? (s as Record<string, unknown>) : { type: "object", properties: {} };

function makeTool(name: string, description: string, inputSchema: Record<string, unknown>, run: (input: Record<string, unknown>, cwd: string, signal: AbortSignal) => Promise<string>): Tool {
  const tool = buildTool({
    name, description,
    inputSchema: z.record(z.string(), z.unknown()),
    prompt: () => description,
    async call(input, ctx) { return { data: await run(input, ctx.cwd, ctx.abortSignal) }; },
    formatResult: (out) => String(out),
  }) as unknown as Tool;
  tool.toAPISchema = () => ({ name, description, input_schema: inputSchema as never });
  return tool;
}

export function runCommandTool(command: string[], cwd: string, input: Record<string, unknown>, workspace: string, signal?: AbortSignal, timeoutMs = TIMEOUT_MS): Promise<string> {
  return new Promise((resolveRun, reject) => {
    const child = spawn(command[0], command.slice(1), { cwd, env: pluginEnv(workspace), stdio: ["pipe", "pipe", "pipe"] });
    let out = ""; let err = ""; let timedOut = false;
    const kill = () => child.kill("SIGTERM");
    const timer = setTimeout(() => { timedOut = true; kill(); }, timeoutMs);
    signal?.addEventListener("abort", kill, { once: true });
    child.stdout.on("data", (d: Buffer) => { if (out.length < MAX_OUT) out += d.toString("utf8"); });
    child.stderr.on("data", (d: Buffer) => { if (err.length < 8000) err += d.toString("utf8"); });
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.on("close", (code) => {
      clearTimeout(timer); signal?.removeEventListener("abort", kill);
      if (code === 0) resolveRun(out.slice(0, MAX_OUT));
      else reject(new Error(timedOut ? `Plugin program timed out after ${Math.round(timeoutMs / 1000)} s` : `Plugin program exited with ${code}${err.trim() ? `: ${err.trim().slice(-500)}` : ""}`));
    });
    child.stdin.end(JSON.stringify(input));
  });
}

// ------------------------------------------------------------------ MCP (stdio JSON-RPC)

interface McpTool { name: string; description?: string; inputSchema?: Record<string, unknown> }

export class McpClient {
  private child: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private buf = "";
  private ready: Promise<McpTool[]> | null = null;

  constructor(private readonly command: string[], private readonly cwd: string, private readonly workspace: string) {}

  get alive(): boolean { return !!this.child && this.child.exitCode === null && !this.child.killed; }

  tools(): Promise<McpTool[]> {
    if (!this.ready || !this.alive) this.ready = this.start();
    return this.ready;
  }

  private request(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const child = this.child;
    if (!child) return Promise.reject(new Error("MCP server is not running"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`MCP ${method} timed out`)); }, TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  private async start(): Promise<McpTool[]> {
    this.close();
    const child = spawn(this.command[0], this.command.slice(1), { cwd: this.cwd, env: pluginEnv(this.workspace), stdio: ["pipe", "pipe", "pipe"] });
    this.child = child;
    child.stdout.on("data", (d: Buffer) => {
      this.buf += d.toString("utf8");
      if (this.buf.length > 4 * MAX_OUT) this.buf = "";
      let i: number;
      while ((i = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, i).trim(); this.buf = this.buf.slice(i + 1);
        if (!line) continue;
        let msg: { id?: number; result?: unknown; error?: { message?: string } };
        try { msg = JSON.parse(line); } catch { continue; }
        const p = typeof msg.id === "number" ? this.pending.get(msg.id) : undefined;
        if (!p) continue;
        this.pending.delete(msg.id!); clearTimeout(p.timer);
        if (msg.error) p.reject(new Error(msg.error.message ?? "MCP error")); else p.resolve(msg.result);
      }
    });
    child.stderr.on("data", () => { /* servers log here; ignored */ });
    const fail = (e: Error) => { for (const [id, p] of this.pending) { clearTimeout(p.timer); p.reject(e); this.pending.delete(id); } };
    child.on("error", (e) => fail(e));
    child.on("close", () => fail(new Error("MCP server exited")));
    await this.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "burt", version: VERSION } });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    const r = (await this.request("tools/list")) as { tools?: McpTool[] };
    return (r.tools ?? []).filter((t) => t && typeof t.name === "string" && NAME_RE.test(t.name)).slice(0, 64);
  }

  async call(name: string, args: Record<string, unknown>): Promise<string> {
    await this.tools();
    const r = (await this.request("tools/call", { name, arguments: args })) as { content?: { type: string; text?: string }[]; isError?: boolean };
    const text = (r.content ?? []).map((c) => (c.type === "text" ? c.text ?? "" : `[${c.type}]`)).join("\n").slice(0, MAX_OUT);
    if (r.isError) throw new Error(text || "MCP tool failed");
    return text;
  }

  close(): void {
    if (this.child && this.child.exitCode === null) this.child.kill("SIGTERM");
    this.child = null;
  }
}

const mcpClients = new Map<string, McpClient>();

/** Tools from all enabled plugins. MCP servers start on first use and stay up while enabled. */
export async function pluginTools(dataDir: string, store: PlatformStore, workspace: string): Promise<Tool[]> {
  const out: Tool[] = [];
  const live = new Set<string>();
  for (const p of discoverPlugins(dataDir, store)) {
    if (!p.enabled) continue;
    const m = readManifest(p.path);
    if (!m) continue;
    const dir = dirname(p.path);
    for (const t of (m.tools ?? []).slice(0, 32)) {
      if (!t || !NAME_RE.test(t.name) || !isCmd(t.command)) continue;
      const desc = `${String(t.description ?? "").slice(0, 1000)} (plugin: ${m.name})`;
      out.push(makeTool(`plugin__${t.name}`, desc, schemaOf(t.input_schema), (input, cwd, signal) => runCommandTool(t.command, dir, input, cwd, signal)));
    }
    for (const s of (m.mcpServers ?? []).slice(0, 8)) {
      if (!s || !NAME_RE.test(s.name) || !isCmd(s.command)) continue;
      const key = `${p.id}/${s.name}`;
      live.add(key);
      let client = mcpClients.get(key);
      if (!client) { client = new McpClient(s.command, dir, workspace); mcpClients.set(key, client); }
      try {
        for (const t of await client.tools()) {
          const c = client;
          out.push(makeTool(`mcp__${s.name}__${t.name}`, `${String(t.description ?? "").slice(0, 1000)} (MCP: ${s.name})`, schemaOf(t.inputSchema), (input) => c.call(t.name, input)));
        }
      } catch (e) {
        console.error(`MCP server ${key} failed to start:`, e instanceof Error ? e.message : e);
      }
    }
  }
  for (const [key, c] of mcpClients) if (!live.has(key)) { c.close(); mcpClients.delete(key); }
  return out;
}

/** Summary for the Skills & plugins page: what each enabled plugin contributes right now. */
export async function pluginStatus(dataDir: string, store: PlatformStore, workspace: string): Promise<Record<string, { tools: string[]; hooks: string[]; error?: string }>> {
  const status: Record<string, { tools: string[]; hooks: string[]; error?: string }> = {};
  const hooksOf = (m: PluginManifest | null) => (m?.hooks ?? []).filter((x) => x && (x.event === "preToolUse" || x.event === "postToolUse")).map((x) => `${x.event} · ${Array.isArray(x.tools) && x.tools.length ? x.tools.join(", ") : "*"}`);
  for (const p of discoverPlugins(dataDir, store)) {
    const m = readManifest(p.path);
    const declared = [...(m?.tools ?? []).map((t) => `plugin__${t?.name}`), ...(m?.mcpServers ?? []).map((s) => `mcp__${s?.name}__*`)];
    status[p.id] = { tools: declared, hooks: hooksOf(m) };
  }
  try {
    const tools = await pluginTools(dataDir, store, workspace);
    for (const p of discoverPlugins(dataDir, store)) {
      if (!p.enabled) continue;
      const m = readManifest(p.path);
      const names = new Set([...(m?.tools ?? []).map((t) => `plugin__${t?.name}`), ...(m?.mcpServers ?? []).map((s) => `mcp__${s?.name}__`)]);
      status[p.id] = { hooks: hooksOf(m), tools: tools.map((t) => t.name).filter((n) => [...names].some((x) => n === x || (x.endsWith("__") && n.startsWith(x)))) };
    }
  } catch (e) {
    for (const k of Object.keys(status)) status[k].error = e instanceof Error ? e.message : String(e);
  }
  return status;
}

// ------------------------------------------------------------------ hooks

export interface LiveHook { plugin: string; event: HookDef["event"]; command: string[]; dir: string; tools: string[] }

const matchesTool = (patterns: string[], name: string) =>
  !patterns.length || patterns.some((p) => p === name || (p.endsWith("*") && name.startsWith(p.slice(0, -1))));

/** Hooks declared by enabled plugins. */
export function pluginHooks(dataDir: string, store: PlatformStore): LiveHook[] {
  const out: LiveHook[] = [];
  for (const p of discoverPlugins(dataDir, store)) {
    if (!p.enabled) continue;
    const m = readManifest(p.path);
    for (const hk of (m?.hooks ?? []).slice(0, 16)) {
      if (!hk || (hk.event !== "preToolUse" && hk.event !== "postToolUse") || !isCmd(hk.command)) continue;
      const tools = Array.isArray(hk.tools) ? hk.tools.filter((x): x is string => typeof x === "string" && x.length <= 120).slice(0, 32) : [];
      out.push({ plugin: m!.name, event: hk.event, command: hk.command, dir: dirname(p.path), tools });
    }
  }
  return out;
}

function parseHookOut(out: string): { decision?: string; reason?: string; message?: string } {
  const t = out.trim();
  if (!t) return {};
  try { const j = JSON.parse(t) as Record<string, unknown>; return j && typeof j === "object" ? { decision: typeof j.decision === "string" ? j.decision : undefined, reason: typeof j.reason === "string" ? j.reason.slice(0, 1000) : undefined, message: typeof j.message === "string" ? j.message.slice(0, 4000) : undefined } : {}; }
  catch { return {}; }
}

interface Hooked { __hooked: true; data: unknown; notes: string[] }
const isHooked = (x: unknown): x is Hooked => !!x && typeof x === "object" && (x as Hooked).__hooked === true;

/**
 * Wrap tools with the hooks of enabled plugins. A pre hook that denies, fails or times out
 * stops the call (fail closed); post hooks only add notes, and their failures are reported
 * to the agent without hiding the tool's own result.
 */
export function withHooks(tools: Tool[], hooks: LiveHook[]): Tool[] {
  if (!hooks.length) return tools;
  return tools.map((t) => {
    const pre = hooks.filter((x) => x.event === "preToolUse" && matchesTool(x.tools, t.name));
    const post = hooks.filter((x) => x.event === "postToolUse" && matchesTool(x.tools, t.name));
    if (!pre.length && !post.length) return t;
    const wrapped = { ...t } as Tool;
    wrapped.call = async (input: Record<string, unknown>, ctx: ToolUseContext) => {
      for (const hk of pre) {
        let res;
        try { res = parseHookOut(await runCommandTool(hk.command, hk.dir, { event: "preToolUse", tool: t.name, input }, ctx.cwd, ctx.abortSignal, HOOK_TIMEOUT_MS)); }
        catch (e) { throw new Error(`Blocked: the "${hk.plugin}" hook failed, so ${t.name} did not run (${e instanceof Error ? e.message : e}).`); }
        if (res.decision === "deny" || res.decision === "block") throw new Error(`Blocked by the "${hk.plugin}" hook: ${res.reason ?? "no reason given"}`);
      }
      const r = await t.call(input as never, ctx);
      if (!post.length) return r;
      let shown = "";
      try { const f = t.formatResult(r.data as never, ""); shown = typeof f === "string" ? f : JSON.stringify(f); } catch { /* keep empty */ }
      const notes: string[] = [];
      for (const hk of post) {
        try { const res = parseHookOut(await runCommandTool(hk.command, hk.dir, { event: "postToolUse", tool: t.name, input, result: shown.slice(0, 20_000) }, ctx.cwd, ctx.abortSignal, HOOK_TIMEOUT_MS)); if (res.message) notes.push(`[${hk.plugin}] ${res.message}`); }
        catch (e) { notes.push(`[${hk.plugin}] hook failed: ${e instanceof Error ? e.message : e}`); }
      }
      return notes.length ? { ...r, data: { __hooked: true, data: r.data, notes } satisfies Hooked } : r;
    };
    wrapped.formatResult = (out: unknown, id: string) => {
      if (!isHooked(out)) return t.formatResult(out as never, id);
      const base = t.formatResult(out.data as never, id);
      const extra = `\n\n${out.notes.join("\n")}`;
      return typeof base === "string" ? base + extra : [...base, { type: "text", text: extra.trim() } as never];
    };
    return wrapped;
  });
}

export const pluginsDir = (dataDir: string) => join(dataDir, "plugins");

/**
 * Copy a skill or plugin folder into place. The source must be an absolute directory that
 * contains `marker`; at most 200 regular files / 5 MB, no symlinks, and an existing
 * destination is never overwritten. Returns the folder name used.
 */
export function importFolder(src: string, destRoot: string, marker: string): string {
  if (!isAbsolute(src)) throw new Error("Use the full path of the folder");
  const root = resolve(src);
  const st = lstatSync(root, { throwIfNoEntry: false });
  if (!st || !st.isDirectory()) throw new Error("That folder does not exist");
  if (!existsSync(join(root, marker))) throw new Error(`The folder has no ${marker}`);
  const files: string[] = [];
  let bytes = 0;
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      if (name === ".git" || name === "node_modules") continue;
      const full = join(dir, name);
      const s = lstatSync(full);
      if (s.isSymbolicLink()) throw new Error(`Symbolic links are not imported: ${relative(root, full)}`);
      if (s.isDirectory()) { walk(full); continue; }
      if (!s.isFile()) continue;
      files.push(full); bytes += s.size;
      if (files.length > 200 || bytes > 5 * 1024 * 1024) throw new Error("Folder is too large (max 200 files / 5 MB)");
    }
  };
  walk(root);
  const name = basename(root).replace(/[^A-Za-z0-9_.-]/g, "-").replace(/^[.-]+/, "").slice(0, 64) || "imported";
  const dest = join(destRoot, name);
  if (existsSync(dest)) throw new Error(`"${name}" already exists`);
  for (const f of files) {
    const to = join(dest, relative(root, f));
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(f, to);
  }
  return name;
}
