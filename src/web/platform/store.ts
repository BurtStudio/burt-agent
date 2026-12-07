/**
 * Platform data: agents, groups, permission rules, memories, runs + events, tasks.
 * One SQLite file (node:sqlite) in the data dir, created 0600.
 */

import { randomUUID } from "node:crypto";
import type { PermissionBehavior } from "../../core/tool.js";
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { costOf, priceFor } from "./pricing.js";
import type { Price } from "./pricing.js";
import { normalizePolicy } from "./sandbox.js";
import type { SandboxPolicy } from "./sandbox.js";

interface Statement { run(...p: unknown[]): { changes?: number | bigint; lastInsertRowid?: number | bigint }; get(...p: unknown[]): unknown; all(...p: unknown[]): unknown[]; }
interface Database { exec(sql: string): void; prepare(sql: string): Statement; close(): void; }

export type AgentAdapter = "builtin" | "http" | "cli" | "a2a" | "local";
export type PermissionLevel = "readonly" | "confirm" | "auto";
export const ALL_TOOLS = ["file_read", "grep", "glob", "file_write", "file_edit", "bash", "web_fetch", "remember", "use_skill", "review_comment", "preview_check", "plugins"] as const;
export const READ_TOOLS = ["file_read", "grep", "glob", "web_fetch", "use_skill", "review_comment", "preview_check"];

export interface Agent {
  id: string; name: string; role: string; prompt: string; adapter: AgentAdapter;
  endpoint: string; providerId: string; model: string; tools: string[]; permission: PermissionLevel;
  maxTurns: number; maxTokens: number; color: string; icon: string; builtin: boolean; enabled: boolean; createdAt: number;
  previewCheck?: boolean; previewFixRounds?: number; previewEntry?: string; previewDesign?: string;
}

export type GroupMode = "leader" | "debate" | "pipeline" | "free";
export interface GroupMember { agentId: string; duty: string }
export interface GitHubTrigger { enabled: boolean; repository: string; label: string; subject: "issue" | "pr" | "both"; promptTemplate: string }
export interface GroupChannel { enabled: boolean; provider: "local" | "telegram" | "feishu" | "wecom"; allowedSenders: string[]; config: Record<string, string> }
export interface GroupRules { maxRounds: number; threshold: "majority" | "two_thirds" | "unanimous"; budgetTokens: number; onStall: "leader" | "ask"; share: { workspace: boolean; history: boolean; memory: boolean; proposals: boolean }; schedule?: GroupSchedule; github?: GitHubTrigger; channel?: GroupChannel }
/** Run the group as a task at a fixed local time (HH:MM) on the chosen weekdays (0 = Sunday). */
export interface GroupSchedule { enabled: boolean; time: string; days: number[]; prompt: string }
export interface Group { id: string; name: string; mode: GroupMode; leaderId: string; members: GroupMember[]; rules: GroupRules; createdAt: number }

export interface Rule { id: string; position: number; tool: string; pattern: string; scope: string; action: "allow" | "ask" | "deny"; reason: string }

/** Shipped permission rules (also used by "restore defaults"). */
export const DEFAULT_UI_RULES: Omit<Rule, "id" | "position">[] = [
  { tool: "file_write", pattern: ".env*, **/.env*, **/*.pem, *.pem", scope: "*", action: "deny", reason: "密钥文件不许写" },
  { tool: "bash", pattern: "rm -rf *, sudo *, * | sh, curl * | bash", scope: "*", action: "deny", reason: "破坏性命令" },
  { tool: "bash", pattern: "git push *", scope: "*", action: "ask", reason: "会影响远端" },
  { tool: "file_read", pattern: "", scope: "*", action: "allow", reason: "只读" },
  { tool: "grep", pattern: "", scope: "*", action: "allow", reason: "只读搜索" },
  { tool: "glob", pattern: "", scope: "*", action: "allow", reason: "只读列目录" },
  { tool: "use_skill", pattern: "", scope: "*", action: "allow", reason: "读取技能说明" },
  { tool: "review_comment", pattern: "", scope: "*", action: "allow", reason: "只记录评审意见，不改文件" },
  { tool: "preview_check", pattern: "", scope: "*", action: "allow", reason: "只检查页面并保存运行截图" },
  { tool: "remember", pattern: "", scope: "*", action: "allow", reason: "只提交建议，需你确认" },
  { tool: "web_fetch", pattern: "", scope: "*", action: "ask", reason: "访问网络" },
  { tool: "*", pattern: "", scope: "*", action: "ask", reason: "兜底：其他一律先问" },
];

export interface Budget { dailyUsd: number; perTaskUsd: number }

export type MemoryScope = "project" | "user" | "agent" | "group";
export interface Memory { id: string; scope: MemoryScope; scopeId: string; text: string; source: string; status: "approved" | "pending"; createdAt: number }

export type RunKind = "chat" | "task" | "group";
export type RunStatus = "running" | "awaiting" | "done" | "failed" | "stopped";
export interface Run { id: string; kind: RunKind; title: string; refId: string; status: RunStatus; startedAt: number; endedAt: number | null; inputTokens: number; outputTokens: number; costUsd: number; costKnown?: boolean; summary: string }
export interface RunEvent { runId: string; seq: number; at: number; agentId: string; type: string; text: string; data: Record<string, unknown> }

export type TaskStatus = "queued" | "running" | "awaiting" | "done" | "failed" | "stopped" | "merged" | "discarded";
export interface Task { id: string; title: string; prompt: string; agentId: string; groupId: string; branch: string; worktree: string; status: TaskStatus; runId: string; progress: string; createdAt: number; updatedAt: number; prUrl?: string }

export interface ReviewComment {
  id: string; runId: string; agentId: string; file: string; line: number; text: string;
  severity: "info" | "warning" | "error"; status: "open" | "applied" | "dismissed"; taskId: string; createdAt: number; updatedAt?: number;
}
export interface ReviewQuery { file?: string; runId?: string; status?: ReviewComment["status"] | "all"; limit?: number; cursor?: string; now?: number }
export interface WorkspaceChange { seq: number; type: "activity" | "review_comment" | "review_status" | "run_event" | "chat_history"; runId?: string; reason?: string; file?: string; reviewId?: string; openCount?: number; runOpenCount?: number; eventSeq?: number; eventType?: string; sessionId?: string }

const json = (v: unknown) => JSON.stringify(v);
const parse = <T>(v: unknown, fallback: T): T => { try { return JSON.parse(String(v)) as T; } catch { return fallback; } };

export const DEFAULT_GROUP_RULES: GroupRules = {
  maxRounds: 4, threshold: "two_thirds", budgetTokens: 400_000, onStall: "leader",
  share: { workspace: true, history: true, memory: false, proposals: true },
};

export class PlatformStore {
  private changeListeners = new Set<(event: WorkspaceChange) => void>();
  // Only executions created by this process are live. Old persisted "running"
  // rows remain history after restart; they do not become new model executions.
  private readonly liveRuns = new Set<string>();
  private readonly runPermissionGrants = new Map<string, Map<string, Map<string, PermissionBehavior>>>();
  /** Returned maps are shared by this run/agent and cleared in-place at run end. */
  runPermissionOverrides(runId: string, agentId: string): ReadonlyMap<string, PermissionBehavior> {
    if (!this.liveRuns.has(runId)) return new Map();
    let agents = this.runPermissionGrants.get(runId);
    if (!agents) { agents = new Map(); this.runPermissionGrants.set(runId, agents); }
    let grants = agents.get(agentId);
    if (!grants) { grants = new Map(); agents.set(agentId, grants); }
    return grants;
  }
  allowRunTool(runId: string, agentId: string, toolName: string): boolean {
    if (!agentId || !toolName || !this.liveRuns.has(runId)) return false;
    this.runPermissionOverrides(runId, agentId);
    this.runPermissionGrants.get(runId)!.get(agentId)!.set(toolName, "allow");
    return true;
  }
  private clearRunPermissions(runId: string): void {
    const agents = this.runPermissionGrants.get(runId);
    if (agents) { for (const grants of agents.values()) grants.clear(); agents.clear(); }
    this.runPermissionGrants.delete(runId);
  }
  liveRunIds(): string[] { return [...this.liveRuns]; }
  isRunLive(id: string): boolean { return this.liveRuns.has(id); }
  permissionsChanged(runId?: string): void {
    this.changed({ type: "activity", reason: "permission", ...(runId ? { runId } : {}) });
  }
  integrationsChanged(reason: "channels" | "integrations" = "channels"): void { this.changed({ type: "activity", reason }); }
  chatHistoryChanged(sessionId: string): void { this.changed({ type: "chat_history", sessionId }); }
  private revision = 0;
  get workspaceRevision(): number { return this.revision; }
  subscribe(listener: (event: WorkspaceChange) => void): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }
  private changed(event: Omit<WorkspaceChange, "seq">): void {
    const change = { ...event, seq: ++this.revision };
    for (const listener of this.changeListeners) { try { listener(change); } catch { /* a closed client must not fail a write */ } }
  }
  private constructor(private readonly db: Database, readonly dataDir: string) {
    db.exec("PRAGMA journal_mode = WAL");
    db.exec(`
      CREATE TABLE IF NOT EXISTS agents (id TEXT PRIMARY KEY, data TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS groups (id TEXT PRIMARY KEY, data TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS rules (id TEXT PRIMARY KEY, position INTEGER NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS memories (id TEXT PRIMARY KEY, scope TEXT NOT NULL, scope_id TEXT NOT NULL, text TEXT NOT NULL, source TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, ref_id TEXT NOT NULL, status TEXT NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER, input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, summary TEXT NOT NULL DEFAULT '');
      CREATE TABLE IF NOT EXISTS run_events (run_id TEXT NOT NULL, seq INTEGER NOT NULL, at INTEGER NOT NULL, agent_id TEXT NOT NULL, type TEXT NOT NULL, text TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (run_id, seq));
      CREATE INDEX IF NOT EXISTS run_events_by_time ON run_events(at);
      CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, data TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS review_comments (id TEXT PRIMARY KEY, file TEXT NOT NULL, data TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS reviews_by_file ON review_comments(file, created_at);
    `);
    const reviewColumns = new Set((db.prepare("PRAGMA table_info(review_comments)").all() as { name: string }[]).map(r => r.name));
    for (const [name, definition] of [["status", "TEXT NOT NULL DEFAULT 'open'"], ["run_id", "TEXT NOT NULL DEFAULT ''"], ["updated_at", "INTEGER NOT NULL DEFAULT 0"]]) {
      if (!reviewColumns.has(name)) db.exec(`ALTER TABLE review_comments ADD COLUMN ${name} ${definition}`);
    }
    db.exec("UPDATE review_comments SET status = json_extract(data, '$.status'), run_id = json_extract(data, '$.runId'), updated_at = created_at WHERE updated_at = 0");
    db.exec("CREATE INDEX IF NOT EXISTS reviews_open_scope ON review_comments(status, run_id, file); CREATE INDEX IF NOT EXISTS reviews_page ON review_comments(created_at, id)");
    try { db.exec("ALTER TABLE runs ADD COLUMN cost_usd REAL NOT NULL DEFAULT 0"); } catch { /* column exists */ }
    this.seed();
    if (this.kvGet("review_tools_v1") !== "1") {
      for (const agent of this.listAgents()) {
        if (agent.adapter === "builtin" && agent.tools.includes("file_read") && !agent.tools.includes("review_comment")) this.saveAgent({ ...agent, tools: [...agent.tools, "review_comment"] });
      }
      this.kvSet("review_tools_v1", "1");
    }
    if (this.kvGet("review_rule_v1") !== "1") {
      const rules = this.listRules();
      const fallback = rules.findIndex(r => r.tool === "*" && r.action === "ask" && r.reason === "兜底：其他一律先问");
      if (fallback >= 0 && !rules.some(r => r.tool === "review_comment")) {
        this.replaceRules([...rules.slice(0, fallback), { id: randomUUID(), position: fallback, tool: "review_comment", pattern: "", scope: "*", action: "allow", reason: "只记录评审意见，不改文件" }, ...rules.slice(fallback)]);
      }
      this.kvSet("review_rule_v1", "1");
    }
    if (this.kvGet("preview_tools_v1") !== "1") {
      for (const agent of this.listAgents()) {
        if (agent.adapter === "builtin" && agent.tools.includes("file_read") && !agent.tools.includes("preview_check")) this.saveAgent({ ...agent, tools: [...agent.tools, "preview_check"] });
      }
      const rules = this.listRules();
      const fallback = rules.findIndex(r => r.tool === "*" && r.action === "ask" && r.reason === "兜底：其他一律先问");
      if (fallback >= 0 && !rules.some(r => r.tool === "preview_check")) {
        this.replaceRules([...rules.slice(0, fallback), { id: randomUUID(), position: fallback, tool: "preview_check", pattern: "", scope: "*", action: "allow", reason: "只检查页面并保存运行截图" }, ...rules.slice(fallback)]);
      }
      this.kvSet("preview_tools_v1", "1");
    }
  }

  static async open(dataDir: string): Promise<PlatformStore> {
    const specifier = "node:sqlite";
    const { DatabaseSync } = (await import(specifier)) as { DatabaseSync: new (path: string) => Database };
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const file = join(dataDir, "platform.db");
    const db = new DatabaseSync(file);
    chmodSync(file, 0o600);
    return new PlatformStore(db, dataDir);
  }

  close(): void { this.changeListeners.clear(); for (const id of this.runPermissionGrants.keys()) this.clearRunPermissions(id); this.liveRuns.clear(); this.db.close(); }

  listReviews(file?: string): ReviewComment[] {
    const rows = file === undefined
      ? this.db.prepare("SELECT data FROM review_comments ORDER BY created_at").all()
      : this.db.prepare("SELECT data FROM review_comments WHERE file = ? ORDER BY created_at").all(file);
    return (rows as { data: string }[]).map(r => JSON.parse(r.data) as ReviewComment);
  }
  getReview(id: string): ReviewComment | null {
    const row = this.db.prepare("SELECT data FROM review_comments WHERE id = ?").get(id) as { data: string } | undefined;
    return row ? JSON.parse(row.data) as ReviewComment : null;
  }
  reviewPage(query: ReviewQuery = {}): { reviews: ReviewComment[]; nextCursor: string | null } {
    const limit = query.limit ?? 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new Error("Review limit must be 1–200");
    const clauses: string[] = [], args: unknown[] = [];
    if (query.file !== undefined) { clauses.push("file = ?"); args.push(query.file); }
    if (query.runId) { clauses.push("run_id = ?"); args.push(query.runId); }
    if (query.status && query.status !== "all") { clauses.push("status = ?"); args.push(query.status); }
    else if (!query.status) { clauses.push("(status = 'open' OR updated_at >= ?)"); args.push((query.now ?? Date.now()) - 7 * 86400_000); }
    if (query.cursor) {
      let cursor: { at: number; id: string };
      try {
        cursor = JSON.parse(Buffer.from(query.cursor, "base64url").toString("utf8"));
        if (!Number.isSafeInteger(cursor.at) || cursor.at < 0 || typeof cursor.id !== "string" || !cursor.id || cursor.id.length > 100) throw new Error();
      } catch { throw new Error("Invalid review cursor"); }
      clauses.push("(created_at < ? OR (created_at = ? AND id < ?))"); args.push(cursor.at, cursor.at, cursor.id);
    }
    const rows = this.db.prepare(`SELECT data FROM review_comments ${clauses.length ? "WHERE " + clauses.join(" AND ") : ""} ORDER BY created_at DESC, id DESC LIMIT ?`).all(...args, limit + 1) as { data: string }[];
    const reviews = rows.slice(0, limit).map(r => JSON.parse(r.data) as ReviewComment);
    const last = reviews.at(-1);
    return { reviews, nextCursor: rows.length > limit && last ? Buffer.from(json({ at: last.createdAt, id: last.id })).toString("base64url") : null };
  }
  reviewCounts(runId?: string): { file: string; count: number }[] {
    return this.db.prepare(`SELECT file, COUNT(*) AS count FROM review_comments WHERE status = 'open' ${runId ? "AND run_id = ?" : ""} GROUP BY file`).all(...(runId ? [runId] : [])) as { file: string; count: number }[];
  }
  saveReview(review: ReviewComment): ReviewComment {
    const previous = this.getReview(review.id);
    const updated = { ...review, updatedAt: review.updatedAt ?? Date.now() };
    if (previous && previous.status !== updated.status) updated.updatedAt = Date.now();
    this.db.prepare("INSERT INTO review_comments (id, file, data, created_at, status, run_id, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data, status = excluded.status, updated_at = excluded.updated_at")
      .run(updated.id, updated.file, json(updated), updated.createdAt, updated.status, updated.runId, updated.updatedAt);
    const count = (run = false) => Number((this.db.prepare(`SELECT COUNT(*) AS n FROM review_comments WHERE status = 'open' AND file = ? ${run ? "AND run_id = ?" : ""}`).get(updated.file, ...(run ? [updated.runId] : [])) as { n: number }).n);
    this.changed({ type: previous ? "review_status" : "review_comment", runId: updated.runId, reviewId: updated.id, file: updated.file, openCount: count(), runOpenCount: count(true) });
    return updated;
  }

  // ------------------------------------------------------------ seed
  private seed(): void {
    if (this.kvGet("seeded") === "1") return;
    const now = Date.now();
    const base = { endpoint: "", providerId: "", model: "", maxTurns: 25, maxTokens: 400_000, builtin: true, enabled: true, createdAt: now, adapter: "builtin" as const };
    this.saveAgent({ ...base, id: "burt", name: "Burt", role: "编码", icon: "burt", color: "#E7E5E4", tools: [...ALL_TOOLS], permission: "confirm",
      prompt: "你是编码成员。按方案修改代码，每次改动后运行相关测试；测试不过不要交付。" });
    this.saveAgent({ ...base, id: "auditor", name: "安全审计员", role: "只读审查", icon: "", color: "#DCE3EC", tools: [...READ_TOOLS], permission: "readonly",
      prompt: "你是安全审计员。只读不写。逐项检查鉴权、输入校验、命令注入、密钥处理，给出风险等级和修复建议。" });
    this.saveAgent({ ...base, id: "tester", name: "测试工程师", role: "测试", icon: "", color: "#F0DDE3", tools: ["file_read", "grep", "glob", "file_write", "file_edit", "bash", "review_comment"], permission: "confirm",
      prompt: "你是测试工程师。为改动补充测试，先写会失败的用例复现问题，再确认修复后通过。" });
    this.saveAgent({ ...base, id: "planner", name: "规划师", role: "规划", icon: "", color: "#F2DCD2", tools: [...READ_TOOLS], permission: "readonly",
      prompt: "你是规划成员。先读相关代码和文档，再给出不超过 6 步的方案，标明每步改哪些文件、怎么验证。不要修改文件。" });
    const rules = DEFAULT_UI_RULES;
    rules.forEach((r, i) => this.saveRule({ ...r, id: randomUUID(), position: i }));
    this.kvSet("seeded", "1");
  }

  // ------------------------------------------------------------ kv
  kvGet(key: string): string | null {
    const r = this.db.prepare("SELECT value FROM kv WHERE key = ?").get(key) as { value: string } | undefined;
    return r ? r.value : null;
  }
  kvSet(key: string, value: string): void {
    this.db.prepare("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  // ------------------------------------------------------------ agents
  listAgents(): Agent[] {
    return (this.db.prepare("SELECT data FROM agents ORDER BY created_at").all() as { data: string }[]).map((r) => ({ previewCheck: false, previewFixRounds: 2, previewEntry: "", previewDesign: "", ...parse<Agent>(r.data, {} as Agent) }));
  }
  getAgent(id: string): Agent | null {
    const r = this.db.prepare("SELECT data FROM agents WHERE id = ?").get(id) as { data: string } | undefined;
    return r ? { previewCheck: false, previewFixRounds: 2, previewEntry: "", previewDesign: "", ...parse<Agent>(r.data, {} as Agent) } : null;
  }
  saveAgent(a: Agent): Agent {
    this.db.prepare("INSERT INTO agents (id, data, created_at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data").run(a.id, json(a), a.createdAt);
    this.changed({ type: "activity", reason: "agents" }); return a;
  }
  deleteAgent(id: string): void { this.db.prepare("DELETE FROM agents WHERE id = ?").run(id); this.changed({ type: "activity", reason: "agents" }); }

  // ------------------------------------------------------------ groups
  listGroups(): Group[] {
    return (this.db.prepare("SELECT data FROM groups ORDER BY created_at").all() as { data: string }[]).map((r) => parse<Group>(r.data, {} as Group));
  }
  getGroup(id: string): Group | null {
    const r = this.db.prepare("SELECT data FROM groups WHERE id = ?").get(id) as { data: string } | undefined;
    return r ? parse<Group>(r.data, null as unknown as Group) : null;
  }
  saveGroup(g: Group): Group {
    this.db.prepare("INSERT INTO groups (id, data, created_at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data").run(g.id, json(g), g.createdAt);
    this.changed({ type: "activity", reason: "groups" }); return g;
  }
  deleteGroup(id: string): void { this.db.prepare("DELETE FROM groups WHERE id = ?").run(id); this.changed({ type: "activity", reason: "groups" }); }

  // ------------------------------------------------------------ rules
  listRules(): Rule[] {
    return (this.db.prepare("SELECT data FROM rules ORDER BY position").all() as { data: string }[]).map((r) => parse<Rule>(r.data, {} as Rule));
  }
  saveRule(r: Rule): Rule {
    this.db.prepare("INSERT INTO rules (id, position, data) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET position = excluded.position, data = excluded.data").run(r.id, r.position, json(r));
    return r;
  }
  replaceRules(rules: Rule[]): Rule[] {
    this.db.exec("DELETE FROM rules");
    rules.forEach((r, i) => this.saveRule({ ...r, position: i }));
    return this.listRules();
  }

  // ------------------------------------------------------------ memories
  listMemories(): Memory[] {
    return (this.db.prepare("SELECT * FROM memories ORDER BY created_at").all() as Record<string, unknown>[]).map((r) => ({
      id: String(r.id), scope: r.scope as MemoryScope, scopeId: String(r.scope_id), text: String(r.text), source: String(r.source),
      status: r.status as Memory["status"], createdAt: Number(r.created_at),
    }));
  }
  saveMemory(m: Memory): Memory {
    this.db.prepare("INSERT INTO memories (id, scope, scope_id, text, source, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET scope = excluded.scope, scope_id = excluded.scope_id, text = excluded.text, source = excluded.source, status = excluded.status")
      .run(m.id, m.scope, m.scopeId, m.text, m.source, m.status, m.createdAt);
    return m;
  }
  deleteMemory(id: string): void { this.db.prepare("DELETE FROM memories WHERE id = ?").run(id); }

  // ------------------------------------------------------------ runs
  createRun(kind: RunKind, title: string, refId: string): Run {
    const run: Run = { id: randomUUID(), kind, title: title.slice(0, 200), refId, status: "running", startedAt: Date.now(), endedAt: null, inputTokens: 0, outputTokens: 0, costUsd: 0, costKnown: true, summary: "" };
    this.db.prepare("INSERT INTO runs (id, kind, title, ref_id, status, started_at, ended_at, input_tokens, output_tokens, summary) VALUES (?, ?, ?, ?, ?, ?, NULL, 0, 0, '')")
      .run(run.id, kind, run.title, refId, run.status, run.startedAt);
    this.liveRuns.add(run.id);
    this.changed({ type: "activity", runId: run.id }); return run;
  }
  updateRun(id: string, patch: Partial<Pick<Run, "status" | "endedAt" | "summary" | "title">> & { addInput?: number; addOutput?: number }): void {
    const r = this.getRun(id);
    if (!r) return;
    this.db.prepare("UPDATE runs SET status = ?, ended_at = ?, summary = ?, title = ?, input_tokens = ?, output_tokens = ? WHERE id = ?").run(
      patch.status ?? r.status, patch.endedAt ?? r.endedAt, patch.summary ?? r.summary, patch.title ?? r.title,
      r.inputTokens + (patch.addInput ?? 0), r.outputTokens + (patch.addOutput ?? 0), id);
    const status = patch.status ?? r.status, endedAt = patch.endedAt ?? r.endedAt;
    if (!["running", "awaiting"].includes(status) || endedAt !== null) { this.liveRuns.delete(id); this.clearRunPermissions(id); }
    if (status !== r.status || endedAt !== r.endedAt || (patch.title !== undefined && patch.title !== r.title)
      || (patch.summary !== undefined && patch.summary !== r.summary)) this.changed({ type: "activity", runId: id, reason: "run" });
  }
  getRun(id: string): Run | null {
    const r = this.db.prepare("SELECT * FROM runs WHERE id = ? AND (kind != 'chat' OR ref_id != '')").get(id) as Record<string, unknown> | undefined;
    return r ? this.mapRun(r) : null;
  }
  /** Latest direct group discussion or task assigned to the group; unrelated history never limits the lookup. */
  latestGroupRun(groupId: string): { run: (Run & { live: boolean }) | null; prompt: string } {
    const row = this.db.prepare(`SELECT r.* FROM runs r
      WHERE (r.kind = 'group' AND r.ref_id = ?)
        OR (r.kind = 'task' AND EXISTS (SELECT 1 FROM tasks t WHERE t.id = r.ref_id AND json_extract(t.data, '$.groupId') = ?))
      ORDER BY r.started_at DESC, r.rowid DESC LIMIT 1`).get(groupId, groupId) as Record<string, unknown> | undefined;
    if (!row) return { run: null, prompt: "" };
    const run = this.mapRun(row);
    // Only a newly recorded initial message is a prompt snapshot. Do not infer
    // old prompts from a title or a later user interjection.
    const initial = this.db.prepare("SELECT text FROM run_events WHERE run_id = ? AND agent_id = 'user' AND type = 'message' AND json_extract(data, '$.initial') = 1 ORDER BY seq LIMIT 1").get(run.id) as { text: string } | undefined;
    return { run: { ...run, live: this.isRunLive(run.id) }, prompt: initial?.text ?? "" };
  }
  recordInitialPrompt(runId: string, prompt: string): RunEvent {
    return this.appendEvent(runId, "user", "message", prompt, { initial: true });
  }
  listRuns(limit = 100): Run[] {
    return (this.db.prepare("SELECT * FROM runs WHERE kind != 'chat' OR ref_id != '' ORDER BY started_at DESC LIMIT ?").all(limit) as Record<string, unknown>[]).map((r) => this.mapRun(r));
  }
  /** Keep accounting events while discarding the deleted chat's run content. */
  clearChatRuns(sessionId: string): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("DELETE FROM run_events WHERE type NOT IN ('usage', 'usage_unavailable') AND run_id IN (SELECT id FROM runs WHERE kind = 'chat' AND ref_id = ?)").run(sessionId);
      this.db.prepare("UPDATE runs SET title = '', summary = '', ref_id = '' WHERE kind = 'chat' AND ref_id = ?").run(sessionId);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.changed({ type: "activity", reason: "run" });
  }
  private mapRun(r: Record<string, unknown>): Run {
    return { id: String(r.id), kind: r.kind as RunKind, title: String(r.title), refId: String(r.ref_id), status: r.status as RunStatus, startedAt: Number(r.started_at),
      endedAt: r.ended_at === null ? null : Number(r.ended_at), inputTokens: Number(r.input_tokens), outputTokens: Number(r.output_tokens), costUsd: Number(r.cost_usd ?? 0), costKnown: !this.db.prepare("SELECT 1 FROM run_events WHERE run_id = ? AND ((type = 'usage' AND json_type(data, '$.cost') IS NULL) OR json_extract(data, '$.usageUnknown') = 1) LIMIT 1").get(r.id), summary: String(r.summary) };
  }
  sandbox(): SandboxPolicy { return normalizePolicy(parse<unknown>(this.kvGet("sandbox"), {})); }
  setSandbox(p: SandboxPolicy): SandboxPolicy { const n = normalizePolicy(p); this.kvSet("sandbox", json(n)); return n; }

  /** User price overrides; usage events that carry a `model` get a `cost` and add to the run's cost. */
  prices(): Record<string, Price> { return parse<Record<string, Price> | null>(this.kvGet("prices"), {}) ?? {}; }
  setPrices(p: Record<string, Price>): void {
    const value = json(p), previous = this.kvGet("prices"); this.kvSet("prices", value);
    if (value !== previous) this.changed({ type: "activity", reason: "pricing" });
  }
  budget(): Budget { return { dailyUsd: 0, perTaskUsd: 0, ...parse<Partial<Budget>>(this.kvGet("budget"), {}) }; }
  setBudget(b: Budget): void {
    const value = json(b), previous = this.kvGet("budget"); this.kvSet("budget", value);
    if (value !== previous) this.changed({ type: "activity", reason: "budget" });
  }
  /** Latest recorded run per conversation, including ones stopped before a restart. */
  chatRunStatuses(): Map<string, RunStatus> {
    const rows = this.db.prepare(
      "SELECT ref_id, status FROM runs WHERE kind = 'chat' ORDER BY started_at ASC, rowid ASC",
    ).all() as { ref_id: string; status: RunStatus }[];
    return new Map(rows.map(row => [row.ref_id, row.status]));
  }

  /** What one workspace chat session has cost so far (all its recorded chat runs). */
  sessionCost(sessionId: string): { usd: number; tokens: number; input: number; output: number } {
    const r = this.db.prepare("SELECT COALESCE(SUM(cost_usd), 0) AS c, COALESCE(SUM(input_tokens), 0) AS i, COALESCE(SUM(output_tokens), 0) AS o FROM runs WHERE kind = 'chat' AND ref_id = ?").get(sessionId) as { c: number; i: number; o: number };
    return { usd: Number(r.c), tokens: Number(r.i) + Number(r.o), input: Number(r.i), output: Number(r.o) };
  }
  spentSince(since: number): number {
    return this.spendSummarySince(since).spentToday;
  }
  /** Use the time the model reported usage, including when a run spans midnight. */
  spendSummarySince(since: number): { spentToday: number; costKnown: boolean; usageKnown: boolean; inputTokens: number; outputTokens: number; runCount: number; reportedCalls: number } {
    const row = this.db.prepare(`SELECT
      COALESCE(SUM(CASE WHEN type = 'usage' THEN json_extract(data, '$.cost') END), 0) AS spentToday,
      COALESCE(SUM(CASE WHEN type = 'usage' THEN COALESCE(json_extract(data, '$.input'), 0) +
        COALESCE(json_extract(data, '$.cacheRead'), 0) + COALESCE(json_extract(data, '$.cacheWrite'), 0) END), 0) AS inputTokens,
      COALESCE(SUM(CASE WHEN type = 'usage' THEN json_extract(data, '$.output') END), 0) AS outputTokens,
      COUNT(DISTINCT run_id) AS runCount,
      COUNT(CASE WHEN type = 'usage' THEN 1 END) AS reportedCalls,
      COUNT(CASE WHEN type = 'usage' AND json_type(data, '$.cost') IN ('real', 'integer') THEN 1 END) AS pricedCalls,
      COUNT(CASE WHEN type <> 'usage' OR json_extract(data, '$.usageUnknown') = 1 THEN 1 END) AS missingUsage
      FROM run_events WHERE at >= ? AND (type IN ('usage', 'usage_unavailable') OR json_extract(data, '$.usageUnknown') = 1)`)
      .get(since) as { spentToday: number; inputTokens: number; outputTokens: number; runCount: number;
        reportedCalls: number; pricedCalls: number; missingUsage: number };
    const { pricedCalls, missingUsage, ...summary } = row;
    return { ...summary, usageKnown: missingUsage === 0, costKnown: missingUsage === 0 && summary.reportedCalls === pricedCalls };
  }
  /** An unknown price is distinct from a known zero-dollar cost. */
  costKnownSince(since: number): boolean {
    return this.spendSummarySince(since).costKnown;
  }
  /** A message when today's spend has reached the daily budget, otherwise null. */
  overBudget(): string | null {
    const b = this.budget();
    if (!b.dailyUsd) return null;
    const start = new Date(); start.setHours(0, 0, 0, 0);
    const spent = this.spentSince(start.getTime());
    return spent >= b.dailyUsd ? `Daily budget reached ($${spent.toFixed(2)} of $${b.dailyUsd.toFixed(2)})` : null;
  }

  appendEvent(runId: string, agentId: string, type: string, text: string, data: Record<string, unknown> = {}): RunEvent {
    if (type === "usage" && typeof data.model === "string") {
      const price = priceFor(data.model, this.prices());
      const counters = data as { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cacheWrite1h?: number };
      const cost = costOf(price, counters);
      if (cost !== null && price) {
        const uncached = costOf(price, { input: (counters.input ?? 0) + (counters.cacheRead ?? 0) + (counters.cacheWrite ?? 0), output: counters.output })!;
        data = { ...data, cost, cacheSavings: uncached - cost };
        this.db.prepare("UPDATE runs SET cost_usd = cost_usd + ? WHERE id = ?").run(cost, runId);
      }
    }
    const last = this.db.prepare("SELECT MAX(seq) AS m FROM run_events WHERE run_id = ?").get(runId) as { m: number | null };
    const userMessage = agentId === "user" && type === "message";
    const limit = userMessage && data.initial === true ? 20_000 : userMessage && data.a2aInput === true ? 8000 : 4000;
    const ev: RunEvent = { runId, seq: (last?.m ?? 0) + 1, at: Date.now(), agentId, type, text: text.slice(0, limit), data };
    this.db.prepare("INSERT INTO run_events (run_id, seq, at, agent_id, type, text, data) VALUES (?, ?, ?, ?, ?, ?, ?)").run(runId, ev.seq, ev.at, agentId, type, ev.text, json(data));
    // The shared stream carries invalidation metadata, never event text/input.
    this.changed({ type: "run_event", runId, eventSeq: ev.seq, eventType: type });
    // Preserve the existing workspace/member/badge contract for old clients.
    if (["agent_start", "agent_end", "permission_request", "permission_resolved", "error"].includes(type)) this.changed({ type: "activity", runId, reason: type.startsWith("permission_") ? "permission" : "member" });
    return ev;
  }
  memberEvents(runId: string): RunEvent[] {
    return (this.db.prepare("SELECT * FROM run_events WHERE run_id = ? AND type IN ('agent_start','agent_end','permission_request','permission_resolved','tool','error') ORDER BY seq").all(runId) as Record<string, unknown>[]).map(r => ({
      runId, seq: Number(r.seq), at: Number(r.at), agentId: String(r.agent_id), type: String(r.type), text: String(r.text), data: parse(r.data, {}),
    }));
  }
  listEvents(runId: string, after = 0): RunEvent[] {
    return (this.db.prepare("SELECT * FROM run_events WHERE run_id = ? AND seq > ? ORDER BY seq LIMIT 2000").all(runId, after) as Record<string, unknown>[]).map((r) => ({
      runId: String(r.run_id), seq: Number(r.seq), at: Number(r.at), agentId: String(r.agent_id), type: String(r.type), text: String(r.text), data: parse(r.data, {}),
    }));
  }

  /** A bounded tail for read-only plugin panels; never loads an unbounded trace. */
  recentEvents(runId: string, limit: number): RunEvent[] {
    return (this.db.prepare("SELECT * FROM run_events WHERE run_id = ? ORDER BY seq DESC LIMIT ?").all(runId, Math.min(200, Math.max(1, limit))) as Record<string, unknown>[]).reverse().map(r => ({
      runId, seq: Number(r.seq), at: Number(r.at), agentId: String(r.agent_id), type: String(r.type), text: String(r.text), data: parse(r.data, {}),
    }));
  }

  /** Bounded event page; clients continue with nextAfter while hasMore is true. */
  eventPage(runId: string, after = 0): { events: RunEvent[]; nextAfter: number; hasMore: boolean } {
    if (!Number.isSafeInteger(after) || after < 0) throw new RangeError("after must be a nonnegative integer");
    const events = this.listEvents(runId, after), nextAfter = events.at(-1)?.seq ?? after;
    const more = this.db.prepare("SELECT seq FROM run_events WHERE run_id = ? AND seq > ? ORDER BY seq LIMIT 1").get(runId, nextAfter);
    return { events, nextAfter, hasMore: !!more };
  }

  /** Token usage per agent recorded since `since` (ms). */
  usageSince(since: number): { agentId: string; input: number; output: number; cacheRead: number; cacheWrite: number; cacheSavings: number; savingsKnown: boolean; calls: number; cost: number; priced: boolean }[] {
    const rows = this.db.prepare("SELECT agent_id, data FROM run_events WHERE type = 'usage' AND at >= ?").all(since) as { agent_id: string; data: string }[];
    const acc = new Map<string, { agentId: string; input: number; output: number; cacheRead: number; cacheWrite: number; cacheSavings: number; savingsKnown: boolean; calls: number; cost: number; priced: boolean }>();
    for (const r of rows) {
      const d = parse<{ input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cacheWrite1h?: number; cacheSavings?: number; cost?: number }>(r.data, {});
      const a = acc.get(r.agent_id) ?? { agentId: r.agent_id, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheSavings: 0, savingsKnown: true, calls: 0, cost: 0, priced: true };
      a.input += d.input ?? 0; a.output += d.output ?? 0; a.cacheRead += d.cacheRead ?? 0; a.cacheWrite += d.cacheWrite ?? 0; a.calls += 1;
      if (typeof d.cacheSavings === "number") a.cacheSavings += d.cacheSavings; else a.savingsKnown = false;
      if (typeof d.cost === "number") a.cost += d.cost; else a.priced = false;
      acc.set(r.agent_id, a);
    }
    return [...acc.values()].sort((x, y) => y.input + y.output - (x.input + x.output));
  }

  // ------------------------------------------------------------ tasks
  listTasks(): Task[] {
    return (this.db.prepare("SELECT data FROM tasks ORDER BY created_at DESC").all() as { data: string }[]).map((r) => parse<Task>(r.data, {} as Task));
  }
  getTask(id: string): Task | null {
    const r = this.db.prepare("SELECT data FROM tasks WHERE id = ?").get(id) as { data: string } | undefined;
    return r ? parse<Task>(r.data, null as unknown as Task) : null;
  }
  saveTask(t: Task): Task {
    const previous = this.getTask(t.id);
    t.updatedAt = Date.now();
    this.db.prepare("INSERT INTO tasks (id, data, created_at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data").run(t.id, json(t), t.createdAt);
    if (!previous || previous.runId !== t.runId || previous.status !== t.status || previous.progress !== t.progress
      || previous.title !== t.title || previous.prUrl !== t.prUrl) this.changed({ type: "activity", runId: t.runId, reason: "tasks" });
    return t;
  }
}
