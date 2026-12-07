/**
 * Pending tool-permission requests for the web UI.
 *
 * The chat stream announces each request to the browser and waits here until the
 * user answers through POST /api/permissions/:id. Anything unanswered — timeout,
 * closed tab, server shutdown — resolves as a one-time denial.
 */

import { randomUUID } from "node:crypto";

export type PermissionDecisionKind = "allow" | "deny";
export type PermissionScope = "once" | "run" | "session";
export interface PermissionRuleSnapshot {
  readonly source: "rule" | "tool" | "default" | "mode" | "session" | "run" | "unknown";
  readonly tool?: string;
  readonly pattern?: string;
  readonly action: "allow" | "ask" | "deny";
  readonly reason?: string;
}
export interface PermissionImpact {
  readonly kind: "file-write" | "file-edit" | "shell" | "network" | "unknown";
  readonly filesKnown: boolean;
  /** Declared target paths, not a claim that these files have already changed. */
  readonly files: readonly string[];
}

export interface PermissionReply {
  decision: PermissionDecisionKind;
  scope: PermissionScope;
  text?: string;
}

export interface PendingPermission {
  /** Remote input is a one-time message, never a grant to execute local tools. */
  kind?: "agent-input" | "agent-auth";
  id: string;
  sessionId: string;
  toolName: string;
  summary: string;
  createdAt: number;
  /** Optional context for inbox views: which run / agent asked, and why. */
  runId?: string;
  agentId?: string;
  agentName?: string;
  title?: string;
  reason?: string;
  /** New requests always have these; optional types preserve older consumers. */
  readonly rule?: PermissionRuleSnapshot;
  readonly impact?: PermissionImpact;
  readonly scopes?: readonly PermissionScope[];
}

/** Lightweight lifecycle notification; tool summaries and inputs stay out of it. */
export interface PermissionChange {
  type: "requested" | "settled";
  id: string;
  sessionId: string;
  runId?: string;
  agentId?: string;
  reason?: "answer" | "timeout" | "cancel";
}

interface Entry {
  info: PendingPermission;
  resolve: (reply: PermissionReply) => void;
  timer: NodeJS.Timeout;
}

export const DEFAULT_PERMISSION_TIMEOUT_MS = 10 * 60 * 1000;

const DENY_ONCE: PermissionReply = { decision: "deny", scope: "once" };

export class PermissionBroker {
  private readonly pending = new Map<string, Entry>();
  private readonly listeners = new Set<(change: PermissionChange) => void>();

  subscribe(listener: (change: PermissionChange) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  private changed(info: PendingPermission, type: PermissionChange["type"], reason?: PermissionChange["reason"]): void {
    const change: PermissionChange = { type, id: info.id, sessionId: info.sessionId,
      ...(info.runId ? { runId: info.runId } : {}), ...(info.agentId ? { agentId: info.agentId } : {}), ...(reason ? { reason } : {}) };
    for (const listener of this.listeners) { try { listener(change); } catch { /* observation must not change a permission decision */ } }
  }

  constructor(private readonly timeoutMs: number = DEFAULT_PERMISSION_TIMEOUT_MS) {}

  /** Register a request; the promise settles when the user answers or it expires. */
  request(
    sessionId: string,
    toolName: string,
    summary: string,
    { oneTime = false, ...meta }: Pick<PendingPermission, "kind" | "runId" | "agentId" | "agentName" | "title" | "reason" | "rule" | "impact"> & { oneTime?: boolean } = {},
  ): { info: PendingPermission; reply: Promise<PermissionReply> } {
    const rule: PermissionRuleSnapshot = meta.rule ?? { source: "unknown", action: "ask", ...(meta.reason ? { reason: meta.reason } : {}) };
    const impact: PermissionImpact = meta.impact ?? { kind: "unknown", filesKnown: false, files: [] };
    const info: PendingPermission = Object.freeze({
      id: randomUUID(), sessionId, toolName, summary, createdAt: Date.now(), ...meta,
      rule: Object.freeze({ ...rule }),
      impact: Object.freeze({ ...impact, files: Object.freeze([...impact.files]) }),
      scopes: Object.freeze<PermissionScope[]>(oneTime || meta.kind ? ["once"] : meta.runId && meta.agentId ? ["once", "run", "session"] : ["once", "session"]),
    });
    const reply = new Promise<PermissionReply>((resolve) => {
      const timer = setTimeout(() => this.settle(info.id, DENY_ONCE, "timeout"), this.timeoutMs);
      timer.unref?.();
      this.pending.set(info.id, { info, resolve, timer });
    });
    this.changed(info, "requested");
    return { info, reply };
  }

  /** Answer a pending request. Returns false when the id is unknown or already settled. */
  resolve(id: string, reply: PermissionReply): boolean {
    const info = this.pending.get(id)?.info;
    if (!info || !validPermissionReply(info, reply)) return false;
    return this.settle(id, reply);
  }

  cancel(id: string): boolean { return this.settle(id, DENY_ONCE, "cancel"); }

  /** Immutable request snapshot for API scope validation. */
  get(id: string): PendingPermission | null { return this.pending.get(id)?.info ?? null; }

  /** Deny everything still waiting for a session (e.g. the browser disconnected). */
  cancelSession(sessionId: string): number {
    let count = 0;
    for (const [id, entry] of this.pending) {
      if (entry.info.sessionId === sessionId && this.settle(id, DENY_ONCE, "cancel")) count++;
    }
    return count;
  }

  /** Everything still waiting for an answer, oldest first. */
  list(): PendingPermission[] {
    return [...this.pending.values()].map((e) => e.info).sort((a, b) => a.createdAt - b.createdAt);
  }

  get size(): number {
    return this.pending.size;
  }

  private settle(id: string, reply: PermissionReply, reason: PermissionChange["reason"] = "answer"): boolean {
    const entry = this.pending.get(id);
    if (!entry) return false;
    this.pending.delete(id);
    clearTimeout(entry.timer);
    this.changed(entry.info, "settled", reason);
    entry.resolve(reply);
    return true;
  }
}

/** Parse an untrusted request body into a reply, or null when it is malformed. */
export function parsePermissionReply(body: unknown): PermissionReply | null {
  if (typeof body !== "object" || body === null) return null;
  const { decision, scope, text } = body as Record<string, unknown>;
  if (decision !== "allow" && decision !== "deny") return null;
  const s = scope === undefined ? "once" : scope;
  if (s !== "once" && s !== "run" && s !== "session") return null;
  if (text !== undefined && (typeof text !== "string" || text.length > 8000)) return null;
  return { decision, scope: s, ...(typeof text === "string" ? { text } : {}) };
}

export function validPermissionReply(info: PendingPermission, reply: PermissionReply): boolean {
  if (!info.scopes?.includes(reply.scope)) return false;
  if (info.kind === "agent-input") return reply.scope === "once" && (reply.decision === "deny" || (typeof reply.text === "string" && !!reply.text.trim() && reply.text.length <= 8000));
  if (info.kind === "agent-auth") return reply.scope === "once" && reply.text === undefined;
  return reply.text === undefined;
}

/** A short, single-line description of what the tool is about to do. */
export function summarizeToolInput(toolName: string, input: Record<string, unknown>): string {
  const pick = (...keys: string[]): string | undefined => {
    for (const k of keys) {
      const v = input[k];
      if (typeof v === "string" && v.trim()) return v;
    }
    return undefined;
  };
  let text: string;
  if (toolName === "bash") {
    text = pick("command") ?? JSON.stringify(input);
  } else if (toolName.startsWith("file_") || toolName === "glob" || toolName === "grep") {
    text = pick("file_path", "path", "pattern") ?? JSON.stringify(input);
  } else if (toolName === "web_fetch") {
    text = pick("url") ?? JSON.stringify(input);
  } else {
    text = JSON.stringify(input);
  }
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > 300 ? `${oneLine.slice(0, 297)}...` : oneLine;
}
