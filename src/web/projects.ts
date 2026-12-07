import { fork, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { readdir, realpath, stat } from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pipeline } from "node:stream";
import { AUTH_CHALLENGE, loadWebAccessPolicy } from "./access.js";
import { codexDesktopRoutes } from "./codex-routes.js";
import { localAgentRoutes } from "./local-agents.js";
import type { ProjectActivity } from "./project-activity.js";
import { defaultDataDir } from "./session-store.js";

import { displayName } from "./display-name.js";

interface Project { id: string; directory: string; name?: string; removed?: boolean }
interface Worker { child: ChildProcess; ready: Promise<number>; authorization: string; activity?: ProjectActivity | null; chatVersion?: string }
interface WorkerMessage { type?: string; port?: number; activity?: ProjectActivity | null; chatVersion?: string }

const PROJECT_ID = "(?:current|[0-9a-f-]{36})";
const SCOPE = new RegExp(`^/projects/(${PROJECT_ID})(/[^#]*)$`);
const PROJECT_ENTRY = new RegExp(`^/api/projects/(${PROJECT_ID})$`);
const LOOPBACK = "127.0.0.1";
const HOP_HEADERS = ["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"];

function inside(root: string, directory: string): boolean {
  const rel = relative(root, directory);
  return rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
}

export function projectDirectory(root: string, candidate: string): string {
  if (!isAbsolute(candidate)) throw new Error("Enter an absolute project folder path.");
  const directory = realpathSync(candidate);
  if (directory === root || !inside(root, directory) || !statSync(directory).isDirectory()) {
    throw new Error("Choose a folder inside the configured projects root.");
  }
  return directory;
}

export function projectHome(root: string, workspace: string): string {
  const parent = dirname(workspace);
  return inside(root, parent) ? parent : root;
}

export function resolveProjectInput(root: string, home: string, input: string): string {
  if (isAbsolute(input)) return projectDirectory(root, input);
  if (!input || input === "." || input === ".." || /[/\\:\x00]/.test(input)) {
    throw new Error("Enter a folder name or choose a folder.");
  }
  try {
    return projectDirectory(root, join(home, input));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error("That folder name was not found. Choose a folder to browse.");
    }
    throw error;
  }
}

export async function listProjectFolders(root: string, candidate: string) {
  if (!isAbsolute(candidate) || candidate.includes("\0")) throw new Error("Choose an existing project folder.");
  const directory = await realpath(candidate);
  if (!inside(root, directory) || !(await stat(directory)).isDirectory()) {
    throw new Error("Choose a folder inside the configured projects root.");
  }
  const entries = await readdir(directory, { withFileTypes: true });
  const folders = entries.filter(entry => entry.isDirectory() && !entry.name.startsWith("."))
    .map(entry => ({ name: entry.name, directory: join(directory, entry.name) }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return { directory, parent: directory === root ? null : dirname(directory), selectable: directory !== root, folders };
}

function forwardedHeaders(headers: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
  const safe = { ...headers };
  for (const key of [...HOP_HEADERS, ...(headers.connection ?? "").toLowerCase().split(",").map(key => key.trim())]) delete safe[key];
  return safe;
}

function json(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(data));
}

async function readProjectValue(req: IncomingMessage, field: "directory" | "name"): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += Buffer.byteLength(chunk);
    if (size > 16_384) throw new Error("Project folder path is too long.");
    chunks.push(Buffer.from(chunk));
  }
  const body: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  return body && typeof body === "object" ? (body as Record<string, unknown>)[field] : undefined;
}

export async function startProjectsServer(options: { cwd: string; port: number; projectsRoot: string }): Promise<void> {
  const access = loadWebAccessPolicy();
  const root = realpathSync(options.projectsRoot);
  if (!statSync(root).isDirectory()) throw new Error("The projects root must be a directory.");
  const macDesktop = process.platform === "darwin" && process.env.BURT_DESKTOP === "1" && access.origin === "https://burt.desktop";
  const emptyStart = macDesktop && process.env.BURT_PROJECTLESS_START === "1";
  const primary: Project = { id: "current", directory: realpathSync(options.cwd), removed: emptyStart || undefined };
  const home = emptyStart && inside(root, homedir()) ? homedir() : projectHome(root, primary.directory);
  const requestedDataDir = resolve(defaultDataDir());
  mkdirSync(requestedDataDir, { recursive: true, mode: 0o700 });
  const dataDir = realpathSync(requestedDataDir);
  const registry = join(dataDir, "projects.json");
  const projects = new Map([[primary.id, primary]]);
  try {
    const saved: { primary: string; primaryRemoved?: boolean; primaryName?: string; projects: Project[] } = JSON.parse(readFileSync(registry, "utf8"));
    if (saved.primary !== primary.directory || !Array.isArray(saved.projects)) throw new Error("The project registry belongs to a different starting folder.");
    projects.set(primary.id, { ...primary, name: displayName(saved.primaryName), removed: primary.removed || saved.primaryRemoved === true });
    for (const project of saved.projects) {
      if (!project || !/^[0-9a-f-]{36}$/.test(project.id) || typeof project.directory !== "string") throw new Error("Invalid project registry.");
      if ([...projects.values()].some(current => current.id === project.id || current.directory === project.directory)) throw new Error("Duplicate project registry entry.");
      projects.set(project.id, project);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const workers = new Map<string, Worker>();
  const localAgents = macDesktop ? localAgentRoutes(dataDir) : null;
  const codex = macDesktop
    ? codexDesktopRoutes(dataDir, id => {
      const project = projects.get(id);
      if (!project) return undefined;
      return realpathSync(project.directory) === project.directory && statSync(project.directory).isDirectory() ? project.directory : undefined;
    }) : null;
  const unavailable = new Set<string>();
  const clients = new Map<ServerResponse, string>();
  const listing = () => [...projects.values()].filter(project => !project.removed).map(project => {
    const worker = workers.get(project.id);
    return {
      id: project.id,
      name: displayName(project.name) ?? (basename(project.directory) || project.directory),
      directory: project.directory,
      state: unavailable.has(project.id) || worker?.activity === null ? "unavailable" : worker && !worker.activity ? "starting" : "ready",
      activity: worker?.activity ?? null,
      chatVersion: worker?.chatVersion ?? null,
    };
  });
  const projectsSnapshot = () => ({ projects: listing(), codex: Boolean(codex), localAgents: Boolean(localAgents) });
  const snapshotEvent = () => `data: ${JSON.stringify(projectsSnapshot())}\n\n`;
  function broadcast() {
    if (!clients.size) return;
    const message = snapshotEvent();
    for (const [client, last] of clients) {
      if (message === last) continue;
      if (client.writableLength > 256 * 1024) client.end();
      else { client.write(message); clients.set(client, message); }
    }
  }

  // Keep registrations and their IDs so adding the folder again restores its Burt data.
  // Only the registry is written. The workspace and any already open worker stay intact.
  function saveProject(project: Project) {
    const next = new Map(projects).set(project.id, project);
    const temporary = `${registry}.${randomUUID()}.tmp`;
    try {
      const rootProject = next.get(primary.id)!;
      const saved = { primary: primary.directory, primaryRemoved: rootProject.removed || undefined, primaryName: rootProject.name,
        projects: [...next.values()].slice(1) };
      writeFileSync(temporary, JSON.stringify(saved), { flag: "wx", mode: 0o600 });
      renameSync(temporary, registry);
    } catch {
      rmSync(temporary, { force: true });
      return false;
    }
    projects.set(project.id, project);
    broadcast();
    return true;
  }

  function start(project: Project): Worker {
    const existing = workers.get(project.id);
    if (existing) return existing;
    if (project.id !== primary.id && projectDirectory(root, project.directory) !== project.directory) throw new Error("Project folder has moved.");
    const workspaceData = project.id === primary.id ? dataDir : join(dataDir, "projects", project.id);
    mkdirSync(workspaceData, { recursive: true, mode: 0o700 });
    const password = randomBytes(32).toString("base64url");
    const passwordFile = join(workspaceData, `.project-password-${randomUUID()}`);
    writeFileSync(passwordFile, password, { mode: 0o600, flag: "wx" });
    const clearPassword = () => rmSync(passwordFile, { force: true });
    let child: ChildProcess;
    try {
      child = fork(resolve(process.argv[1]), ["web"], {
        cwd: project.directory,
        env: {
          ...process.env,
          BURT_PROJECT_WORKER: "1",
          BURT_MODEL_PROJECT_ID: project.id,
          BURT_SHARED_MODEL_DIR: dataDir,
          BURT_ADMIN_USER: "burt",
          BURT_ADMIN_PASSWORD_FILE: passwordFile,
          BURT_DATA_DIR: workspaceData,
        },
        execArgv: [],
        stdio: ["ignore", "ignore", "inherit", "ipc"],
      });
    } catch (error) {
      clearPassword();
      throw error;
    }

    let worker: Worker;
    const ready = new Promise<number>((resolvePort, reject) => {
      const timer = setTimeout(() => { child.kill(); fail(); }, 15_000);
      function fail() {
        clearTimeout(timer);
        clearPassword();
        if (workers.get(project.id) === worker) {
          workers.delete(project.id);
          unavailable.add(project.id);
          broadcast();
        }
        reject(new Error("Project could not start."));
      }
      child.on("message", (raw: WorkerMessage) => {
        if (raw.type === "ready" && Number.isInteger(raw.port) && raw.port! > 0 && raw.port! < 65536) {
          clearTimeout(timer);
          clearPassword();
          worker.activity = raw.activity ?? null;
          worker.chatVersion = raw.chatVersion;
          broadcast();
          resolvePort(raw.port!);
        } else if (raw.type === "activity") {
          worker.activity = raw.activity ?? null;
          worker.chatVersion = raw.chatVersion;
          broadcast();
        }
      });
      child.once("error", fail);
      child.once("exit", fail);
    });
    worker = { child, ready, authorization: "Basic " + Buffer.from(`burt:${password}`).toString("base64") };
    workers.set(project.id, worker);
    unavailable.delete(project.id);
    broadcast();
    return worker;
  }

  function route(target: string) {
    const scoped = SCOPE.exec(target);
    if (scoped) return { project: projects.get(scoped[1]), target: scoped[2], scoped: true };
    if (target.startsWith("/projects/")) return { project: undefined, target, scoped: true };
    return { project: primary, target: target === "/" || target.startsWith("/?") ? "/projects.html" : target, scoped: false };
  }

  const server = http.createServer(async (req, res) => {
    const target = req.url ?? "/";
    if (!target.startsWith("/") || target.startsWith("//") || target.includes("#")) return res.writeHead(400).end();
    if (target === "/healthz" && (req.method === "GET" || req.method === "HEAD")) return res.writeHead(200).end("ok");
    const destination = route(target);
    const hook = req.method === "POST" && destination.target === "/api/hooks/github";
    if (!hook) {
      const denied = access.authorize(req);
      if (denied !== null) {
        return res.writeHead(denied, denied === 401 ? { "WWW-Authenticate": AUTH_CHALLENGE } : {}).end();
      }
    } else {
      // Preserve the worker's requirement for one copy of each signed delivery header.
      for (const header of ["x-hub-signature-256", "x-github-event", "x-github-delivery"]) {
        if (req.headersDistinct[header]?.length !== 1) return res.writeHead(400).end();
      }
    }

    if (destination.target.startsWith("/api/local-agents/")) {
      if (!localAgents || destination.scoped) return res.writeHead(404).end();
      return localAgents.handle(req, res, new URL(target, access.origin));
    }
    if (destination.target.startsWith("/api/codex/")) {
      if (!codex) return res.writeHead(404).end();
      return codex.handle(req, res, new URL(destination.target, access.origin));
    }

    if (target === "/api/projects/stream" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no" });
      const message = snapshotEvent();
      clients.set(res, message);
      res.write(message);
      const ping = setInterval(() => res.write(": ping\n\n"), 20_000);
      res.once("close", () => { clearInterval(ping); clients.delete(res); });
      return;
    }
    if (target === "/api/projects/folders" || target.startsWith("/api/projects/folders?")) {
      if (req.method !== "GET") return res.writeHead(405).end();
      try {
        const query = new URL(target, "http://localhost").searchParams;
        return json(res, 200, await listProjectFolders(root, query.get("directory") ?? home));
      } catch (error) {
        const message = error instanceof Error && (error as NodeJS.ErrnoException).code === undefined
          ? error.message : "Project folder is unavailable.";
        return json(res, 400, { error: message });
      }
    }
    if (target === "/api/projects") {
      if (req.method === "GET") return json(res, 200, projectsSnapshot());
      if (req.method !== "POST") return res.writeHead(405).end();
      let directory: string;
      try {
        const input = await readProjectValue(req, "directory");
        if (typeof input !== "string" || !input.trim() || input.includes("\0")) throw new Error("Enter a folder name or choose a folder.");
        directory = resolveProjectInput(root, home, input.trim());
      }
      catch (error) {
        const message = error instanceof Error && (error as NodeJS.ErrnoException).code === undefined && !(error instanceof SyntaxError)
          ? error.message : "Project folder is unavailable.";
        return json(res, 400, { error: message });
      }
      if (emptyStart && directory === primary.directory) return json(res, 400, { error: "Choose a project folder outside Burt’s app data." });
      const existing = [...projects.values()].find(project => project.directory === directory);
      if (existing && !existing.removed) return json(res, 200, { id: existing.id });
      const project = { ...existing, id: existing?.id ?? randomUUID(), directory, removed: undefined };
      if (!saveProject(project)) return json(res, 500, { error: "Could not save the project list." });
      return json(res, existing ? 200 : 201, { id: project.id });
    }
    const entry = PROJECT_ENTRY.exec(target);
    if (entry) {
      if (req.method === "PATCH") {
        let name;
        try { name = displayName(await readProjectValue(req, "name")); } catch { /* Invalid input. */ }
        if (!name) return json(res, 400, { error: "Invalid project name." });
        const project = projects.get(entry[1]);
        if (!project || project.removed) return res.writeHead(404).end();
        if (!saveProject({ ...project, name })) return json(res, 500, { error: "Could not save the project name." });
        return json(res, 200, { name });
      }
      if (req.method !== "DELETE") return res.writeHead(405).end();
      const project = projects.get(entry[1]);
      if (!project) return res.writeHead(404).end();
      if (!project.removed && !saveProject({ ...project, removed: true })) {
        return json(res, 500, { error: "Could not save the project list." });
      }
      return res.writeHead(204).end();
    }

    if (!destination.project) return res.writeHead(404).end();
    try {
      const worker = start(destination.project);
      const port = await worker.ready;
      if (res.destroyed) return;
      const headers = forwardedHeaders(req.headers);
      headers.host = `${LOOPBACK}:${port}`;
      if (hook) delete headers.authorization;
      else headers.authorization = worker.authorization;
      const upstream = http.request({ host: LOOPBACK, port, path: destination.target, method: req.method, headers }, response => {
        const headers = forwardedHeaders(response.headers);
        if (destination.scoped && (destination.target === "/" || destination.target === "/index.html") && response.statusCode === 200) {
          headers["x-frame-options"] = "SAMEORIGIN";
          headers["content-security-policy"] = "frame-ancestors 'self'";
        }
        res.writeHead(response.statusCode ?? 502, headers);
        pipeline(response, res, () => {});
      });
      upstream.on("error", () => {
        if (!res.headersSent) json(res, 502, { error: "Project is unavailable." });
        else res.destroy();
      });
      res.once("close", () => upstream.destroy());
      req.pipe(upstream);
    } catch {
      unavailable.add(destination.project.id);
      broadcast();
      if (!res.destroyed) json(res, 503, { error: "Project is unavailable." });
    }
  });

  server.on("upgrade", async (req, socket, head) => {
    const denied = access.authorize(req, true);
    if (denied !== null) {
      socket.end(`HTTP/1.1 ${denied} ${denied === 401 ? "Unauthorized" : "Forbidden"}\r\nConnection: close\r\nContent-Length: 0\r\n${denied === 401 ? `WWW-Authenticate: ${AUTH_CHALLENGE}\r\n` : ""}\r\n`);
      return;
    }
    const { project, target } = route(req.url ?? "/");
    if (!project || target.split("?")[0] !== "/terminal" || req.headers.upgrade?.toLowerCase() !== "websocket") {
      socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    socket.on("error", () => socket.destroy());
    try {
      const worker = start(project);
      const port = await worker.ready;
      if (socket.destroyed) return;
      const headers = forwardedHeaders(req.headers);
      const upstream = http.request({
        host: LOOPBACK, port, path: target,
        headers: { ...headers, host: `${LOOPBACK}:${port}`, authorization: worker.authorization, connection: "Upgrade", upgrade: "websocket" },
      });
      upstream.on("upgrade", (response, tunnel, buffered) => {
        let handshake = "HTTP/1.1 101 Switching Protocols\r\n";
        for (let i = 0; i < response.rawHeaders.length; i += 2) handshake += `${response.rawHeaders[i]}: ${response.rawHeaders[i + 1]}\r\n`;
        socket.write(handshake + "\r\n");
        if (buffered.length) socket.write(buffered);
        if (head.length) tunnel.write(head);
        tunnel.pipe(socket).pipe(tunnel);
        socket.once("close", () => tunnel.destroy());
        tunnel.once("close", () => socket.destroy());
        tunnel.on("error", () => tunnel.destroy());
      });
      upstream.on("response", response => { response.resume(); socket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"); });
      upstream.on("error", () => socket.destroy());
      socket.once("close", () => upstream.destroy());
      upstream.end();
    } catch { socket.destroy(); }
  });

  await new Promise<void>((listen, reject) => {
    server.once("error", reject);
    server.listen(options.port, LOOPBACK, listen);
  });
  for (const name of ["SIGINT", "SIGTERM"] as const) process.once(name, () => {
    codex?.close();
    localAgents?.close();
    for (const worker of workers.values()) worker.child.kill();
    for (const client of clients.keys()) client.end();
    server.closeAllConnections();
    server.close(() => process.exit(0));
  });
  console.log(`Burt projects → http://${LOOPBACK}:${options.port}`);
}
