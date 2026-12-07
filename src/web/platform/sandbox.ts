/**
 * Sandbox policy for agent tools.
 *
 * - Commands (bash) run with a scrubbed environment (no API keys, tokens or passwords from
 *   the server's environment), a per-command time limit, and optionally inside a Docker
 *   container that mounts only the working copy, with CPU / memory limits and no network
 *   when the network policy is "off".
 * - web_fetch follows the network policy: off, an allowlist of domains, or open.
 *   (Without a container, shell commands can still reach the network; the UI says so.)
 * - Automatic checkpoints: in task working copies, commit before file writes and/or
 *   before each command so any step can be rolled back.
 */
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { buildTool } from "../../core/tool.js";
import type { Tool, ToolUseContext } from "../../core/tool.js";
import { executeCommand } from "../../tools/bash/bash-tool.js";

export type NetworkMode = "allowlist" | "off" | "open";
export interface SandboxPolicy {
  mode: "host" | "container";
  image: string;
  network: NetworkMode;
  domains: string[];
  cpus: number;
  memoryMb: number;
  commandSeconds: number;
  checkpoints: { beforeWrite: boolean; beforeCommand: boolean; afterGroupTurn: boolean };
}

export const DEFAULT_SANDBOX: SandboxPolicy = {
  mode: "host", image: "node:24.22.1-slim", network: "allowlist", domains: ["registry.npmjs.org", "github.com"],
  cpus: 2, memoryMb: 2048, commandSeconds: 300,
  checkpoints: { beforeWrite: true, beforeCommand: false, afterGroupTurn: true },
};

const DOMAIN_RE = /^(?=.{1,253}$)[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const IMAGE_RE = /^[a-z0-9][a-z0-9._/-]*(:[A-Za-z0-9._-]+)?(@sha256:[a-f0-9]{64})?$/;

export function normalizePolicy(v: unknown): SandboxPolicy {
  const o = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  const num = (x: unknown, lo: number, hi: number, d: number) => { const n = Number(x); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
  const cp = (o.checkpoints && typeof o.checkpoints === "object" ? o.checkpoints : {}) as Record<string, unknown>;
  const image = typeof o.image === "string" && IMAGE_RE.test(o.image.trim()) ? o.image.trim() : DEFAULT_SANDBOX.image;
  return {
    mode: o.mode === "container" ? "container" : "host",
    image,
    network: o.network === "off" || o.network === "open" ? o.network : "allowlist",
    domains: Array.isArray(o.domains) ? [...new Set(o.domains.map((d) => String(d).trim().toLowerCase()).filter((d) => DOMAIN_RE.test(d)))].slice(0, 100) : DEFAULT_SANDBOX.domains,
    cpus: num(o.cpus, 0.5, 64, DEFAULT_SANDBOX.cpus),
    memoryMb: num(o.memoryMb, 256, 262_144, DEFAULT_SANDBOX.memoryMb),
    commandSeconds: num(o.commandSeconds, 5, 3600, DEFAULT_SANDBOX.commandSeconds),
    checkpoints: {
      beforeWrite: cp.beforeWrite === undefined ? DEFAULT_SANDBOX.checkpoints.beforeWrite : cp.beforeWrite === true,
      beforeCommand: cp.beforeCommand === true,
      afterGroupTurn: cp.afterGroupTurn === undefined ? DEFAULT_SANDBOX.checkpoints.afterGroupTurn : cp.afterGroupTurn === true,
    },
  };
}

/** True when `url`'s host is allowed by the policy. */
export function hostAllowed(url: string, p: SandboxPolicy): boolean {
  if (p.network === "open") return true;
  if (p.network === "off") return false;
  let host = "";
  try { host = new URL(url).hostname.toLowerCase(); } catch { return false; }
  return p.domains.some((d) => host === d || host.endsWith(`.${d}`));
}

const SECRET_ENV = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|PRIVATE)|^(LLM_|BURT_ADMIN|ANTHROPIC_|OPENAI_|AWS_|GH_|GITHUB_)/i;
/** The server's environment minus anything that looks like a secret. */
export function scrubbedEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) if (!SECRET_ENV.test(k)) out[k] = v;
  return out;
}

/** argv for running `command` in a throwaway container that only sees `cwd`. */
export function dockerArgs(command: string, cwd: string, p: SandboxPolicy, name?: string): string[] {
  const uid = typeof process.getuid === "function" ? `${process.getuid()}:${process.getgid?.() ?? process.getuid()}` : "1000:1000";
  return ["run", ...(name ? ["--name", name] : []), "--rm", "-i", "--network", p.network === "off" ? "none" : "bridge", "--cpus", String(p.cpus), "--memory", `${p.memoryMb}m`,
    "--pids-limit", "512", "--security-opt", "no-new-privileges", "--cap-drop", "ALL", "--user", uid,
    "-v", `${cwd}:/workspace`, "-w", "/workspace", "-e", "HOME=/tmp", p.image, "sh", "-lc", command];
}

let dockerCache: { at: number; version: string | null } | null = null;
/** Docker server version, or null when Docker is not usable here (cached for a minute). */
export function dockerVersion(): string | null {
  if (dockerCache && Date.now() - dockerCache.at < 60_000) return dockerCache.version;
  let version: string | null = null;
  try {
    const r = spawnSync("docker", ["version", "--format", "{{.Server.Version}}"], { timeout: 3000, encoding: "utf8" });
    version = r.status === 0 && r.stdout.trim() ? r.stdout.trim() : null;
  } catch { version = null; }
  dockerCache = { at: Date.now(), version };
  return version;
}

interface CmdOut { stdout: string; stderr: string; exitCode: number }
const commandResult = (data: CmdOut) => ({ data, isError: data.exitCode !== 0 });
const CLEANUP_ERROR = "Container cleanup could not be verified. Stop this run and check Docker.";

/** Only status and absence diagnostics are used; raw daemon errors never reach the model. */
function dockerControl(args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<{ code: number | null; absent: boolean }> {
  return new Promise(resolveControl => {
    const proc = spawn("docker", args, { cwd, env, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "", settled = false;
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      resolveControl({ code, absent: code !== null && code !== 0 && /No such (?:object|container)\b/i.test(stderr) });
    };
    const timer = setTimeout(() => { proc.kill("SIGKILL"); finish(null); }, 5000);
    proc.stderr.on("data", (b: Buffer) => { if (stderr.length < 8192) stderr += b.toString(); });
    proc.on("error", () => finish(null));
    proc.on("close", code => finish(code));
  });
}

/** Names are generated per invocation; never remove containers by image, workspace or user input. */
async function removeCommandContainer(name: string, cwd: string, env: NodeJS.ProcessEnv): Promise<void> {
  if (!/^burt-command-[a-f0-9-]{36}$/.test(name)) throw new Error(CLEANUP_ERROR);
  const removed = await dockerControl(["rm", "--force", name], cwd, env);
  if (removed.code !== 0 && !removed.absent) throw new Error(CLEANUP_ERROR);
  const checked = await dockerControl(["inspect", "--format", "{{.Id}}", name], cwd, env);
  if (!checked.absent) throw new Error(CLEANUP_ERROR);
}

function run(file: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number, signal: AbortSignal, onStop?: () => Promise<void>): Promise<CmdOut> {
  if (signal.aborted) return Promise.resolve({ stdout: "", stderr: "Command cancelled before execution", exitCode: 1 });
  return new Promise((resolveRun, reject) => {
    const proc = spawn(file, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = ""; let stderr = ""; let killed = false;
    const cap = (s: string, d: Buffer) => (s.length < 400_000 ? s + d.toString() : s);
    proc.stdout.on("data", (d: Buffer) => { stdout = cap(stdout, d); });
    proc.stderr.on("data", (d: Buffer) => { stderr = cap(stderr, d); });
    let escalation: ReturnType<typeof setTimeout> | undefined;
    let stopWork: Promise<void> = Promise.resolve();
    const kill = () => {
      if (killed) return;
      killed = true;
      // Killing the Docker CLI does not stop its container. Remove the owned
      // container immediately, then wait for this operation before returning.
      if (onStop) stopWork = onStop().catch(() => { /* final cleanup retries and verifies */ });
      proc.kill("SIGTERM");
      escalation = setTimeout(() => { if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL"); }, 5000);
    };
    const timer = setTimeout(kill, timeoutMs);
    signal.addEventListener("abort", kill, { once: true });
    if (signal.aborted) kill();
    const clear = () => { clearTimeout(timer); clearTimeout(escalation); signal.removeEventListener("abort", kill); };
    proc.on("error", (e) => { clear(); reject(e); });
    proc.on("close", async (code) => {
      clear(); await stopWork;
      if (killed) stderr += `\n[Command stopped: time limit ${Math.round(timeoutMs / 1000)}s or cancelled]`;
      resolveRun({ stdout, stderr, exitCode: killed ? (code || 1) : code ?? 1 });
    });
  });
}

export interface GuardOptions {
  /** Commit the working copy as a checkpoint (task runs only). */
  checkpoint?: (label: string) => Promise<void>;
}

/** Wrap bash / web_fetch / write tools so they follow the sandbox policy. Other tools pass through. */
export function guardTools(tools: Tool[], p: SandboxPolicy, opts: GuardOptions = {}): Tool[] {
  return tools.map((t) => {
    if (t.name === "web_fetch") {
      return { ...t, async call(input: Record<string, unknown>, ctx: ToolUseContext) {
        const url = String(input.url ?? "");
        if (!hostAllowed(url, p)) {
          const why = p.network === "off" ? "network access is turned off" : `this domain is not on the allowlist (${p.domains.join(", ") || "empty"})`;
          return { data: { url, status: 0, content: `Blocked by the sandbox policy: ${why}.`, contentType: "text/plain" } };
        }
        return t.call(input, ctx);
      } } as Tool;
    }
    if (t.name === "file_write" || t.name === "file_edit") {
      if (!opts.checkpoint || !p.checkpoints.beforeWrite) return t;
      const cp = opts.checkpoint;
      return { ...t, async call(input: Record<string, unknown>, ctx: ToolUseContext) {
        await cp(`before ${t.name} ${String(input.file_path ?? input.path ?? "")}`.trim());
        return t.call(input, ctx);
      } } as Tool;
    }
    if (t.name === "bash") {
      const guarded = buildTool({
        name: "bash", description: t.description,
        inputSchema: t.inputSchema as never,
        prompt: () => t.prompt() + (p.mode === "container" ? `\n\nCommands run in a container (${p.image}) that only sees the working copy at /workspace${p.network === "off" ? ", with no network" : ""}.` : "") +
          `\nEach command is stopped after ${p.commandSeconds} seconds.`,
        isReadOnly: () => false,
        async call(input: { command: string; timeout?: number }, ctx: ToolUseContext) {
          if (ctx.abortSignal.aborted) return commandResult({ stdout: "", stderr: "Command cancelled before execution", exitCode: 1 });
          if (opts.checkpoint && p.checkpoints.beforeCommand) await opts.checkpoint(`before: ${input.command.slice(0, 80)}`);
          if (ctx.abortSignal.aborted) return commandResult({ stdout: "", stderr: "Command cancelled before execution", exitCode: 1 });
          const limit = Math.min(input.timeout ?? p.commandSeconds * 1000, p.commandSeconds * 1000);
          if (p.mode === "container") {
            if (!dockerVersion()) return commandResult({ stdout: "", stderr: "The sandbox is set to run commands in a container, but Docker is not available on this machine.", exitCode: 1 });
            const name = `burt-command-${randomUUID()}`, env = scrubbedEnv();
            const cleanup = () => removeCommandContainer(name, ctx.cwd, env);
            try {
              return commandResult(await run("docker", dockerArgs(input.command, ctx.cwd, p, name), ctx.cwd, env, limit, ctx.abortSignal, cleanup));
            } finally {
              await cleanup();
            }
          }
          return commandResult(await executeCommand(input.command, ctx.cwd, limit, ctx.abortSignal, scrubbedEnv()));
        },
        formatResult: t.formatResult as never,
      });
      return guarded as unknown as Tool;
    }
    return t;
  });
}
