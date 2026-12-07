import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { WebSocket } from "ws";

export type RpcId = number | string;
export type CodexMode = "shared" | "local";
export interface CodexTransport {
  mode: CodexMode;
  send(message: string): void;
  listen(receive: (message: string) => void, closed: () => void): void;
  close(): void;
}

const BUNDLED_CODEX = "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex";

export async function connectCodexTransport(): Promise<CodexTransport> {
  const socket = join(process.env.CODEX_HOME || join(homedir(), ".codex"), "app-server-control", "app-server-control.sock");
  const info = statSync(socket, { throwIfNoEntry: false });
  if (info?.isSocket() && info.uid === process.getuid?.()) {
    const ws = new WebSocket(`ws+unix://${socket}:/`, { handshakeTimeout: 2500, maxPayload: 32 * 1024 * 1024 });
    const opened = await new Promise<boolean>(resolve => {
      ws.once("open", () => resolve(true));
      ws.once("error", () => resolve(false));
    });
    if (opened) return {
      mode: "shared",
      send: message => ws.send(message),
      listen(receive, closed) { ws.on("message", data => receive(data.toString())); ws.on("close", closed); ws.on("error", closed); },
      close: () => ws.terminate(),
    };
    ws.terminate();
  }

  // Launch the existing desktop bundle's binary. It manages its own account and policy.
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("BURT_") || key.startsWith("LLM_")) delete env[key];
  const child = spawn(BUNDLED_CODEX, ["app-server", "--listen", "stdio://"], { env, stdio: ["pipe", "pipe", "ignore"] });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  return {
    mode: "local",
    send: message => { child.stdin.write(message + "\n"); },
    listen(receive, closed) {
      lines.on("line", receive);
      child.once("error", closed);
      child.once("exit", closed);
      child.stdin.on("error", closed);
      lines.once("close", closed);
    },
    close() { lines.close(); child.stdin.end(); child.kill(); },
  };
}

export interface CodexNotification { method: string; params?: Record<string, unknown>; id?: RpcId }

export class CodexRpc {
  private sequence = 0;
  private closed = false;
  private pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();

  constructor(readonly transport: CodexTransport, notify: (notice: CodexNotification) => void, onClose: () => void) {
    transport.listen(line => {
      let message;
      try { message = JSON.parse(line); } catch { return; }
      if (!message || typeof message !== "object") return;
      if (typeof message.method === "string") { notify(message); return; }
      const request = this.pending.get(message.id);
      if (!request) return;
      this.pending.delete(message.id);
      clearTimeout(request.timer);
      if (message.error) request.reject(new Error("CODEX_RPC_REJECTED"));
      else request.resolve(message.result);
    }, () => {
      if (this.closed) return;
      this.close();
      onClose();
    });
  }

  call<T>(method: string, params: object = {}): Promise<T> {
    if (this.closed) return Promise.reject(new Error("CODEX_DISCONNECTED"));
    return new Promise<T>((resolve, reject) => {
      const id = ++this.sequence;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("CODEX_TIMEOUT"));
      }, 15_000);
      this.pending.set(id, { resolve: value => resolve(value as T), reject, timer });
      try { this.send({ id, method, params }); }
      catch {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(new Error("CODEX_DISCONNECTED"));
      }
    });
  }

  send(message: object) {
    if (this.closed) throw new Error("CODEX_DISCONNECTED");
    this.transport.send(JSON.stringify({ jsonrpc: "2.0", ...message }));
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.transport.close();
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(new Error("CODEX_DISCONNECTED"));
    }
    this.pending.clear();
  }
}
