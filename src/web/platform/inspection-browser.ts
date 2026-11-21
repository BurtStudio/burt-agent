/** Reusable Chrome process. Job-specific state belongs only to BrowserContexts. */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface InspectionBrowser {
  readonly executable: string;
  readonly pid: number | undefined;
  readonly healthy: boolean;
  send(method: string, params?: Record<string, unknown>, sessionId?: string, timeoutMs?: number, signal?: AbortSignal): Promise<any>;
  onEvent(listener: (message: any) => void): () => void;
  onFailure(listener: (error: Error) => void): () => void;
  close(): Promise<void>;
}
type Factory = (executable: string, signal: AbortSignal) => Promise<InspectionBrowser>;
const asError = (value: unknown) => value instanceof Error ? value : new Error(String(value));

async function terminate(child: ChildProcess): Promise<void> {
  const exited = () => !child.pid || child.exitCode !== null || child.signalCode !== null;
  if (exited()) return;
  const wait = (ms: number) => new Promise<void>(resolve => {
    if (exited()) { resolve(); return; }
    const done = () => { clearTimeout(timer); child.removeListener("exit", done); resolve(); };
    const timer = setTimeout(done, ms); child.once("exit", done);
  });
  child.kill("SIGTERM"); await wait(2000);
  if (!exited()) { child.kill("SIGKILL"); await wait(2000); }
  if (!exited()) throw new Error("Chrome did not exit after inspection cleanup; browser worker remains unavailable");
}

export async function launchInspectionBrowser(executable: string, signal: AbortSignal): Promise<InspectionBrowser> {
  signal.throwIfAborted();
  const profile = mkdtempSync(join(tmpdir(), "burt-inspect-"));
  let child: ChildProcess;
  try {
    child = spawn(executable, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check",
      "--disable-extensions", "--disable-gpu", "--hide-scrollbars", "--mute-audio", "--disable-background-networking", "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
  } catch (error) { rmSync(profile, { recursive: true, force: true }); throw error; }
  let ws: WebSocket | undefined, fatal: Error | null = null, closing = false;
  let closePromise: Promise<void> | undefined;
  let nextId = 1;
  const events = new Set<(message: any) => void>(), failures = new Set<(error: Error) => void>();
  const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void; cleanup: () => void }>();
  const fail = (error: Error) => {
    const first = !fatal; fatal ??= error;
    for (const item of pending.values()) { item.cleanup(); item.reject(error); }
    pending.clear();
    if (first && !closing) for (const listener of failures) listener(error);
  };
  const exit = (code: number | null) => fail(new Error(`Chrome exited (${code})`));
  const error = (value: Error) => fail(value);
  child.on("exit", exit); child.on("error", error);
  const browser: InspectionBrowser = {
    executable, pid: child.pid,
    get healthy() { return !fatal && !closing && ws?.readyState === WebSocket.OPEN; },
    send(method, params = {}, sessionId, timeoutMs = 12000, commandSignal) {
      return new Promise((resolve, reject) => {
        if (commandSignal?.aborted) { reject(commandSignal.reason); return; }
        if (fatal || closing || ws?.readyState !== WebSocket.OPEN) { reject(fatal ?? new Error("Inspection browser is unavailable")); return; }
        const id = nextId++;
        const cleanup = () => { clearTimeout(timer); commandSignal?.removeEventListener("abort", abort); };
        const abort = () => { pending.delete(id); cleanup(); reject(asError(commandSignal?.reason)); };
        const timer = setTimeout(() => { pending.delete(id); cleanup(); reject(new Error(`DevTools command timed out: ${method}`)); }, Math.max(1, Math.min(12000, timeoutMs)));
        commandSignal?.addEventListener("abort", abort, { once: true });
        pending.set(id, { resolve, reject, cleanup });
        if (commandSignal?.aborted) { abort(); return; }
        try { ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })); }
        catch (value) { pending.delete(id); cleanup(); reject(value); }
      });
    },
    onEvent(listener) { events.add(listener); return () => events.delete(listener); },
    onFailure(listener) {
      failures.add(listener);
      if (fatal) listener(fatal);
      return () => failures.delete(listener);
    },
    close() {
      if (closePromise) return closePromise;
      closing = true;
      closePromise = (async () => {
        fail(new Error("Inspection browser closed"));
        events.clear(); failures.clear();
        if (ws) { ws.onmessage = null; ws.onclose = null; ws.onerror = null; try { ws.close(); } catch { /* process termination closes the transport */ } }
        await terminate(child);
        child.removeListener("exit", exit); child.removeListener("error", error);
        rmSync(profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      })();
      return closePromise;
    },
  };
  try {
    const endpoint = await new Promise<string>((resolve, reject) => {
      let stderr = "";
      const cleanup = () => { clearTimeout(timer); signal.removeEventListener("abort", abort); child.stderr?.removeListener("data", data); failures.delete(rejectStartup); };
      const rejectStartup = (value: Error) => { cleanup(); reject(value); };
      const abort = () => { cleanup(); reject(signal.reason); };
      const timer = setTimeout(() => { cleanup(); reject(new Error("Chrome did not start in time")); }, 15000);
      const data = (chunk: Buffer) => {
        stderr = (stderr + chunk.toString()).slice(-16000);
        const match = /DevTools listening on (ws:\/\/\S+)/.exec(stderr);
        if (match) { cleanup(); resolve(match[1]); }
      };
      failures.add(rejectStartup); signal.addEventListener("abort", abort, { once: true }); child.stderr!.on("data", data);
      if (signal.aborted) abort(); else if (fatal) { cleanup(); reject(fatal); }
    });
    signal.throwIfAborted();
    ws = new WebSocket(endpoint);
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => { clearTimeout(timer); signal.removeEventListener("abort", abort); failures.delete(rejectOpen); };
      const rejectOpen = (value: Error) => { cleanup(); reject(value); };
      const abort = () => rejectOpen(asError(signal.reason));
      const timer = setTimeout(() => rejectOpen(new Error("Could not connect to Chrome")), 10000);
      ws!.onopen = () => { cleanup(); resolve(); };
      ws!.onerror = () => rejectOpen(new Error("Could not connect to Chrome"));
      ws!.onclose = () => rejectOpen(new Error("Chrome closed the inspection connection"));
      failures.add(rejectOpen); signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort(); else if (fatal) rejectOpen(fatal);
    });
    signal.throwIfAborted();
    ws.onclose = () => fail(new Error("Chrome closed the inspection connection"));
    ws.onerror = () => fail(new Error("Chrome inspection connection failed"));
    ws.onmessage = event => {
      let message;
      try { message = JSON.parse(String(event.data)); }
      catch { fail(new Error("Invalid DevTools response")); return; }
      const item = message.id ? pending.get(message.id) : null;
      if (item) {
        pending.delete(message.id); item.cleanup();
        if (message.error) item.reject(new Error(message.error.message)); else item.resolve(message.result);
      } else {
        try { for (const listener of events) listener(message); }
        catch (value) { fail(asError(value)); }
      }
    };
    return browser;
  } catch (value) {
    // A failed launch must settle only after the process/profile are cleaned.
    try { await browser.close(); }
    catch (cleanupError) { throw Object.assign(new Error("Inspection browser startup cleanup failed"), { code: "INSPECTION_CLEANUP_FAILED", cause: cleanupError }); }
    throw value;
  }
}

/** FIFO ownership lives in inspection-queue; this pool owns one reusable process. */
export class InspectionBrowserPool {
  private current: InspectionBrowser | null = null;
  private opening: Promise<InspectionBrowser> | null = null;
  private closing: Promise<void> | null = null;
  private blocked: Error | null = null;
  private idle?: ReturnType<typeof setTimeout>;
  constructor(private factory: Factory = launchInspectionBrowser, private idleMs = 30_000) {}

  async acquire(executable: string, signal: AbortSignal): Promise<InspectionBrowser> {
    this.clearIdle();
    signal.throwIfAborted();
    if (this.blocked) throw this.blocked;
    if (this.closing) await this.closing;
    signal.throwIfAborted();
    if (this.current && (this.current.executable !== executable || !this.current.healthy)) await this.discard(this.current);
    if (this.current) return this.current;
    if (!this.opening) {
      this.opening = this.factory(executable, signal).then(browser => { this.current = browser; return browser; });
    }
    try { return await this.opening; }
    catch (error) {
      if ((error as { code?: string })?.code === "INSPECTION_CLEANUP_FAILED") this.blocked = asError(error);
      throw error;
    }
    finally { this.opening = null; }
  }

  release(browser: InspectionBrowser): void {
    this.clearIdle();
    if (this.current !== browser || this.closing) return;
    this.idle = setTimeout(() => { void this.discard(browser).catch(() => { /* retained rejected closing state blocks unsafe reuse */ }); }, this.idleMs);
    this.idle.unref?.();
  }

  async discard(browser: InspectionBrowser): Promise<void> {
    this.clearIdle();
    if (this.current !== browser) { await browser.close(); return; }
    if (!this.closing) this.closing = browser.close();
    await this.closing;
    if (this.current === browser) this.current = null;
    this.closing = null;
  }

  async close(): Promise<void> {
    this.clearIdle();
    const browser = this.current ?? (this.opening ? await this.opening : null);
    if (browser) await this.discard(browser);
    else if (this.closing) await this.closing;
  }

  private clearIdle(): void { if (this.idle) clearTimeout(this.idle); this.idle = undefined; }
}

export const inspectionBrowserPool = new InspectionBrowserPool();
