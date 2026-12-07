import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, lstat, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { SecretBox } from "./provider-store.js";

export type LocalAgent = "openclaw" | "hermes";
export function isLocalAgent(value: string): value is LocalAgent {
  return value === "openclaw" || value === "hermes";
}
export type ConnectionState = "ready" | "unavailable" | "authentication";
export type ConnectionConfig = {
  openclawUrl: string;
  openclawConfigured?: boolean;
  useOpenClawCredential: boolean;
  openclawSealedToken?: string;
  openclawBin: string;
  hermesBin: string;
  hermesHome: string;
  hermesRuntime?: string;
  hermesState?: string;
  hermesConfigured?: boolean;
};

export class LocalAgentError extends Error {
  constructor(readonly code: string) { super(code); }
}

export async function readLocalJson(file: string, max = 2_000_000): Promise<unknown> {
  const info = await lstat(file);
  if (!info.isFile() || info.size > max) throw new Error("Invalid local data file");
  return JSON.parse(await readFile(file, "utf8"));
}

function program(value: unknown, name: string) {
  return typeof value === "string" && isAbsolute(value) && basename(value) === name ? value : name;
}

export function localOpenClawUrl(input: string) {
  const url = new URL(input);
  if (url.hostname === "localhost") url.hostname = "127.0.0.1";
  if (url.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(url.hostname) ||
      url.username || url.password || url.search || url.hash || !["/", "/v1", "/v1/"].includes(url.pathname)) {
    throw new Error("OpenClaw needs a loopback HTTP API");
  }
  return url.origin + "/v1";
}

export function openClawSecretContext(url: string) { return "local-openclaw:" + new URL(url).origin; }

export async function loadLocalConnections(dataDir: string): Promise<ConnectionConfig> {
  let custom: Record<string, unknown> = {};
  try {
    const file = join(dataDir, "local-agents.json");
    const info = await lstat(file);
    if ((info.mode & 0o077) !== 0 || info.uid !== process.getuid?.()) throw new Error("Local connection settings must be private");
    const value = await readLocalJson(file, 16_384);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid local connections");
    custom = value as Record<string, unknown>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const url = localOpenClawUrl(typeof custom.openclawUrl === "string" ? custom.openclawUrl : "http://127.0.0.1:18789/v1");
  return {
    openclawUrl: url,
    openclawConfigured: typeof custom.openclawUrl === "string",
    useOpenClawCredential: custom.openclawCredential === "legacy" ||
      (custom.openclawCredential === undefined && typeof custom.openclawUrl === "string"),
    openclawSealedToken: typeof custom.openclawSealedToken === "string" ? custom.openclawSealedToken : undefined,
    openclawBin: program(custom.openclawBin, "openclaw"),
    hermesBin: program(custom.hermesBin, "hermes"),
    hermesHome: typeof custom.hermesHome === "string" && isAbsolute(custom.hermesHome) ? custom.hermesHome : join(homedir(), ".hermes"),
    hermesRuntime: typeof custom.hermesRuntime === "string" && isAbsolute(custom.hermesRuntime) ? custom.hermesRuntime : undefined,
    hermesState: typeof custom.hermesState === "string" && isAbsolute(custom.hermesState) ? custom.hermesState : undefined,
    hermesConfigured: typeof custom.hermesHome === "string" && typeof custom.hermesBin === "string",
  };
}

function executionEnv(config?: ConnectionConfig) {
  const env: NodeJS.ProcessEnv = {};
  for (const name of ["PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR", "XDG_CACHE_HOME", "XDG_STATE_HOME", "XDG_CONFIG_HOME"]) {
    if (process.env[name]) env[name] = process.env[name];
  }
  if (config) {
    env.HERMES_HOME = config.hermesHome;
    env.HERMES_RUNTIME_DIR = config.hermesRuntime;
    if (config.hermesState) env.XDG_STATE_HOME = config.hermesState;
    env.HERMES_DISABLE_LAZY_INSTALLS = "1";
    env.NO_COLOR = "1";
  }
  return env;
}

export function captureLocalCommand(command: string, args: string[], options: {
  cwd?: string; input?: string; signal?: AbortSignal; timeout: number; config?: ConnectionConfig; maxBytes?: number;
}) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    if (options.signal?.aborted) return reject(new LocalAgentError("LOCAL_STOPPED"));
    const child = spawn(command, args, { cwd: options.cwd, env: executionEnv(options.config), stdio: ["pipe", "pipe", "pipe"] });
    const result = { code: null as number | null, stdout: "", stderr: "" };
    let stopped: string | undefined;
    let forced: ReturnType<typeof setTimeout> | undefined;
    const stop = (code: string) => {
      if (stopped) return;
      stopped = code;
      child.kill("SIGTERM");
      forced = setTimeout(() => child.kill("SIGKILL"), 2_000);
      forced.unref();
    };
    const abort = () => stop("LOCAL_STOPPED");
    const deadline = setTimeout(() => stop("LOCAL_TIMEOUT"), options.timeout);
    deadline.unref();
    const clean = () => {
      clearTimeout(deadline);
      clearTimeout(forced);
      options.signal?.removeEventListener("abort", abort);
    };
    options.signal?.addEventListener("abort", abort, { once: true });
    for (const [stream, key] of [[child.stdout, "stdout"], [child.stderr, "stderr"]] as const) {
      stream.setEncoding("utf8");
      stream.on("data", (text: string) => {
        if (result[key].length + text.length > (options.maxBytes ?? 256_000)) stop("LOCAL_OUTPUT_LIMIT");
        else result[key] += text;
      });
    }
    child.stdin.on("error", () => {});
    child.stdin.end(options.input);
    child.once("error", () => { clean(); reject(new LocalAgentError("LOCAL_UNAVAILABLE")); });
    child.once("close", code => {
      clean();
      if (stopped) return reject(new LocalAgentError(stopped));
      resolve({ ...result, code });
    });
  });
}

export async function openclawHeaders(dataDir: string, config: ConnectionConfig): Promise<Record<string, string>> {
  if (config.openclawSealedToken) {
    try {
      const token = SecretBox.open(dataDir).open(config.openclawSealedToken, openClawSecretContext(config.openclawUrl));
      return { Authorization: "Bearer " + token };
    } catch { throw new LocalAgentError("LOCAL_AUTHENTICATION"); }
  }
  // A previously installed credential is reused only with a configured local endpoint.
  if (!config.useOpenClawCredential) return {};
  const file = join(dataDir, "provider-secrets", "openclaw-gateway");
  try {
    const info = await lstat(file);
    if (!info.isFile() || (info.mode & 0o077) !== 0 || info.uid !== process.getuid?.() || info.size > 1024) {
      throw new LocalAgentError("LOCAL_AUTHENTICATION");
    }
    const token = (await readFile(file, "utf8")).trim();
    if (!token || !/^[!-~]+$/.test(token)) throw new LocalAgentError("LOCAL_AUTHENTICATION");
    return { Authorization: "Bearer " + token };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
}

export async function connectionState(agent: LocalAgent, config: ConnectionConfig, dataDir: string): Promise<ConnectionState> {
  try {
    if (agent === "hermes") {
      const paths = isAbsolute(config.hermesBin) ? [config.hermesBin] : (process.env.PATH ?? "").split(":").filter(isAbsolute)
        .map(path => join(path, config.hermesBin));
      await Promise.any(paths.map(path => access(path, constants.X_OK)));
      return "ready";
    }
    const response = await fetch(config.openclawUrl + "/models", {
      headers: await openclawHeaders(dataDir, config), redirect: "error", signal: AbortSignal.timeout(3_000),
    });
    void response.body?.cancel().catch(() => {});
    if (response.status === 401 || response.status === 403) return "authentication";
    return response.ok && response.headers.get("content-type")?.includes("application/json") ? "ready" : "unavailable";
  } catch (error) {
    return error instanceof LocalAgentError && error.code === "LOCAL_AUTHENTICATION" ? "authentication" : "unavailable";
  }
}

export async function askLocalAgent(agent: LocalAgent, config: ConnectionConfig, dataDir: string, cwd: string,
  id: string, text: string, signal: AbortSignal, onDelta: (text: string) => void): Promise<string> {
  if (agent === "hermes") {
    const result = await captureLocalCommand(config.hermesBin, [
      "chat", "-c", "Burt-" + id, "--create-if-missing", "--query-file", "-", "--quiet", "--oneshot", "--source", "burt",
    ], { config, cwd, input: text, signal, timeout: 10 * 60_000 });
    if (result.code !== 0 || !result.stdout.trim()) throw new LocalAgentError("LOCAL_AGENT_FAILED");
    return result.stdout.trim();
  }

  const limit = AbortSignal.timeout(10 * 60_000);
  const response = await fetch(config.openclawUrl + "/chat/completions", {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.any([signal, limit]),
    headers: { "Content-Type": "application/json", ...await openclawHeaders(dataDir, config) },
    body: JSON.stringify({ model: "openclaw/default", user: "burt-" + id, messages: [{ role: "user", content: text }], stream: true }),
  });
  if (!response.ok || !response.body || !response.headers.get("content-type")?.startsWith("text/event-stream")) {
    void response.body?.cancel().catch(() => {});
    throw new LocalAgentError(response.status === 401 || response.status === 403 ? "LOCAL_AUTHENTICATION" : "LOCAL_AGENT_FAILED");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "", output = "", complete = false;
  try {
    while (!complete) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline).trimEnd();
        buffer = buffer.slice(newline + 1);
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (data === "[DONE]") { complete = true; break; }
        if (!data) continue;
        const event = JSON.parse(data);
        if (event.error) throw new LocalAgentError("LOCAL_AGENT_FAILED");
        const delta = event.choices?.[0]?.delta?.content;
        if (typeof delta !== "string" || !delta) continue;
        if (output.length + delta.length > 256_000) throw new LocalAgentError("LOCAL_OUTPUT_LIMIT");
        output += delta;
        onDelta(output);
      }
      if (buffer.length > 300_000) throw new LocalAgentError("LOCAL_OUTPUT_LIMIT");
    }
  } finally { void reader.cancel().catch(() => {}); }
  if (!complete || !output.trim()) throw new LocalAgentError("LOCAL_AGENT_FAILED");
  return output;
}
