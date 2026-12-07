import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { askLocalAgent, connectionState, loadLocalConnections, LocalAgentError, type LocalAgent } from "./local-agent-connections.js";
import { readLocalSchedules } from "./local-schedules.js";
import { localAgentSetup, saveLocalAgent } from "./local-agent-setup.js";

const AGENTS = ["openclaw", "hermes"] as const;
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const CHAT = new RegExp(`^/api/local-agents/chats/(${UUID})(?:/(turns|stop))?$`);
const TURN = new RegExp(`^${UUID}$`);
const STATUS: Record<string, number> = {
  LOCAL_BAD_REQUEST: 400, LOCAL_MISSING: 404, LOCAL_BUSY: 409, LOCAL_FULL: 409,
  LOCAL_AUTHENTICATION: 403, LOCAL_AGENT_FAILED: 502, LOCAL_UNAVAILABLE: 503,
  LOCAL_OUTPUT_LIMIT: 502, LOCAL_TIMEOUT: 504, LOCAL_STOPPED: 409,
};

type Chat = { id: string; agent: LocalAgent; title: string; status: string; updatedAt: number; error: string | null };
type Message = { role: "user" | "assistant"; text: string; time: number };
type Active = { controller: AbortController; draft: string };
const fail = (code: string): never => { throw new LocalAgentError(code); };

async function body(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const part of req) {
    const chunk = Buffer.from(part);
    size += chunk.length;
    if (size > 64_000) return fail("LOCAL_BAD_REQUEST");
    chunks.push(chunk);
  }
  try {
    const data: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (data && typeof data === "object" && !Array.isArray(data)) return data as Record<string, unknown>;
  } catch { /* Handled by the request error below. */ }
  return fail("LOCAL_BAD_REQUEST");
}

function json(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(data));
}

export function localAgentRoutes(dataDir: string) {
  const cwd = join(dataDir, "local-agents");
  const active = new Map<string, Active>();
  let closed = false;
  let db: DatabaseSync | undefined;

  function database() {
    if (closed) return fail("LOCAL_UNAVAILABLE");
    if (db) return db;
    mkdirSync(cwd, { recursive: true, mode: 0o700 });
    // Keep the node: prefix intact in the packaged build. SQLite has no bare module alias.
    const sqlite = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite") | undefined;
    if (!sqlite) return fail("LOCAL_UNAVAILABLE");
    const opened = new sqlite.DatabaseSync(join(cwd, "chats.db"));
    try {
      opened.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA foreign_keys = ON;
        CREATE TABLE IF NOT EXISTS local_chat (
          id TEXT PRIMARY KEY, agent TEXT NOT NULL, title TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'idle', updatedAt INTEGER NOT NULL, error TEXT
        );
        CREATE TABLE IF NOT EXISTS local_message (
          seq INTEGER PRIMARY KEY, chat TEXT NOT NULL REFERENCES local_chat(id),
          turn TEXT NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL, time INTEGER NOT NULL,
          UNIQUE(chat, turn, role)
        );
        UPDATE local_chat SET status = 'stopped' WHERE status = 'running';
      `);
      return db = opened;
    } catch (error) { opened.close(); throw error; }
  }
  const getChat = (id: string) => database().prepare("SELECT * FROM local_chat WHERE id = ?").get(id) as Chat | undefined;

  function transact(write: (store: DatabaseSync) => void) {
    const store = database();
    store.exec("BEGIN IMMEDIATE");
    try { write(store); store.exec("COMMIT"); }
    catch (error) { store.exec("ROLLBACK"); throw error; }
  }

  async function run(chat: Chat, turn: string, text: string, current: Active) {
    let status = "done", error: string | null = null;
    try {
      const config = await loadLocalConnections(dataDir);
      current.draft = await askLocalAgent(chat.agent, config, dataDir, cwd, chat.id, text, current.controller.signal,
        (partial) => { current.draft = partial; });
    } catch (cause) {
      status = current.controller.signal.aborted ? "stopped" : "failed";
      if (status === "failed") error = cause instanceof LocalAgentError ? cause.code : "LOCAL_UNAVAILABLE";
    }
    try {
      if (closed) return;
      const time = Date.now();
      transact(store => {
        if (current.draft.trim()) store.prepare("INSERT INTO local_message (chat, turn, role, text, time) VALUES (?, ?, 'assistant', ?, ?)")
          .run(chat.id, turn, current.draft, time);
        store.prepare("UPDATE local_chat SET status = ?, error = ?, updatedAt = ? WHERE id = ?").run(status, error, time, chat.id);
      });
    } catch {
      if (!closed) database().prepare("UPDATE local_chat SET status = 'failed', error = 'LOCAL_UNAVAILABLE' WHERE id = ?").run(chat.id);
    } finally { active.delete(chat.id); }
  }

  let cachedConnections: { time: number; result: Promise<{ agent: LocalAgent; state: string }[]> } | undefined;
  let saving = Promise.resolve();
  async function connections(refresh: boolean) {
    if (refresh || !cachedConnections || Date.now() - cachedConnections.time > 15_000) {
      const result = loadLocalConnections(dataDir).then(config => Promise.all(AGENTS.map(async agent => ({
        agent, state: await connectionState(agent, config, dataDir),
      }))));
      cachedConnections = { time: Date.now(), result };
    }
    return cachedConnections.result;
  }

  return {
    get activeCount() { return active.size; },
    close() {
      closed = true;
      for (const entry of active.values()) entry.controller.abort();
      db?.close();
    },
    async handle(req: IncomingMessage, res: ServerResponse, url: URL) {
      const path = url.pathname;
      try {
        if (path === "/api/local-agents/setup" && req.method === "GET") return json(res, 200, await localAgentSetup(dataDir));
        if (path === "/api/local-agents/setup" && req.method === "POST") {
          const input = await body(req);
          if (input.agent !== "openclaw" && input.agent !== "hermes") return fail("LOCAL_BAD_REQUEST");
          const agent = input.agent;
          const writing = saving.then(() => saveLocalAgent(dataDir, agent, input));
          saving = writing.then(() => {}, () => {});
          const result = await writing;
          cachedConnections = undefined;
          return json(res, 200, result);
        }
        if (path === "/api/local-agents/connections" && req.method === "GET") {
          return json(res, 200, await connections(url.searchParams.get("refresh") === "1"));
        }
        if (path === "/api/local-agents/schedules" && req.method === "GET") {
          return json(res, 200, await readLocalSchedules(await loadLocalConnections(dataDir), dataDir));
        }
        if (path === "/api/local-agents/chats") {
          if (req.method === "GET") {
            return json(res, 200, database().prepare("SELECT * FROM local_chat ORDER BY updatedAt DESC LIMIT 200").all());
          }
          if (req.method !== "POST") return res.writeHead(405).end();
          const { agent } = await body(req);
          if (!AGENTS.includes(agent as LocalAgent)) return fail("LOCAL_BAD_REQUEST");
          const id = randomUUID();
          database().prepare("INSERT INTO local_chat (id, agent, updatedAt) VALUES (?, ?, ?)").run(id, agent as LocalAgent, Date.now());
          return json(res, 201, getChat(id));
        }

        const match = CHAT.exec(path);
        if (!match) return res.writeHead(404).end();
        const [, id, action] = match;
        const chat = getChat(id);
        if (!chat) return fail("LOCAL_MISSING");
        if (!action && req.method === "GET") {
          const messages = database().prepare(`
            SELECT role, text, time FROM (SELECT seq, role, text, time FROM local_message WHERE chat = ? ORDER BY seq DESC LIMIT 100) ORDER BY seq
          `).all(id) as Message[];
          const draft = active.get(id)?.draft;
          return json(res, 200, { ...chat, messages, draft });
        }
        if (req.method !== "POST" || !action) return res.writeHead(405).end();
        if (action === "stop") {
          active.get(id)?.controller.abort();
          return json(res, 200, {});
        }
        const { text, turn } = await body(req);
        if (typeof text !== "string" || !text.trim() || text.length > 16_000 ||
            typeof turn !== "string" || !TURN.test(turn)) return fail("LOCAL_BAD_REQUEST");
        if (database().prepare("SELECT 1 FROM local_message WHERE chat = ? AND turn = ? AND role = 'user'").get(id, turn)) {
          return json(res, 202, getChat(id));
        }
        if (active.has(id)) return fail("LOCAL_BUSY");
        if (active.size >= 4) return fail("LOCAL_FULL");
        const time = Date.now();
        const title = Array.from(text.trim().replace(/\s+/g, " ")).slice(0, 72).join("");
        transact(store => {
          store.prepare("INSERT INTO local_message (chat, turn, role, text, time) VALUES (?, ?, 'user', ?, ?)").run(id, turn, text.trim(), time);
          store.prepare("UPDATE local_chat SET title = CASE WHEN title = '' THEN ? ELSE title END, status = 'running', error = NULL, updatedAt = ? WHERE id = ?")
            .run(title, time, id);
        });
        const current = { controller: new AbortController(), draft: "" };
        active.set(id, current);
        void run(chat, turn, text.trim(), current).catch(() => {});
        return json(res, 202, getChat(id));
      } catch (error) {
        if (res.destroyed) return;
        const code = error instanceof LocalAgentError && Object.hasOwn(STATUS, error.code) ? error.code : "LOCAL_UNAVAILABLE";
        return json(res, STATUS[code], { error: code });
      }
    },
  };
}
