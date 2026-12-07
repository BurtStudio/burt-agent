import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import {
  captureLocalCommand, connectionState, loadLocalConnections, localOpenClawUrl,
  LocalAgentError, openclawHeaders, openClawSecretContext, readLocalJson, type ConnectionConfig, type LocalAgent,
} from "./local-agent-connections.js";
import { SecretBox } from "./provider-store.js";

const fail = (code: string): never => { throw new LocalAgentError(code); };
const object = (value: unknown) => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const absolute = (value: unknown): string | undefined =>
  typeof value === "string" && value.length < 4096 && isAbsolute(value) && !/[\x00-\x1f\x7f]/.test(value) ? value : undefined;

async function executable(path: string) {
  try { await access(path, constants.X_OK); return (await stat(path)).isFile(); } catch { return false; }
}

async function findProgram(name: string, commands: (string | undefined)[] = []) {
  const dirs = (process.env.PATH ?? "").split(":").filter(isAbsolute);
  for (const path of [...commands, ...dirs.map(dir => join(dir, name))]) {
    if (path && basename(path) === name && await executable(path)) return path;
  }
  return undefined;
}

async function openClawHints() {
  const home = join(homedir(), ".openclaw");
  const path = absolute(process.env.OPENCLAW_CONFIG_PATH) ?? join(home, "openclaw.json");
  const gateway = object(object(await readLocalJson(path, 1_048_576).catch(() => undefined)).gateway);
  const port = Number(process.env.OPENCLAW_GATEWAY_PORT ?? gateway.port ?? 18789);
  const validPort = Number.isInteger(port) && port >= 1 && port <= 65_535 ? port : 18789;
  const url = `http://127.0.0.1:${validPort}/v1`;
  const auth = object(gateway.auth);
  const credential = auth.mode === "password" ? auth.password : auth.token;
  return { url, bin: await findProgram("openclaw", [join(home, "bin", "openclaw")]),
    credential: gateway.mode !== "remote" && typeof credential === "string" && /^[!-~]{1,1024}$/.test(credential)
      ? credential : undefined };
}

async function hermesRunning(home: string) {
  let path = join(home, "gateway.sock");
  try {
    if (!(await lstat(path).catch(() => undefined))?.isSocket()) {
      const pointer = join(home, "gateway.sock.path");
      const info = await lstat(pointer);
      if (!info.isFile() || info.size > 4096 || info.uid !== process.getuid?.()) return false;
      const alternate = absolute((await readFile(pointer, "utf8")).trim());
      if (!alternate) return false;
      path = alternate;
    }
    const info = await lstat(path);
    if (!info.isSocket() || info.uid !== process.getuid?.()) return false;
  } catch { return false; }
  return new Promise<boolean>(resolve => {
    const socket = createConnection(path);
    let reply = "";
    const finish = (value: boolean) => { socket.destroy(); resolve(value); };
    socket.setTimeout(1200);
    socket.on("timeout", () => finish(false));
    socket.on("error", () => finish(false));
    socket.on("close", () => resolve(false));
    socket.on("connect", () => socket.write('{"verb":"identify","id":1,"protocol":1}\n'));
    socket.setEncoding("utf8").on("data", (chunk: string) => {
      reply += chunk;
      if (reply.length > 64_000) return finish(false);
      const end = reply.indexOf("\n");
      if (end === -1) return;
      try { finish(object(JSON.parse(reply.slice(0, end))).ok === true); }
      catch { finish(false); }
    });
  });
}

function hermesProgramPaths(args: unknown[]) {
  const commands: string[] = [];
  for (const arg of args) {
    if (typeof arg !== "string") continue;
    // LaunchAgents can embed a command in a script argument.
    const quoted = arg.matchAll(/(['"])(\/[^'"\n]+\/bin\/(?:hermes|python[\d.]*))\1/g);
    const bare = arg.matchAll(/(?:^|[\s;])(\/[^\s;'"\\]+\/bin\/(?:hermes|python[\d.]*))(?=$|[\s;])/g);
    const candidates = [arg, ...Array.from(quoted, match => match[2]), ...Array.from(bare, match => match[1])];
    for (const value of candidates) {
      const path = absolute(value);
      if (!path) continue;
      if (basename(path) === "hermes") commands.push(path);
      if (/^python[\d.]*$/.test(basename(path))) commands.push(join(dirname(path), "hermes"));
    }
  }
  return commands;
}

async function hermesHints() {
  const folder = join(homedir(), "Library", "LaunchAgents");
  const files = (await readdir(folder).catch(() => []))
    .filter(name => /^ai\.hermes\.gateway(?:-[a-f0-9]+)?\.plist$/.test(name)).slice(0, 8);
  const candidates = await Promise.all(files.map(async file => {
    try {
      const result = await captureLocalCommand("/usr/bin/plutil", ["-convert", "json", "-o", "-", "--", join(folder, file)], { timeout: 1200 });
      if (result.code !== 0) return;
      const manifest = object(JSON.parse(result.stdout));
      const env = object(manifest.EnvironmentVariables);
      const home = absolute(env.HERMES_HOME);
      if (!home) return;
      return { home, runtime: absolute(env.HERMES_RUNTIME_DIR), state: absolute(env.XDG_STATE_HOME),
        commands: hermesProgramPaths(Array.isArray(manifest.ProgramArguments) ? manifest.ProgramArguments : []),
        running: await hermesRunning(home) };
    } catch { return undefined; }
  }));
  const fallbackHome = absolute(process.env.HERMES_HOME) ?? join(homedir(), ".hermes");
  const local = candidates.find(item => item?.running) ?? candidates.find(item => item !== undefined);
  const home = local?.home ?? fallbackHome;
  const bin = await findProgram("hermes", [...(local?.commands ?? []), join(home, "bin", "hermes"), join(homedir(), ".local", "bin", "hermes")]);
  return { home, bin, runtime: local?.runtime, state: local?.state, running: local?.running ?? await hermesRunning(home) };
}

export async function localAgentSetup(dataDir: string) {
  const [config, claw, hermes] = await Promise.all([loadLocalConnections(dataDir), openClawHints(), hermesHints()]);
  const url = config.openclawConfigured ? config.openclawUrl : claw.url;
  const credential = await openclawHeaders(dataDir, config).catch(() => ({}));
  const home = config.hermesConfigured ? config.hermesHome : hermes.home;
  return {
    openclaw: { url, hasCredential: Object.hasOwn(credential, "Authorization"), canImport: Boolean(claw.credential),
      detectedUrl: claw.url },
    hermes: { home, bin: config.hermesConfigured ? config.hermesBin : hermes.bin ?? "hermes",
      running: home === hermes.home ? hermes.running : await hermesRunning(home),
      detectedHome: hermes.home, detectedBin: hermes.bin },
  };
}

async function prepareOpenClaw(dataDir: string, config: ConnectionConfig, input: Record<string, unknown>) {
  let url: string;
  try {
    if (typeof input.url !== "string" || input.url.length > 2048) return fail("LOCAL_BAD_REQUEST");
    url = localOpenClawUrl(input.url.trim());
  } catch { return fail("LOCAL_BAD_REQUEST"); }
  const hints = await openClawHints();
  let token = typeof input.token === "string" ? input.token.trim() : "";
  if (input.importCredential === true && !token) {
    if (url !== hints.url || !hints.credential) return fail("LOCAL_AUTHENTICATION");
    token = hints.credential;
  }
  if (token && !/^[!-~]{1,1024}$/.test(token)) return fail("LOCAL_BAD_REQUEST");
  const same = config.openclawUrl === url;
  const candidate = { ...config, openclawUrl: url, openclawConfigured: true,
    openclawBin: config.openclawBin === "openclaw" ? hints.bin ?? config.openclawBin : config.openclawBin,
    useOpenClawCredential: !token && same && config.useOpenClawCredential,
    openclawSealedToken: token ? SecretBox.open(dataDir).seal(token, openClawSecretContext(url))
      : same ? config.openclawSealedToken : undefined };
  const state = await connectionState("openclaw", candidate, dataDir);
  if (state !== "ready") return fail(state === "authentication" ? "LOCAL_AUTHENTICATION" : "LOCAL_UNAVAILABLE");
  return candidate;
}

async function prepareHermes(config: ConnectionConfig, input: Record<string, unknown>) {
  const home = absolute(input.home);
  const bin = absolute(input.bin) ?? (input.bin === "hermes" ? await findProgram("hermes") : undefined);
  if (!home || !bin || basename(bin) !== "hermes") return fail("LOCAL_BAD_REQUEST");
  if (!await executable(bin) || !(await stat(home).catch(() => undefined))?.isDirectory()) return fail("LOCAL_UNAVAILABLE");
  const hints = await hermesHints();
  const saved = home === config.hermesHome ? config : undefined;
  const detected = home === hints.home ? hints : undefined;
  const candidate = { ...config, hermesHome: home, hermesBin: bin, hermesConfigured: true,
    hermesRuntime: saved?.hermesRuntime ?? detected?.runtime, hermesState: saved?.hermesState ?? detected?.state };
  const version = await captureLocalCommand(bin, ["--version"], { config: candidate, timeout: 7_000, maxBytes: 8192 });
  if (version.code !== 0 || !/hermes/i.test(version.stdout + version.stderr)) return fail("LOCAL_UNAVAILABLE");
  return { config: candidate, running: await hermesRunning(home) };
}

export async function saveLocalAgent(dataDir: string, agent: LocalAgent, input: Record<string, unknown>) {
  const current = await loadLocalConnections(dataDir);
  const result = agent === "openclaw"
    ? { config: await prepareOpenClaw(dataDir, current, input), running: true }
    : await prepareHermes(current, input);
  const config = result.config;
  const file = join(dataDir, "local-agents.json");
  const temp = file + "." + randomUUID() + ".tmp";
  try {
    await writeFile(temp, JSON.stringify({
      openclawUrl: config.openclawConfigured ? config.openclawUrl : undefined,
      openclawCredential: config.useOpenClawCredential ? "legacy" : "none",
      openclawSealedToken: config.openclawSealedToken,
      openclawBin: config.openclawBin,
      hermesBin: config.hermesConfigured ? config.hermesBin : undefined,
      hermesHome: config.hermesConfigured ? config.hermesHome : undefined,
      hermesRuntime: config.hermesRuntime,
      hermesState: config.hermesState,
    }), { mode: 0o600, flag: "wx" });
    await rename(temp, file);
  } finally { await rm(temp, { force: true }); }
  const headers = agent === "openclaw" ? await openclawHeaders(dataDir, config).catch(() => ({})) : {};
  return { running: result.running, hasCredential: Object.hasOwn(headers, "Authorization") };
}
