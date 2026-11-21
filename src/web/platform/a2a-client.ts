/** A2A 1.0 JSON-RPC client. No SDK, executable parts, file reads or automatic sends on retry. */
import { createHash, randomUUID } from "node:crypto";
import { a2aOrigin, assertA2AAuthentication, validateA2AHeaders } from "../a2a-credentials.js";

export interface A2ACard {
  name: string; description: string; version: string; protocolVersion: "1.0";
  rpcUrl: string; origin: string; streaming: boolean;
  skills: { id: string; name: string; description: string }[];
  tenant?: string;
}
export interface A2ADiscoverOptions { headers?: Record<string, string>; signal?: AbortSignal; timeoutMs?: number }
export interface A2ARunOptions {
  headers?: () => Record<string, string>;
  signal?: AbortSignal;
  timeoutMs?: number;
  onText?: (snapshot: string) => void;
  onStatus?: (state: string, taskId?: string) => void;
  onInput?: (question: string, kind: "input" | "auth") => Promise<string | null>;
}
export type A2AErrorCode = "A2A_INVALID_URL" | "A2A_INVALID_HEADERS" | "A2A_INSECURE_AUTH" | "A2A_INVALID_OPTIONS" | "A2A_REDIRECT_BLOCKED"
  | "A2A_NETWORK_ERROR" | "A2A_NETWORK_TIMEOUT" | "A2A_TIMEOUT" | "A2A_ABORTED" | "A2A_HTTP_ERROR"
  | "A2A_AUTHENTICATION_REQUIRED" | "A2A_PROTOCOL_ERROR" | "A2A_REMOTE_ERROR" | "A2A_UNSUPPORTED_VERSION"
  | "A2A_UNSUPPORTED_EXTENSION" | "A2A_LIMIT_EXCEEDED" | "A2A_CALLBACK_FAILED" | "A2A_INPUT_REQUIRED"
  | "A2A_INPUT_DECLINED" | "A2A_AUTH_DECLINED" | "A2A_TASK_FAILED" | "A2A_TASK_REJECTED" | "A2A_TASK_CANCELED";
export class A2AError extends Error {
  /** False is explicit: no remote cancellation confirmation was received. */
  cancelConfirmed?: boolean;
  constructor(readonly code: A2AErrorCode) { super(code); this.name = "A2AError"; }
}
function fail(code: A2AErrorCode): never { throw new A2AError(code); }
const LIMIT = { json: 1024 * 1024, card: 256 * 1024, frame: 256 * 1024, wire: 8 * 1024 * 1024, text: 256 * 1024, frames: 4096, calls: 512, activeMs: 300_000 };
const byteLength = (text: string) => Buffer.byteLength(text, "utf8");
const object = (value: unknown): value is Record<string, any> => !!value && typeof value === "object" && !Array.isArray(value);
function string(value: unknown, max = 1024, empty = false): string {
  if (typeof value !== "string" || (!empty && !value.trim()) || value.length > max) fail("A2A_PROTOCOL_ERROR");
  return value;
}
function safeURL(value: string): URL {
  try { a2aOrigin(value); return new URL(value); } catch { return fail("A2A_INVALID_URL"); }
}
function requestTimeout(value = 30_000): number {
  if (!Number.isFinite(value) || value < 1 || value > 60_000) fail("A2A_INVALID_OPTIONS");
  return value;
}
function checkedHeaders(input: Record<string, string> = {}): Record<string, string> {
  try { return validateA2AHeaders(input); } catch { return fail("A2A_INVALID_HEADERS"); }
}
function secureHeaders(endpoint: string, input: Record<string, string>): Record<string, string> {
  try { assertA2AAuthentication(endpoint, input); } catch { return fail("A2A_INSECURE_AUTH"); }
  return input;
}
class Redactor {
  private values = new Set<string>();
  private prefixes = new Map<string, number[]>();
  private remember(value: string): void {
    if (!value || this.values.has(value)) return;
    this.values.add(value);
    const prefix = new Array<number>(value.length).fill(0);
    for (let i = 1, length = 0; i < value.length; i++) {
      while (length && value[i] !== value[length]) length = prefix[length - 1];
      if (value[i] === value[length]) length++;
      prefix[i] = length;
    }
    this.prefixes.set(value, prefix);
  }
  add(headers: Record<string, string>): void {
    for (const [key, value] of Object.entries(headers)) {
      this.remember(value);
      if (key.toLowerCase() === "authorization") {
        const secret = /^(?:Bearer|Basic)\s+(.+)$/i.exec(value)?.[1];
        if (secret && secret.length >= 8) this.remember(secret);
      }
    }
  }
  text(value: string): string {
    for (const secret of [...this.values].sort((a, b) => b.length - a.length)) value = value.replaceAll(secret, "[REDACTED]");
    return value;
  }
  safeText(value: string, final = false): string {
    value = this.text(value);
    let held = 0;
    // KMP over a bounded suffix avoids quadratic work for long credentials.
    for (const [secret, prefix] of this.prefixes) {
      if (secret.length < 2) continue;
      let matched = 0;
      for (const character of value.slice(-Math.max(0, secret.length - 1))) {
        while (matched && character !== secret[matched]) matched = prefix[matched - 1];
        if (character === secret[matched]) matched++;
        if (matched === secret.length) matched = prefix[matched - 1];
      }
      held = Math.max(held, matched);
    }
    return held ? value.slice(0, -held) + (final ? "[REDACTED]" : "") : value;
  }
  identifier(value: unknown): string {
    const id = string(value, 1024);
    if (this.text(id) !== id) fail("A2A_PROTOCOL_ERROR");
    return id;
  }
}
export function redactKnownHeaders(value: string, headers: Record<string, string>): string {
  const redactor = new Redactor(); redactor.add(checkedHeaders(headers)); return redactor.safeText(value, true);
}
class Budget {
  private started = Date.now();
  private paused = 0;
  calls = 0;
  wire = 0;
  constructor(readonly signal?: AbortSignal) {}
  left(): number {
    if (this.signal?.aborted) fail("A2A_ABORTED");
    const left = LIMIT.activeMs - Math.max(0, Date.now() - this.started - this.paused);
    if (left <= 0) fail("A2A_TIMEOUT");
    return left;
  }
  consume(size: number): void { this.wire += size; if (this.wire > LIMIT.wire) fail("A2A_LIMIT_EXCEEDED"); this.left(); }
  async human(callback: () => Promise<string | null>): Promise<string | null> {
    this.left(); const start = Date.now();
    try { return await abortable(Promise.resolve().then(callback), this.signal); }
    catch (error) { if (error instanceof A2AError) throw error; return fail("A2A_CALLBACK_FAILED"); }
    finally { this.paused += Math.max(0, Date.now() - start); }
  }
}
function abortable<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) { void work.catch(() => {}); return Promise.reject(new A2AError("A2A_ABORTED")); }
  return new Promise((resolve, reject) => {
    const abort = () => { cleanup(); reject(new A2AError("A2A_ABORTED")); };
    const cleanup = () => signal?.removeEventListener("abort", abort);
    signal?.addEventListener("abort", abort, { once: true });
    work.then(value => { cleanup(); resolve(value); }, error => { cleanup(); reject(error); });
  });
}
function notify(callback: (() => void) | undefined): void {
  try { callback?.(); } catch { fail("A2A_CALLBACK_FAILED"); }
}
async function pause(ms: number, budget: Budget): Promise<void> {
  const wait = Math.min(ms, budget.left());
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { await abortable(new Promise<void>(resolve => { timer = setTimeout(resolve, wait); }), budget.signal); }
  finally { clearTimeout(timer); }
  budget.left();
}
async function network<T>(url: string, init: RequestInit, budget: Budget, timeoutMs: number, read: (response: Response, signal: AbortSignal) => Promise<T>): Promise<T> {
  if (++budget.calls > LIMIT.calls) fail("A2A_LIMIT_EXCEEDED");
  const controller = new AbortController(), timeout = Math.min(timeoutMs, budget.left());
  const parentAbort = () => controller.abort();
  budget.signal?.addEventListener("abort", parentAbort, { once: true });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeout);
  let response: Response | undefined;
  try {
    if (budget.signal?.aborted) parentAbort();
    response = await abortable(fetch(url, { ...init, redirect: "manual", credentials: "omit", signal: controller.signal }), controller.signal);
    if (response.status >= 300 && response.status < 400) fail("A2A_REDIRECT_BLOCKED");
    if (response.status === 401 || response.status === 403) fail("A2A_AUTHENTICATION_REQUIRED");
    if (!response.ok) fail("A2A_HTTP_ERROR");
    if (response.url && new URL(response.url).href !== new URL(url).href) fail("A2A_REDIRECT_BLOCKED");
    return await read(response, controller.signal);
  } catch (error) {
    if (budget.signal?.aborted) fail("A2A_ABORTED");
    if (timedOut) { budget.left(); fail("A2A_NETWORK_TIMEOUT"); }
    if (error instanceof A2AError) throw error;
    return fail("A2A_NETWORK_ERROR");
  } finally {
    clearTimeout(timer); budget.signal?.removeEventListener("abort", parentAbort); controller.abort();
    try { void response?.body?.cancel().catch(() => {}); } catch { /* a reader already released/canceled this body */ }
  }
}
async function jsonBody(response: Response, signal: AbortSignal, budget: Budget, max = LIMIT.json): Promise<any> {
  if (!/^application\/(?:json|a2a\+json)(?:\s*;|$)/i.test(response.headers.get("content-type") || "")) fail("A2A_PROTOCOL_ERROR");
  const size = Number(response.headers.get("content-length") || 0);
  if (size > max) fail("A2A_LIMIT_EXCEEDED");
  if (!response.body) fail("A2A_PROTOCOL_ERROR");
  const reader = response.body.getReader(), decoder = new TextDecoder("utf-8", { fatal: true });
  let text = "", bytes = 0;
  try {
    for (;;) {
      const chunk = await abortable(reader.read(), signal);
      if (chunk.done) break;
      bytes += chunk.value.byteLength; budget.consume(chunk.value.byteLength);
      if (bytes > max) fail("A2A_LIMIT_EXCEEDED");
      text += decoder.decode(chunk.value, { stream: true });
    }
    text += decoder.decode();
    try { return JSON.parse(text); } catch { return fail("A2A_PROTOCOL_ERROR"); }
  } catch (error) { if (error instanceof A2AError) throw error; fail("A2A_PROTOCOL_ERROR"); }
  finally { void reader.cancel().catch(() => {}); reader.releaseLock(); }
}

export async function discoverA2A(endpoint: string, options: A2ADiscoverOptions = {}): Promise<A2ACard> {
  const base = safeURL(endpoint), cardURL = /\.json$/i.test(base.pathname) ? base : new URL("/.well-known/agent-card.json", base.origin);
  const headers = secureHeaders(cardURL.href, checkedHeaders(options.headers)), redactor = new Redactor(); redactor.add(headers);
  const budget = new Budget(options.signal);
  const card = await network(cardURL.href, { headers: { ...headers, Accept: "application/json", "A2A-Version": "1.0" } }, budget, requestTimeout(options.timeoutMs), (response, signal) => jsonBody(response, signal, budget, LIMIT.card));
  if (!object(card) || !Array.isArray(card.supportedInterfaces) || card.supportedInterfaces.length > 32) fail("A2A_UNSUPPORTED_VERSION");
  const endpointInfo = card.supportedInterfaces.find((item: any) => object(item) && item.protocolBinding === "JSONRPC" && item.protocolVersion === "1.0");
  if (!endpointInfo) fail("A2A_UNSUPPORTED_VERSION");
  const rpc = safeURL(string(endpointInfo.url, 4096));
  if (rpc.origin !== base.origin || redactor.text(rpc.href) !== rpc.href) fail("A2A_INVALID_URL");
  if (!object(card.capabilities) || (card.capabilities.streaming !== undefined && typeof card.capabilities.streaming !== "boolean")) fail("A2A_PROTOCOL_ERROR");
  if (card.capabilities.extensions !== undefined && (!Array.isArray(card.capabilities.extensions) || card.capabilities.extensions.some((extension: any) => !object(extension) || extension.required === true))) fail("A2A_UNSUPPORTED_EXTENSION");
  if (!Array.isArray(card.skills) || card.skills.length > 100 || !Array.isArray(card.defaultInputModes) || !Array.isArray(card.defaultOutputModes)
    || !card.defaultInputModes.includes("text/plain") || !card.defaultOutputModes.includes("text/plain")) fail("A2A_PROTOCOL_ERROR");
  return {
    name: redactor.safeText(string(card.name, 200), true), description: redactor.safeText(string(card.description, 4000, true), true), version: redactor.safeText(string(card.version, 100), true),
    protocolVersion: "1.0", rpcUrl: rpc.href, origin: rpc.origin, streaming: card.capabilities.streaming === true,
    skills: card.skills.map((skill: unknown) => { if (!object(skill)) fail("A2A_PROTOCOL_ERROR"); return { id: redactor.safeText(string(skill.id, 200), true), name: redactor.safeText(string(skill.name, 200), true), description: redactor.safeText(string(skill.description, 4000, true), true) }; }),
    ...(endpointInfo.tenant === undefined ? {} : { tenant: redactor.identifier(endpointInfo.tenant) }),
  };
}

function rpcResult(value: unknown, id: string): any {
  if (!object(value) || value.jsonrpc !== "2.0" || value.id !== id || ("result" in value) === ("error" in value)) fail("A2A_PROTOCOL_ERROR");
  if ("error" in value) fail("A2A_REMOTE_ERROR");
  return value.result;
}
async function eventStream(response: Response, signal: AbortSignal, budget: Budget, receive: (data: string, eventId?: string) => boolean): Promise<void> {
  if (!response.body || !/^text\/event-stream(?:\s*;|$)/i.test(response.headers.get("content-type") || "")) fail("A2A_PROTOCOL_ERROR");
  const reader = response.body.getReader(), decoder = new TextDecoder("utf-8", { fatal: true });
  let line = "", lineBytes = 0, frameBytes = 0, skipLF = false, data: string[] = [], eventId: string | undefined;
  function endLine(): boolean {
    frameBytes += lineBytes + 1;
    if (frameBytes > LIMIT.frame) fail("A2A_LIMIT_EXCEEDED");
    const current = line; line = ""; lineBytes = 0;
    if (!current) {
      const text = data.join("\n"), id = eventId;
      data = []; eventId = undefined; frameBytes = 0;
      return text ? receive(text, id) : false;
    }
    if (current.startsWith(":")) return false;
    const at = current.indexOf(":"), name = at < 0 ? current : current.slice(0, at);
    let value = at < 0 ? "" : current.slice(at + 1); if (value.startsWith(" ")) value = value.slice(1);
    if (name === "data") data.push(value);
    if (name === "id" && !value.includes("\0")) { if (value.length > 1024) fail("A2A_LIMIT_EXCEEDED"); eventId = value; }
    return false;
  }
  function consume(text: string): boolean {
    for (const character of text) {
      if (skipLF) { skipLF = false; if (character === "\n") continue; }
      if (character === "\r" || character === "\n") { skipLF = character === "\r"; if (endLine()) return true; }
      else { line += character; lineBytes += byteLength(character); if (lineBytes + frameBytes > LIMIT.frame) fail("A2A_LIMIT_EXCEEDED"); }
    }
    return false;
  }
  try {
    for (;;) {
      const chunk = await abortable(reader.read(), signal);
      if (chunk.done) { consume(decoder.decode()); return; } // SSE discards an unterminated final frame.
      budget.consume(chunk.value.byteLength);
      if (consume(decoder.decode(chunk.value, { stream: true }))) return;
    }
  } catch (error) { if (error instanceof A2AError) throw error; fail("A2A_PROTOCOL_ERROR"); }
  finally { void reader.cancel().catch(() => {}); reader.releaseLock(); }
}

const STATES = new Set(["TASK_STATE_UNSPECIFIED", "TASK_STATE_SUBMITTED", "TASK_STATE_WORKING", "TASK_STATE_INPUT_REQUIRED", "TASK_STATE_AUTH_REQUIRED", "TASK_STATE_COMPLETED", "TASK_STATE_FAILED", "TASK_STATE_CANCELED", "TASK_STATE_REJECTED"]);
const TERMINAL = new Set(["TASK_STATE_COMPLETED", "TASK_STATE_FAILED", "TASK_STATE_CANCELED", "TASK_STATE_REJECTED"]);
const INTERRUPTED = new Set(["TASK_STATE_INPUT_REQUIRED", "TASK_STATE_AUTH_REQUIRED"]);
function partText(parts: unknown): string {
  if (!Array.isArray(parts) || parts.length > 256) fail("A2A_PROTOCOL_ERROR");
  let output = "";
  for (const part of parts) {
    if (!object(part) || ["text", "raw", "url", "data"].filter(key => key in part).length !== 1) fail("A2A_PROTOCOL_ERROR");
    if ("text" in part) { output += string(part.text, LIMIT.text, true); if (byteLength(output) > LIMIT.text) fail("A2A_LIMIT_EXCEEDED"); }
    // File URLs/bytes and structured data are never dereferenced or executed.
  }
  return output;
}
class TaskText {
  taskId?: string;
  contextId?: string;
  state?: string;
  question = "";
  questionId = "";
  direct = false;
  private latestMessage = "";
  private artifacts = new Map<string, string>();
  private lastSnapshot = "";
  private lastStatus = "";
  constructor(private redactor: Redactor, private options: A2ARunOptions) {}
  identity(id: unknown, context: unknown, requireContext = false): void {
    const taskId = this.redactor.identifier(id);
    if (this.taskId && this.taskId !== taskId) fail("A2A_PROTOCOL_ERROR");
    this.taskId = taskId;
    if (context !== undefined || requireContext) {
      const contextId = this.redactor.identifier(context);
      if (this.contextId && this.contextId !== contextId) fail("A2A_PROTOCOL_ERROR");
      this.contextId = contextId;
    }
  }
  message(value: unknown): string {
    if (!object(value) || !["ROLE_USER", "ROLE_AGENT"].includes(value.role)) fail("A2A_PROTOCOL_ERROR");
    string(value.messageId, 1024);
    if (value.taskId !== undefined) this.identity(value.taskId, value.contextId);
    else if (value.contextId !== undefined) {
      const contextId = this.redactor.identifier(value.contextId);
      if (this.contextId && this.contextId !== contextId) fail("A2A_PROTOCOL_ERROR");
      this.contextId = contextId;
    }
    const text = partText(value.parts);
    if (value.role === "ROLE_AGENT") this.latestMessage = text;
    return text;
  }
  status(value: unknown): void {
    if (!object(value) || !STATES.has(value.state)) fail("A2A_PROTOCOL_ERROR");
    this.state = value.state;
    this.question = value.message === undefined ? "" : this.message(value.message);
    this.questionId = value.message?.messageId || value.timestamp || "";
    const key = `${this.taskId}:${this.state}`;
    if (key !== this.lastStatus) { this.lastStatus = key; notify(() => this.options.onStatus?.(this.state!, this.taskId)); }
  }
  task(value: unknown): void {
    if (!object(value)) fail("A2A_PROTOCOL_ERROR");
    this.identity(value.id, value.contextId);
    if (value.history !== undefined) {
      if (!Array.isArray(value.history) || value.history.length > 256) fail("A2A_PROTOCOL_ERROR");
      for (const message of value.history) this.message(message);
    }
    if (value.artifacts !== undefined) {
      if (!Array.isArray(value.artifacts) || value.artifacts.length > 256) fail("A2A_PROTOCOL_ERROR");
      const next = new Map<string, string>();
      for (const artifact of value.artifacts) {
        if (!object(artifact)) fail("A2A_PROTOCOL_ERROR");
        const id = string(artifact.artifactId, 1024); if (next.has(id)) fail("A2A_PROTOCOL_ERROR");
        next.set(id, partText(artifact.parts));
      }
      this.artifacts = next;
    }
    this.status(value.status); this.publish();
  }
  payload(value: unknown, streaming: boolean): void {
    if (!object(value)) fail("A2A_PROTOCOL_ERROR");
    const keys = ["task", "message", ...(streaming ? ["statusUpdate", "artifactUpdate"] : [])].filter(key => key in value);
    if (keys.length !== 1) fail("A2A_PROTOCOL_ERROR");
    const key = keys[0], data = value[key];
    if (key === "task") this.task(data);
    else if (key === "message") {
      if (this.taskId || !object(data) || data.role !== "ROLE_AGENT") fail("A2A_PROTOCOL_ERROR");
      this.message(data); this.direct = !this.taskId; this.publish();
    } else {
      if (!this.taskId || !object(data)) fail("A2A_PROTOCOL_ERROR");
      this.identity(data.taskId, data.contextId, true);
      if (key === "statusUpdate") this.status(data.status);
      else {
        if (!object(data.artifact) || (data.append !== undefined && typeof data.append !== "boolean") || (data.lastChunk !== undefined && typeof data.lastChunk !== "boolean")) fail("A2A_PROTOCOL_ERROR");
        const id = string(data.artifact.artifactId, 1024), text = partText(data.artifact.parts);
        this.artifacts.set(id, data.append ? (this.artifacts.get(id) || "") + text : text);
        if (this.artifacts.size > 256) fail("A2A_LIMIT_EXCEEDED");
      }
      this.publish();
    }
  }
  text(final = true): string {
    const artifactText = [...this.artifacts.values()].filter(Boolean).join("\n\n");
    const raw = artifactText || this.latestMessage;
    if (byteLength(raw) > LIMIT.text) fail("A2A_LIMIT_EXCEEDED");
    return this.redactor.safeText(raw, final);
  }
  private publish(): void {
    const text = this.text(this.direct || TERMINAL.has(this.state || ""));
    if (text !== this.lastSnapshot) { this.lastSnapshot = text; notify(() => this.options.onText?.(text)); }
  }
  stopped(): boolean { return this.direct || TERMINAL.has(this.state || "") || INTERRUPTED.has(this.state || ""); }
}

export async function runA2AText(card: A2ACard, prompt: string, options: A2ARunOptions = {}): Promise<{ text: string; taskId?: string }> {
  if (!object(card)) fail("A2A_PROTOCOL_ERROR");
  const url = safeURL(card.rpcUrl), timeoutMs = requestTimeout(options.timeoutMs);
  if (card.protocolVersion !== "1.0") fail("A2A_UNSUPPORTED_VERSION");
  if (url.origin !== card.origin || typeof card.streaming !== "boolean") fail("A2A_INVALID_URL");
  if (typeof prompt !== "string" || !prompt.trim() || byteLength(prompt) > 64 * 1024) fail("A2A_LIMIT_EXCEEDED");
  const budget = new Budget(options.signal), redactor = new Redactor(), task = new TaskText(redactor, options);
  const seenFrames = new Set<string>(); let frames = 0, interruptions = 0, authAttempts = 0;
  const headers = (streaming: boolean) => {
    let supplied: Record<string, string>;
    try { supplied = checkedHeaders(options.headers?.()); } catch { return fail("A2A_INVALID_HEADERS"); }
    secureHeaders(url.href, supplied);
    redactor.add(supplied);
    if (redactor.text(url.href) !== url.href || (card.tenant !== undefined && redactor.text(card.tenant) !== card.tenant)) fail("A2A_INVALID_URL");
    return { ...supplied, "Content-Type": "application/json", Accept: streaming ? "text/event-stream" : "application/json", "A2A-Version": "1.0" };
  };
  const params = (body: Record<string, unknown>) => ({ ...body, ...(card.tenant === undefined ? {} : { tenant: card.tenant }) });
  const message = (text: string) => params({ message: { messageId: randomUUID(), role: "ROLE_USER", parts: [{ text }], ...(task.taskId ? { taskId: task.taskId } : {}), ...(task.contextId ? { contextId: task.contextId } : {}) }, configuration: { acceptedOutputModes: ["text/plain"], historyLength: 16, returnImmediately: true } });
  let method = card.streaming ? "SendStreamingMessage" : "SendMessage", body = message(prompt);
  async function cancelKnownTask(): Promise<boolean> {
    if (!task.taskId) return false;
    try {
      const id = randomUUID(), cancelBudget = new Budget();
      const result = await network(url.href, { method: "POST", headers: headers(false), body: JSON.stringify({ jsonrpc: "2.0", id, method: "CancelTask", params: params({ id: task.taskId }) }) }, cancelBudget, 3000,
        async (response, signal) => rpcResult(await jsonBody(response, signal, cancelBudget), id));
      return object(result) && result.id === task.taskId && (!task.contextId || result.contextId === task.contextId) && result.status?.state === "TASK_STATE_CANCELED";
    } catch { return false; }
  }
  try {
    for (;;) {
      budget.left(); const id = randomUUID(), streaming = method === "SendStreamingMessage";
      let interruptedTransport = false, sawPayload = false;
      try {
        await network(url.href, { method: "POST", headers: headers(streaming), body: JSON.stringify({ jsonrpc: "2.0", id, method, params: body }) }, budget, timeoutMs, async (response, signal) => {
          if (streaming && /^text\/event-stream(?:\s*;|$)/i.test(response.headers.get("content-type") || "")) {
            await eventStream(response, signal, budget, (data, eventId) => {
              if (++frames > LIMIT.frames) fail("A2A_LIMIT_EXCEEDED");
              if (eventId) {
                const key = createHash("sha256").update(eventId).update("\0").update(data).digest("hex");
                if (seenFrames.has(key)) return false;
                seenFrames.add(key);
              }
              let value: unknown; try { value = JSON.parse(data); } catch { return fail("A2A_PROTOCOL_ERROR"); }
              task.payload(rpcResult(value, id), true); sawPayload = true; return task.stopped();
            });
          } else {
            const result = rpcResult(await jsonBody(response, signal, budget), id);
            if (streaming) fail("A2A_PROTOCOL_ERROR");
            if (method === "GetTask") task.task(result); else task.payload(result, false);
          }
        });
      } catch (error) {
        if (streaming && task.taskId && error instanceof A2AError && ["A2A_NETWORK_ERROR", "A2A_NETWORK_TIMEOUT"].includes(error.code)) interruptedTransport = true;
        else throw error;
      }
      if ((interruptedTransport || (streaming && !sawPayload)) && task.taskId) {
        method = "GetTask"; body = params({ id: task.taskId, historyLength: 16 }); continue;
      }
      if (task.direct || task.state === "TASK_STATE_COMPLETED") return { text: task.text(), ...(task.taskId ? { taskId: task.taskId } : {}) };
      if (task.state === "TASK_STATE_FAILED") fail("A2A_TASK_FAILED");
      if (task.state === "TASK_STATE_REJECTED") fail("A2A_TASK_REJECTED");
      if (task.state === "TASK_STATE_CANCELED") fail("A2A_TASK_CANCELED");
      if (!task.taskId) fail("A2A_PROTOCOL_ERROR");
      if (INTERRUPTED.has(task.state || "")) {
        if (++interruptions > 32) fail("A2A_LIMIT_EXCEEDED");
        const kind = task.state === "TASK_STATE_AUTH_REQUIRED" ? "auth" : "input";
        if (kind === "auth" && ++authAttempts > 3) fail("A2A_AUTHENTICATION_REQUIRED");
        if (!options.onInput) fail(kind === "auth" ? "A2A_AUTHENTICATION_REQUIRED" : "A2A_INPUT_REQUIRED");
        const question = redactor.safeText(task.question || (kind === "auth" ? "Authentication is required to continue this task." : "More input is required to continue this task."), true);
        const answer = await budget.human(() => options.onInput!(question, kind));
        if (answer === null) fail(kind === "auth" ? "A2A_AUTH_DECLINED" : "A2A_INPUT_DECLINED");
        if (typeof answer !== "string" || byteLength(answer) > 64 * 1024) fail("A2A_LIMIT_EXCEEDED");
        if (kind === "input") {
          if (!answer.trim() || redactor.text(answer) !== answer) fail("A2A_INPUT_DECLINED");
          method = card.streaming ? "SendStreamingMessage" : "SendMessage"; body = message(answer); continue;
        }
        // Authentication callback acknowledges out-of-band configuration. Its
        // returned text is intentionally never sent as a message or persisted.
        // A GetTask response that still needs auth asks the user again; the
        // client never silently polls an unauthorized task for five minutes.
      } else if (!streaming && !interruptedTransport) await pause(1000, budget);
      method = "GetTask"; body = params({ id: task.taskId, historyLength: 16 });
    }
  } catch (error) {
    const failure = error instanceof A2AError ? error : new A2AError("A2A_PROTOCOL_ERROR");
    if (!TERMINAL.has(task.state || "")) failure.cancelConfirmed = await cancelKnownTask();
    else if (task.state === "TASK_STATE_CANCELED") failure.cancelConfirmed = true;
    throw failure;
  }
}
