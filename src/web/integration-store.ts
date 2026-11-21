/** Persistent local integration state. No GitHub token or outbound delivery capability. */
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { SecretBox } from "./provider-store.js";
import { canonicalGitHubRepository } from "./platform/github-webhook.js";

export class IntegrationError extends Error {
  constructor(message: string) { super(message); this.name = "IntegrationError"; }
}
export interface DraftInput { groupId: string; runId: string; repository: string; number: number; subject: "issue" | "pr"; text: string }
export interface Draft extends DraftInput { id: string; status: "draft" | "approved" | "rejected"; createdAt: number; updatedAt: number }
export interface ChannelMessageInput { groupId: string; runId?: string; senderId: string; kind: "user" | "agent" | "approval" | "system"; text: string; requestId?: string }
export interface ChannelMessage extends ChannelMessageInput { seq: number; createdAt: number }
export interface ChannelMessagePage { messages: ChannelMessage[]; nextAfter: number; hasMore: boolean; hasOlder: boolean }
interface Statement { run(...values: unknown[]): { changes?: number | bigint; lastInsertRowid?: number | bigint }; get(...values: unknown[]): unknown; all(...values: unknown[]): unknown[] }
interface Database { exec(sql: string): void; prepare(sql: string): Statement; close(): void }
const SECRET_CONTEXT = "burt:integrations:github-webhook:v1";
export const DELIVERY_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_DELIVERIES = 10_000, PAGE = 100;
const id = (value: unknown, name: string, max = 100): string => {
  if (typeof value !== "string" || !value.trim() || value.length > max || /[\x00-\x1f\x7f]/.test(value)) throw new IntegrationError(`Invalid ${name}`);
  return value;
};
const text = (value: unknown, name: string, max: number): string => {
  if (typeof value !== "string" || !value.trim() || value.length > max || value.includes("\0")) throw new IntegrationError(`Invalid ${name}`);
  return value;
};
const optionalId = (value: unknown, name: string): string | undefined => value === undefined ? undefined : id(value, name);

export class IntegrationStore {
  #db: Database;
  #secrets: SecretBox;
  #closed = false;
  private constructor(db: Database, secrets: SecretBox) { this.#db = db; this.#secrets = secrets; }

  static async open(dataDir: string, env: NodeJS.ProcessEnv = process.env): Promise<IntegrationStore> {
    let db: Database | undefined;
    try {
      const specifier = "node:sqlite";
      const { DatabaseSync } = await import(specifier) as { DatabaseSync: new(path: string) => Database };
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      const file = join(dataDir, "integrations.db");
      if (existsSync(file)) { const info = lstatSync(file); if (!info.isFile() || info.isSymbolicLink()) throw new Error(); }
      const secrets = SecretBox.open(dataDir, env);
      db = new DatabaseSync(file); chmodSync(file, 0o600);
      db.exec("PRAGMA journal_mode = WAL");
      db.exec(`
        CREATE TABLE IF NOT EXISTS integration_secrets (id TEXT PRIMARY KEY, sealed TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS github_deliveries (delivery_id TEXT PRIMARY KEY, digest TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS github_deliveries_age ON github_deliveries(created_at);
        CREATE TABLE IF NOT EXISTS comment_drafts (id TEXT PRIMARY KEY, group_id TEXT NOT NULL, run_id TEXT NOT NULL, repository TEXT NOT NULL, number INTEGER NOT NULL, subject TEXT NOT NULL, text TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS comment_drafts_status ON comment_drafts(status, created_at);
        CREATE TABLE IF NOT EXISTS channel_messages (seq INTEGER PRIMARY KEY AUTOINCREMENT, group_id TEXT NOT NULL, run_id TEXT, sender_id TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, request_id TEXT, created_at INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS channel_messages_group ON channel_messages(group_id, seq);
      `);
      return new IntegrationStore(db, secrets);
    } catch {
      try { db?.close(); } catch { /* Do not expose underlying paths or input. */ }
      throw new IntegrationError("Integration storage is unavailable");
    }
  }
  private ready(): void { if (this.#closed) throw new IntegrationError("Integration storage is closed"); }
  private guarded<T>(operation: () => T): T {
    this.ready();
    try { return operation(); } catch (error) { if (error instanceof IntegrationError) throw error; throw new IntegrationError("Integration storage operation failed"); }
  }

  githubView(): { secretConfigured: boolean; tokenConfigured: false } {
    try { return { secretConfigured: !!this.githubSecret(), tokenConfigured: false }; }
    catch { return { secretConfigured: false, tokenConfigured: false }; }
  }
  setGithubSecret(value: string | null | undefined): void {
    this.ready(); if (value === undefined) return;
    if (value !== null && (typeof value !== "string" || Buffer.byteLength(value) < 16 || Buffer.byteLength(value) > 4096 || /[\x00-\x1f\x7f]/.test(value))) throw new IntegrationError("Webhook secret must contain 16 to 4096 bytes without control characters");
    this.guarded(() => {
      if (value === null) this.#db.prepare("DELETE FROM integration_secrets WHERE id = 'github-webhook'").run();
      else this.#db.prepare("INSERT INTO integration_secrets (id, sealed) VALUES ('github-webhook', ?) ON CONFLICT(id) DO UPDATE SET sealed = excluded.sealed").run(this.#secrets.seal(value, SECRET_CONTEXT));
    });
  }
  githubSecret(): string {
    return this.guarded(() => {
      const row = this.#db.prepare("SELECT sealed FROM integration_secrets WHERE id = 'github-webhook'").get() as { sealed: unknown } | undefined;
      if (!row) return "";
      try {
        if (typeof row.sealed !== "string" || row.sealed.length > 8192) throw new Error();
        const value = this.#secrets.open(row.sealed, SECRET_CONTEXT);
        if (Buffer.byteLength(value) < 16 || Buffer.byteLength(value) > 4096 || /[\x00-\x1f\x7f]/.test(value)) throw new Error();
        return value;
      } catch { throw new IntegrationError("Stored webhook secret is unavailable"); }
    });
  }

  hasDelivery(deliveryId: string, digest: string): boolean {
    return this.guarded(() => !!this.#db.prepare("SELECT 1 FROM github_deliveries WHERE (delivery_id = ? OR digest = ?) AND created_at > ? LIMIT 1").get(deliveryId, digest.toLowerCase(), Date.now() - DELIVERY_RETENTION_MS));
  }
  claimDelivery(deliveryId: string, digest: string): boolean {
    this.ready();
    if (typeof deliveryId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(deliveryId) || typeof digest !== "string" || !/^[a-fA-F0-9]{64}$/.test(digest)) throw new IntegrationError("Invalid webhook delivery identity");
    return this.guarded(() => {
      this.#db.exec("BEGIN IMMEDIATE");
      try {
        const now = Date.now(), hash = digest.toLowerCase();
        this.#db.prepare("DELETE FROM github_deliveries WHERE created_at <= ?").run(now - DELIVERY_RETENTION_MS);
        const duplicate = this.#db.prepare("SELECT 1 AS found FROM github_deliveries WHERE delivery_id = ? OR digest = ? LIMIT 1").get(deliveryId, hash);
        if (duplicate) { this.#db.exec("COMMIT"); return false; }
        const count = this.#db.prepare("SELECT COUNT(*) AS n FROM github_deliveries").get() as { n: number };
        if (Number(count.n) >= MAX_DELIVERIES) throw new IntegrationError("Webhook delivery capacity reached; try again after retained records expire");
        const changed = this.#db.prepare("INSERT OR IGNORE INTO github_deliveries (delivery_id, digest, created_at) VALUES (?, ?, ?)").run(deliveryId, hash, now);
        this.#db.exec("COMMIT"); return Number(changed.changes) === 1;
      } catch (error) { try { this.#db.exec("ROLLBACK"); } catch { /* preserve the safe outer error */ } throw error; }
    });
  }

  addDraft(input: DraftInput): Draft {
    const groupId = id(input.groupId, "group identifier"), runId = id(input.runId, "run identifier"), repository = canonicalGitHubRepository(input.repository);
    if (!repository || !Number.isSafeInteger(input.number) || input.number < 1 || !["issue", "pr"].includes(input.subject)) throw new IntegrationError("Invalid comment draft target");
    const content = text(input.text, "comment draft text", 20_000), now = Date.now();
    const draft: Draft = { id: randomUUID(), groupId, runId, repository, number: input.number, subject: input.subject, text: content, status: "draft", createdAt: now, updatedAt: now };
    return this.guarded(() => {
      this.#db.prepare("INSERT INTO comment_drafts (id, group_id, run_id, repository, number, subject, text, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(draft.id, groupId, runId, repository, draft.number, draft.subject, content, draft.status, now, now);
      return draft;
    });
  }
  private draftRow(row: Record<string, unknown>): Draft {
    return { id: String(row.id), groupId: String(row.group_id), runId: String(row.run_id), repository: String(row.repository), number: Number(row.number), subject: row.subject as Draft["subject"], text: String(row.text), status: row.status as Draft["status"], createdAt: Number(row.created_at), updatedAt: Number(row.updated_at) };
  }
  listDrafts(): Draft[] {
    return this.guarded(() => (this.#db.prepare("SELECT * FROM comment_drafts WHERE status <> 'rejected' ORDER BY created_at DESC, rowid DESC LIMIT 100").all() as Record<string, unknown>[]).map(row => this.draftRow(row)));
  }
  pendingDraftCount(): number {
    return this.guarded(() => Number((this.#db.prepare("SELECT COUNT(*) AS n FROM comment_drafts WHERE status = 'draft'").get() as { n: number }).n));
  }
  reviewDraft(draftId: string, decision: "approve" | "reject", editedText?: string): Draft {
    const key = id(draftId, "draft identifier");
    if (decision !== "approve" && decision !== "reject") throw new IntegrationError("Invalid draft decision");
    if (editedText !== undefined && decision !== "approve") throw new IntegrationError("Text can only be edited while approving a draft");
    const replacement = editedText === undefined ? undefined : text(editedText, "comment draft text", 20_000);
    return this.guarded(() => {
      this.#db.exec("BEGIN IMMEDIATE");
      try {
        const row = this.#db.prepare("SELECT * FROM comment_drafts WHERE id = ?").get(key) as Record<string, unknown> | undefined;
        if (!row) throw new IntegrationError("Unknown comment draft");
        const previous = this.draftRow(row);
        if (previous.status === "rejected") {
          if (decision !== "reject") throw new IntegrationError("A rejected draft cannot be approved");
          this.#db.exec("COMMIT"); return previous;
        }
        const draft: Draft = { ...previous, text: replacement ?? previous.text, status: decision === "approve" ? "approved" : "rejected", updatedAt: Math.max(Date.now(), previous.updatedAt + 1) };
        this.#db.prepare("UPDATE comment_drafts SET text = ?, status = ?, updated_at = ? WHERE id = ?").run(draft.text, draft.status, draft.updatedAt, key);
        this.#db.exec("COMMIT"); return draft;
      } catch (error) { try { this.#db.exec("ROLLBACK"); } catch { /* preserve the safe outer error */ } throw error; }
    });
  }

  appendMessage(input: ChannelMessageInput): ChannelMessage {
    const groupId = id(input.groupId, "group identifier"), senderId = id(input.senderId, "sender identifier", 200), runId = optionalId(input.runId, "run identifier"), requestId = optionalId(input.requestId, "request identifier");
    if (!["user", "agent", "approval", "system"].includes(input.kind)) throw new IntegrationError("Invalid channel message kind");
    if (input.kind === "approval" && (!runId || !requestId)) throw new IntegrationError("Approval messages require a run and request identifier");
    const content = text(input.text, "channel message text", 8000), createdAt = Date.now();
    return this.guarded(() => {
      const result = this.#db.prepare("INSERT INTO channel_messages (group_id, run_id, sender_id, kind, text, request_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(groupId, runId ?? null, senderId, input.kind, content, requestId ?? null, createdAt);
      return { seq: Number(result.lastInsertRowid), createdAt, groupId, senderId, kind: input.kind, text: content, ...(runId ? { runId } : {}), ...(requestId ? { requestId } : {}) };
    });
  }
  private messageRow(row: Record<string, unknown>): ChannelMessage {
    return { seq: Number(row.seq), createdAt: Number(row.created_at), groupId: String(row.group_id), senderId: String(row.sender_id), kind: row.kind as ChannelMessage["kind"], text: String(row.text), ...(row.run_id === null ? {} : { runId: String(row.run_id) }), ...(row.request_id === null ? {} : { requestId: String(row.request_id) }) };
  }
  messages(groupId: string, after = 0): ChannelMessagePage {
    const key = id(groupId, "group identifier");
    if (!Number.isSafeInteger(after) || after < 0) throw new IntegrationError("Invalid channel message cursor");
    return this.guarded(() => {
      const rows = (after === 0 ? this.#db.prepare("SELECT * FROM channel_messages WHERE group_id = ? ORDER BY seq DESC LIMIT ?").all(key, PAGE).reverse()
        : this.#db.prepare("SELECT * FROM channel_messages WHERE group_id = ? AND seq > ? ORDER BY seq LIMIT ?").all(key, after, PAGE)) as Record<string, unknown>[];
      const messages = rows.map(row => this.messageRow(row)), nextAfter = messages.at(-1)?.seq ?? after;
      const hasMore = !!this.#db.prepare("SELECT 1 FROM channel_messages WHERE group_id = ? AND seq > ? LIMIT 1").get(key, nextAfter);
      const hasOlder = after === 0 && messages.length > 0 && !!this.#db.prepare("SELECT 1 FROM channel_messages WHERE group_id = ? AND seq < ? LIMIT 1").get(key, messages[0].seq);
      return { messages, nextAfter, hasMore, hasOlder };
    });
  }
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    try { this.#db.close(); } catch { throw new IntegrationError("Could not close integration storage"); }
  }
}
