import { VERSION } from "../version.js";
import { randomUUID } from "node:crypto";
import { CodexRpc, connectCodexTransport, type CodexNotification, type RpcId } from "./codex-rpc.js";
import { commandActivity } from "./tool-activity.js";

interface Status { type: string; activeFlags?: string[] }
interface Item { id: string; type: string; text?: string; content?: { type: string; text?: string }[]; command?: string; commandActions?: { type: string }[]; cwd?: string; status?: string; changes?: { path: string; kind?: unknown }[] }
interface Turn { id: string; status: string; items?: Item[] }
interface Thread { id: string; name?: string; preview: string; cwd: string; model?: string; modelProvider: string; reasoningEffort?: string; status: Status; turns?: Turn[] }
interface Page<T> { data: T[]; nextCursor?: string | null }
interface Model { id: string; model: string; displayName: string; supportedReasoningEfforts?: { reasoningEffort: string }[]; defaultReasoningEffort?: string }
interface Approval { id: RpcId; key: string; threadId: string; turnId: string; method: string; itemId?: string; params: Record<string, unknown> }
const LIST_OPTIONS = { currentAccountOnly: true, modelProviders: [], sourceKinds: ["appServer", "cli", "vscode", "exec", "unknown"], useStateDbOnly: true };
const APPROVALS = new Set(["item/commandExecution/requestApproval", "item/fileChange/requestApproval", "item/permissions/requestApproval"]);
const asString = (value: unknown) => typeof value === "string" ? value : undefined;

function publicThread(thread: Thread) {
  return { id: thread.id, name: thread.name || thread.preview?.slice(0, 160), cwd: thread.cwd, model: thread.model, reasoningEffort: thread.reasoningEffort, status: thread.status };
}
function visibleItem(item: Item) {
  if (item.type === "userMessage") return { id: item.id, type: item.type, text: item.content?.filter(part => part.type === "text").map(part => part.text).join("\n") };
  if (item.type === "agentMessage") return { id: item.id, type: item.type, text: item.text };
  if (item.type === "commandExecution") {
    const actions = new Set(Array.isArray(item.commandActions) ? item.commandActions.map(action => action.type) : []);
    const [first] = actions;
    const action = actions.size === 1 && (first === "listFiles" || first === "read" || first === "search") ? first : commandActivity(item.command);
    return { id: item.id, type: item.type, status: item.status, text: item.command, action };
  }
  if (item.type === "fileChange") return { id: item.id, type: item.type, status: item.status, text: item.changes?.map(change => change.path).join("\n") };
  return null;
}

export class CodexBridge {
  private connection?: Promise<CodexRpc>;
  private rpc?: CodexRpc;
  private closing = false;
  private subscribers = new Set<(event: object) => void>();
  private approvals = new Map<string, Approval>();
  private items = new Map<string, Item>();
  private turns = new Map<string, string>();
  private loaded = new Set<string>();
  private visibleThreads = new Set<string>();
  private localThreads = new Set<string>();
  private attachInFlight = new Map<string, Promise<void>>();
  private sending = new Set<string>();

  constructor(private readonly transport = connectCodexTransport, private readonly onLocalThread: (id: string) => void = () => {}, localThreads: string[] = []) {
    this.localThreads = new Set(localThreads);
  }

  async connect(): Promise<CodexRpc> {
    return this.connection ??= this.open().catch(error => { this.connection = undefined; throw error; });
  }

  private async open() {
    const transport = await this.transport();
    if (this.closing) { transport.close(); throw new Error("CODEX_DISCONNECTED"); }
    const rpc = new CodexRpc(transport, message => this.onMessage(message), () => this.disconnected());
    try {
      await rpc.call("initialize", { clientInfo: { name: "burt", title: "Burt", version: VERSION } });
      rpc.send({ method: "initialized", params: {} });
      this.rpc = rpc;
      return rpc;
    } catch (error) { rpc.close(); throw error; }
  }

  close() { this.closing = true; this.rpc?.close(); }

  private disconnected() {
    this.connection = undefined;
    this.rpc = undefined;
    this.approvals.clear(); this.items.clear(); this.turns.clear(); this.loaded.clear(); this.visibleThreads.clear();
    this.broadcast({ type: "disconnected" });
  }
  subscribe(listener: (event: object) => void) {
    this.subscribers.add(listener);
    return () => { this.subscribers.delete(listener); };
  }
  private broadcast(event: object) { for (const listener of this.subscribers) listener(event); }

  async threads(archived: boolean, cursor?: string, includedThreadIds?: string[]) {
    const rpc = await this.connect();
    const page = await rpc.call<Page<Thread>>("thread/list", { ...LIST_OPTIONS, archived, cursor, includedThreadIds, limit: 40, sortKey: "updated_at" });
    for (const thread of page.data) this.visibleThreads.add(thread.id);
    return { mode: rpc.transport.mode, threads: page.data.map(publicThread), nextCursor: page.nextCursor ?? null };
  }

  private async thread(id: string, archived = false): Promise<Thread> {
    const rpc = await this.connect();
    // Restrict all operations, including history reads, to this account's catalog.
    const page = await rpc.call<Page<Thread>>("thread/list", { ...LIST_OPTIONS, archived, includedThreadIds: [id], limit: 1 });
    if (page.data[0]?.id !== id) throw new Error("CODEX_THREAD_MISSING");
    this.visibleThreads.add(id);
    return page.data[0];
  }

  async history(id: string, archived: boolean, cursor?: string) {
    const thread = await this.thread(id, archived);
    const rpc = await this.connect();
    const history = await rpc.call<Page<Turn>>("thread/turns/list", { threadId: id, itemsView: "full", sortDirection: "desc", limit: 24, cursor });
    const turns = history.data.map(turn => ({ id: turn.id, status: turn.status, items: (turn.items ?? []).map(visibleItem).filter(item => item !== null) }));
    const active = !archived && thread.status?.type === "active" ? this.turns.get(id) ?? turns.find(turn => turn.status === "inProgress")?.id : undefined;
    if (active) this.turns.set(id, active);
    return { thread: publicThread(thread), turns, active, nextCursor: history.nextCursor ?? null, approvals: this.pending(id),
      canContinue: !archived && (rpc.transport.mode === "shared" || this.localThreads.has(id)) };
  }

  async models(id?: string) {
    const provider = id ? (await this.thread(id)).modelProvider : undefined;
    const rpc = await this.connect();
    const page = await rpc.call<Page<Model>>("model/list", { modelProvider: provider, includeHidden: false, limit: 100 });
    return { models: page.data.map(model => ({ id: model.model, label: model.displayName, effort: model.defaultReasoningEffort,
      efforts: model.supportedReasoningEfforts?.map(option => option.reasoningEffort) ?? [] })) };
  }

  private rememberLocal(id: string) { this.onLocalThread(id); this.localThreads.add(id); }

  async create(cwd: string) {
    const rpc = await this.connect();
    const { thread } = await rpc.call<{ thread: Thread }>("thread/start", { cwd });
    if (rpc.transport.mode === "local") this.rememberLocal(thread.id);
    this.visibleThreads.add(thread.id);
    this.loaded.add(thread.id);
    return { thread: publicThread(thread) };
  }

  private attach(id: string, rpc: CodexRpc) {
    if (this.loaded.has(id)) return Promise.resolve();
    const existing = this.attachInFlight.get(id);
    if (existing) return existing;
    const promise = rpc.call("thread/resume", { threadId: id, excludeTurns: true }).then(() => { this.loaded.add(id); })
      .finally(() => { this.attachInFlight.delete(id); });
    this.attachInFlight.set(id, promise);
    return promise;
  }

  async openThread(id: string, takeover = false) {
    const thread = await this.thread(id);
    const rpc = await this.connect();
    if (rpc.transport.mode !== "shared" && !this.localThreads.has(id) && !takeover) throw new Error("CODEX_HANDOFF_REQUIRED");
    await this.attach(id, rpc);
    if (rpc.transport.mode === "local" && takeover) this.rememberLocal(id);
    return { thread: publicThread(thread) };
  }

  async send(id: string, text: string, model?: string, effort?: string) {
    if (this.sending.has(id)) throw new Error("CODEX_BUSY");
    this.sending.add(id);
    try {
      const thread = await this.thread(id);
      const rpc = await this.connect();
      if (thread.status?.type === "active" || this.turns.has(id)) throw new Error("CODEX_BUSY");
      if (model || effort) {
        const selected = (await this.models(id)).models.find(choice => choice.id === model);
        if (!selected || (effort && !selected.efforts.includes(effort))) throw new Error("CODEX_MODEL_UNAVAILABLE");
      }
      await this.openThread(id);
      const result = await rpc.call<{ turn: Turn }>("turn/start", { threadId: id, input: [{ type: "text", text, text_elements: [] }], model, effort });
      return { turnId: result.turn.id };
    } finally { this.sending.delete(id); }
  }

  async stop(id: string, turnId: string) {
    const thread = await this.thread(id);
    const rpc = await this.connect();
    if (thread.status?.type !== "active") throw new Error("CODEX_TURN_CHANGED");
    if (rpc.transport.mode !== "shared" && !this.localThreads.has(id)) throw new Error("CODEX_HANDOFF_REQUIRED");
    const current = this.turns.get(id) ?? (await this.history(id, false)).active;
    if (turnId !== current) throw new Error("CODEX_TURN_CHANGED");
    await rpc.call("turn/interrupt", { threadId: id, turnId });
  }

  private pending(id: string) {
    return [...this.approvals.values()].filter(request => request.threadId === id).map(request => {
      const { key, method, turnId, params, itemId } = request;
      const item = itemId ? this.items.get(`${id}/${itemId}`) : undefined;
      return { key, type: method.split("/")[1], turnId, itemId, reason: asString(params.reason), cwd: asString(params.cwd) ?? item?.cwd,
        command: asString(params.command) ?? item?.command, changes: item?.changes?.map(change => change.path),
        permissions: params.permissions, network: params.networkApprovalContext };
    });
  }

  async decide(id: string, key: string, allow: boolean) {
    await this.thread(id);
    const rpc = await this.connect();
    const request = this.approvals.get(key);
    if (!request || request.threadId !== id) throw new Error("CODEX_APPROVAL_CHANGED");
    const { method, params } = request;
    const result = method === "item/permissions/requestApproval"
      ? { permissions: allow ? params.permissions : {}, scope: "turn" }
      : { decision: allow ? "accept" : "decline" };
    const choices = params.availableDecisions;
    if (method !== "item/permissions/requestApproval" && Array.isArray(choices) && !choices.includes(result.decision)) throw new Error("CODEX_APPROVAL_CHANGED");
    rpc.send({ id: request.id, result });
    this.approvals.delete(key);
    this.broadcast({ type: "approvals", threadId: id, approvals: this.pending(id) });
  }

  private onMessage({ method, params = {}, id }: CodexNotification) {
    const threadId = asString(params.threadId);
    const turnId = asString(params.turnId);
    if (id !== undefined) {
      if (threadId && turnId && this.visibleThreads.has(threadId) && APPROVALS.has(method)) {
        if (![...this.approvals.values()].some(request => request.id === id)) {
          const key = randomUUID();
          this.approvals.set(key, { id, key, threadId, turnId, method, params, itemId: asString(params.itemId) });
        }
        this.broadcast({ type: "approvals", threadId, approvals: this.pending(threadId) });
      } else if (this.rpc?.transport.mode === "local") {
        this.rpc.send({ id, error: { code: -32601, message: "This request is not supported in Burt" } });
        if (threadId) this.broadcast({ type: "unsupported", threadId });
      }
      return;
    }
    if (["thread/started", "thread/archived", "thread/unarchived", "thread/deleted", "thread/name/updated"].includes(method)) {
      this.broadcast({ type: "catalog" }); return;
    }
    if (!threadId || !this.visibleThreads.has(threadId)) return;
    if (method === "thread/closed") this.loaded.delete(threadId);
    if (method === "thread/status/changed") this.broadcast({ type: "status", threadId, status: params.status });
    if (method === "thread/tokenUsage/updated" && turnId) {
      const { totalTokens } = (params.tokenUsage as { total?: { totalTokens?: number } } | undefined)?.total ?? {};
      if (typeof totalTokens === "number" && Number.isSafeInteger(totalTokens) && totalTokens >= 0) {
        this.broadcast({ type: "tokens", threadId, turnId, total: totalTokens });
      }
    }
    if (method === "item/started" || method === "item/completed") {
      const item = params.item as Item | undefined;
      if (!item || !turnId) return;
      if (method === "item/started" && ["commandExecution", "fileChange"].includes(item.type)) this.items.set(`${threadId}/${item.id}`, item);
      if (method === "item/completed") this.items.delete(`${threadId}/${item.id}`);
      const visible = visibleItem(item);
      if (visible) this.broadcast({ type: "item", threadId, turnId, item: visible });
    }
    if (method === "item/agentMessage/delta" && typeof params.delta === "string") {
      this.broadcast({ type: "delta", threadId, turnId, itemId: params.itemId, delta: params.delta });
    }
    if (method === "turn/started" || method === "turn/completed") {
      const turn = params.turn as Turn | undefined;
      if (!turn?.id) return;
      if (method === "turn/started") this.turns.set(threadId, turn.id);
      else if (this.turns.get(threadId) === turn.id) this.turns.delete(threadId);
      this.broadcast({ type: method === "turn/started" ? "started" : "completed", threadId, turnId: turn.id, status: turn.status });
      if (method === "turn/completed") this.clearApprovals(threadId, request => request.turnId === turn.id);
    }
    if (method === "serverRequest/resolved") this.clearApprovals(threadId, request => request.id === params.requestId);
  }

  private clearApprovals(id: string, check: (request: Approval) => boolean) {
    for (const [key, request] of this.approvals) if (request.threadId === id && check(request)) this.approvals.delete(key);
    this.broadcast({ type: "approvals", threadId: id, approvals: this.pending(id) });
  }
}
