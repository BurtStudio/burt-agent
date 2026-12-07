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
  saveExchange(source: string, sourceMessages: Message[], target: string, targetMessages: Message[]): void;
  delete(sessionId: string): void;
  isDeleted(sessionId: string): boolean;
  rename(sessionId: string, title: string): boolean;
  customTitle(sessionId: string): string | undefined;
  permissionMode(sessionId: string): ChatPermissionMode;
  setPermissionMode(sessionId: string, mode: ChatPermissionMode): void;
  /** Newest first, with automatic titles for unnamed chats. Null means all sessions. */
  list(limit?: number | null, includeEmpty?: boolean): SessionSummaryRow[];
  close(): void;
}

export interface SessionSummaryRow { id: string; title: string; updatedAt: number; messages: number }
export type ChatPermissionMode = "ask" | "auto";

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
  private readonly autoSessions = new Set<string>();
  private readonly deleted = new Set<string>();
  private readonly titles = new Map<string, string>();
  constructor(readonly location: string) {}
  load(sessionId: string): Message[] {
    return structuredClone(this.sessions.get(sessionId)?.messages ?? []);
  }
  save(sessionId: string, messages: Message[]): void {
    if (this.isDeleted(sessionId)) return;
    this.sessions.set(sessionId, { messages: structuredClone(messages), updatedAt: Date.now() });
  }
  saveExchange(source: string, sourceMessages: Message[], target: string, targetMessages: Message[]): void {
    if (this.isDeleted(source) || this.isDeleted(target)) throw new Error("Chat was deleted");
    this.save(source, sourceMessages);
    this.save(target, targetMessages);
  }
  delete(sessionId: string): void {
    this.deleted.add(sessionId);
    this.sessions.delete(sessionId);
    this.autoSessions.delete(sessionId);
    this.titles.delete(sessionId);
  }
  isDeleted(sessionId: string): boolean { return this.deleted.has(sessionId); }
  rename(sessionId: string, title: string): boolean {
    if (!this.sessions.has(sessionId)) return false;
    this.titles.set(sessionId, title);
    return true;
  }
  customTitle(sessionId: string): string | undefined { return this.titles.get(sessionId); }
  permissionMode(sessionId: string): ChatPermissionMode {
    return this.autoSessions.has(sessionId) ? "auto" : "ask";
  }
  setPermissionMode(sessionId: string, mode: ChatPermissionMode): void {
    if (this.isDeleted(sessionId)) return;
    if (mode === "auto") this.autoSessions.add(sessionId);
    else this.autoSessions.delete(sessionId);
  }
  list(limit?: number | null, includeEmpty = false): SessionSummaryRow[] {
    return [...this.sessions.entries()].filter(([, s]) => includeEmpty || s.messages.length)
      .sort((a, b) => b[1].updatedAt - a[1].updatedAt).slice(0, limit === null ? undefined : clampLimit(limit))
      .map(([id, s]) => ({ id, title: this.customTitle(id) ?? sessionTitle(s.messages), updatedAt: s.updatedAt, messages: s.messages.length }));
  }
  close(): void {
    this.sessions.clear();
    this.autoSessions.clear();
    this.deleted.clear();
    this.titles.clear();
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
  private readonly findAuto: Statement;
  private readonly enableAuto: Statement;
  private readonly disableAuto: Statement;
  private readonly remove: Statement;
  private readonly recordDeletion: Statement;
  private readonly findDeletion: Statement;
  private readonly renameChat: Statement;
  private readonly findTitle: Statement;
  private readonly removeTitle: Statement;
  private readonly summaries = new Map<string, SessionSummaryRow>();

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
    // A separate table remains compatible with older session readers and writers.
    db.exec("CREATE TABLE IF NOT EXISTS auto_chat_permissions (id TEXT PRIMARY KEY)");
    db.exec("CREATE TABLE IF NOT EXISTS deleted_chats (id TEXT PRIMARY KEY)");
    db.exec("CREATE TABLE IF NOT EXISTS chat_titles (id TEXT PRIMARY KEY, title TEXT NOT NULL)");
    this.findAuto = db.prepare("SELECT 1 FROM auto_chat_permissions WHERE id = ?");
    this.enableAuto = db.prepare("INSERT OR IGNORE INTO auto_chat_permissions (id) SELECT ? WHERE NOT EXISTS (SELECT 1 FROM deleted_chats WHERE id = ?)");
    this.disableAuto = db.prepare("DELETE FROM auto_chat_permissions WHERE id = ?");
    this.remove = db.prepare("DELETE FROM sessions WHERE id = ?");
    this.recordDeletion = db.prepare("INSERT OR IGNORE INTO deleted_chats (id) VALUES (?)");
    this.findDeletion = db.prepare("SELECT 1 FROM deleted_chats WHERE id = ?");
    this.renameChat = db.prepare("INSERT INTO chat_titles (id, title) SELECT id, ? FROM sessions WHERE id = ? " +
      "ON CONFLICT(id) DO UPDATE SET title = excluded.title");
    this.findTitle = db.prepare("SELECT title FROM chat_titles WHERE id = ?");
    this.removeTitle = db.prepare("DELETE FROM chat_titles WHERE id = ?");
    this.upsert = db.prepare(
      "INSERT INTO sessions (id, messages, updated_at) SELECT ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM deleted_chats WHERE id = ?) " +
        "ON CONFLICT(id) DO UPDATE SET messages = excluded.messages, updated_at = excluded.updated_at",
    );
    this.select = db.prepare("SELECT messages FROM sessions WHERE id = ?");
    this.recent = db.prepare("SELECT sessions.id, updated_at, chat_titles.title FROM sessions LEFT JOIN chat_titles ON sessions.id = chat_titles.id " +
      "WHERE (? OR messages != '[]') ORDER BY updated_at DESC, sessions.rowid DESC LIMIT ?");
  }

  list(limit?: number | null, includeEmpty = false): SessionSummaryRow[] {
    const rows = this.recent.all(Number(includeEmpty), limit === null ? -1 : clampLimit(limit)) as { id: string; updated_at: number; title: string | null }[];
    return rows.flatMap(row => {
      const updatedAt = Number(row.updated_at);
      const cached = this.summaries.get(row.id);
      if (cached?.updatedAt === updatedAt) return [{ ...cached, title: row.title ?? cached.title }];
      try {
        const stored = this.select.get(row.id) as { messages: string } | undefined;
        if (!stored) return [];
        const messages = JSON.parse(stored.messages) as unknown;
        if (!Array.isArray(messages) || (!includeEmpty && !messages.length)) return [];
        const summary = { id: row.id, title: sessionTitle(messages as Message[]), updatedAt, messages: messages.length };
        this.summaries.set(row.id, summary);
        return [{ ...summary, title: row.title ?? summary.title }];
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
    this.upsert.run(sessionId, JSON.stringify(messages), Date.now(), sessionId);
    this.summaries.delete(sessionId);
  }

  saveExchange(source: string, sourceMessages: Message[], target: string, targetMessages: Message[]): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (this.isDeleted(source) || this.isDeleted(target)) throw new Error("Chat was deleted");
      this.save(source, sourceMessages);
      this.save(target, targetMessages);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  delete(sessionId: string): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.recordDeletion.run(sessionId);
      this.remove.run(sessionId);
      this.disableAuto.run(sessionId);
      this.removeTitle.run(sessionId);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.summaries.delete(sessionId);
  }

  isDeleted(sessionId: string): boolean { return Boolean(this.findDeletion.get(sessionId)); }

  rename(sessionId: string, title: string): boolean {
    const result = this.renameChat.run(title, sessionId) as { changes: number | bigint };
    return Number(result.changes) > 0;
  }

  customTitle(sessionId: string): string | undefined {
    return (this.findTitle.get(sessionId) as { title: string } | undefined)?.title;
  }

  permissionMode(sessionId: string): ChatPermissionMode {
    return this.findAuto.get(sessionId) ? "auto" : "ask";
  }

  setPermissionMode(sessionId: string, mode: ChatPermissionMode): void {
    if (mode === "auto") this.enableAuto.run(sessionId, sessionId);
    else this.disableAuto.run(sessionId);
  }

  close(): void {
    this.summaries.clear();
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
