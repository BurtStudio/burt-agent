/**
 * Chat session persistence for the web UI.
 *
 * Uses Node's built-in SQLite (`node:sqlite`, no extra dependency). If the database
 * cannot be opened — older runtime, read-only home, bad permissions — the server keeps
 * working with an in-memory store and says so at startup instead of failing.
 */

import { chmodSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Message } from "../core/types.js";

export interface SessionStore {
  /** True when sessions survive a restart. */
  readonly persistent: boolean;
  /** Where sessions are kept, or why they are not persisted. */
  readonly location: string;
  load(sessionId: string): Message[];
  save(sessionId: string, messages: Message[]): void;
  /** Non-empty sessions, newest first, with a title taken from the first user message. */
  list(limit?: number): SessionSummaryRow[];
  close(): void;
}

export interface SessionSummaryRow { id: string; title: string; updatedAt: number; messages: number }

const COMPACTED_PREFIX = "[Summary of the earlier conversation]";
/** First real user text of a conversation, trimmed for a one-line list entry. */
export function sessionTitle(messages: Message[]): string {
  for (const m of messages) {
    if (m.role !== "user") continue;
    const text = typeof m.content === "string" ? m.content
      : Array.isArray(m.content) ? m.content.map(b => (b as { type?: string; text?: string }).type === "text" ? (b as { text?: string }).text ?? "" : "").join(" ") : "";
    const line = text.replace(/\s+/g, " ").trim();
    if (line && !line.startsWith(COMPACTED_PREFIX)) return line.length > 80 ? line.slice(0, 79) + "…" : line;
  }
  return "";
}
const clampLimit = (limit = 50) => Math.max(1, Math.min(200, Math.floor(limit) || 50));

const SCHEMA_VERSION = 1;
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export function isValidSessionId(id: string): boolean {
  return SESSION_ID_RE.test(id);
}

export function defaultDataDir(): string {
  const fromEnv = process.env.BURT_DATA_DIR;
  if (fromEnv && fromEnv.trim()) return fromEnv;
  return join(homedir(), ".local", "share", "burt");
}

class MemorySessionStore implements SessionStore {
  readonly persistent = false;
  private readonly sessions = new Map<string, { messages: Message[]; updatedAt: number }>();
  constructor(readonly location: string) {}
  load(sessionId: string): Message[] {
    return structuredClone(this.sessions.get(sessionId)?.messages ?? []);
  }
  save(sessionId: string, messages: Message[]): void {
    this.sessions.set(sessionId, { messages: structuredClone(messages), updatedAt: Date.now() });
  }
  list(limit?: number): SessionSummaryRow[] {
    return [...this.sessions.entries()].filter(([, s]) => s.messages.length)
      .sort((a, b) => b[1].updatedAt - a[1].updatedAt).slice(0, clampLimit(limit))
      .map(([id, s]) => ({ id, title: sessionTitle(s.messages), updatedAt: s.updatedAt, messages: s.messages.length }));
  }
  close(): void {
    this.sessions.clear();
  }
}

interface Statement {
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}
interface Database {
  exec(sql: string): void;
  prepare(sql: string): Statement;
  close(): void;
}

class SqliteSessionStore implements SessionStore {
  readonly persistent = true;
  private readonly upsert: Statement;
  private readonly select: Statement;
  private readonly recent: Statement;

  constructor(private readonly db: Database, readonly location: string) {
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)");
    const row = db.prepare("SELECT version FROM schema_version LIMIT 1").get() as
      | { version: number }
      | undefined;
    if (!row) {
      db.exec(
        "CREATE TABLE IF NOT EXISTS sessions (" +
          "id TEXT PRIMARY KEY, messages TEXT NOT NULL, updated_at INTEGER NOT NULL)",
      );
      db.prepare("INSERT INTO schema_version (version) VALUES (?)").run(SCHEMA_VERSION);
    } else if (row.version > SCHEMA_VERSION) {
      throw new Error(
        `Session database schema v${row.version} is newer than this Burt build (v${SCHEMA_VERSION}).`,
      );
    }
    this.upsert = db.prepare(
      "INSERT INTO sessions (id, messages, updated_at) VALUES (?, ?, ?) " +
        "ON CONFLICT(id) DO UPDATE SET messages = excluded.messages, updated_at = excluded.updated_at",
    );
    this.select = db.prepare("SELECT messages FROM sessions WHERE id = ?");
    this.recent = db.prepare("SELECT id, messages, updated_at FROM sessions WHERE messages != '[]' ORDER BY updated_at DESC LIMIT ?");
  }

  list(limit?: number): SessionSummaryRow[] {
    const rows = this.recent.all(clampLimit(limit)) as { id: string; messages: string; updated_at: number }[];
    return rows.flatMap(row => {
      try {
        const messages = JSON.parse(row.messages) as unknown;
        if (!Array.isArray(messages) || !messages.length) return [];
        return [{ id: row.id, title: sessionTitle(messages as Message[]), updatedAt: Number(row.updated_at), messages: messages.length }];
      } catch { return []; }
    });
  }

  load(sessionId: string): Message[] {
    const row = this.select.get(sessionId) as { messages: string } | undefined;
    if (!row) return [];
    try {
      const parsed = JSON.parse(row.messages) as unknown;
      return Array.isArray(parsed) ? (parsed as Message[]) : [];
    } catch {
      return [];
    }
  }

  save(sessionId: string, messages: Message[]): void {
    this.upsert.run(sessionId, JSON.stringify(messages), Date.now());
  }

  close(): void {
    this.db.close();
  }
}

/**
 * Open the session store under `dataDir` (created with 0700, database file 0600).
 * Never throws: falls back to memory and reports why in `location`.
 */
export async function openSessionStore(dataDir: string = defaultDataDir()): Promise<SessionStore> {
  try {
    // Resolved at runtime so the build does not depend on sqlite typings being present.
    const specifier = "node:sqlite";
    const { DatabaseSync } = (await import(specifier)) as {
      DatabaseSync: new (path: string) => Database;
    };
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const file = join(dataDir, "sessions.db");
    const db = new DatabaseSync(file);
    try {
      chmodSync(file, 0o600);
      return new SqliteSessionStore(db, file);
    } catch (e) {
      db.close();
      throw e;
    }
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    return new MemorySessionStore(`memory only (${reason})`);
  }
}
