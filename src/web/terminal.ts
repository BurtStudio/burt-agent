/**
 * Authenticated terminal WebSocket server using a child bash process.
 */

import http from "node:http";
import type { IncomingMessage } from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import { spawn } from "node:child_process";
import { isAbsolute, relative, resolve } from "node:path";
import { realpathSync, statSync } from "node:fs";
import { safeWorkspacePath } from "./workspace.js";
import { AUTH_CHALLENGE, type WebAccessPolicy } from "./access.js";

export interface TerminalSession {
  id: string;
  cwd: string;
  proc: ReturnType<typeof spawn>;
}

const sessions = new Map<string, TerminalSession>();

export function terminalDirectory(cwd: string, requested = "."): string | null {
  try {
    const root = realpathSync(cwd);
    const rel = isAbsolute(requested) ? relative(root, resolve(requested)) : requested;
    const candidate = safeWorkspacePath(root, rel);
    if (!candidate || !statSync(candidate).isDirectory()) return null;
    const actual = realpathSync(candidate);
    return safeWorkspacePath(root, relative(root, actual)) === actual ? actual : null;
  } catch { return null; }
}

export function attachTerminalServer(
  server: http.Server,
  cwd: string,
  access: WebAccessPolicy,
): WebSocketServer {
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    const denied = access.authorize(req, true);
    if (denied !== null) {
      socket.end(`HTTP/1.1 ${denied} ${denied === 401 ? "Unauthorized" : "Forbidden"}\r\nConnection: close\r\nContent-Length: 0\r\n${denied === 401 ? `WWW-Authenticate: ${AUTH_CHALLENGE}\r\n` : ""}\r\n`);
      return;
    }
    try {
      if (new URL(req.url ?? "/", "http://localhost").pathname !== "/terminal") {
        socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
        return;
      }
      wss.handleUpgrade(req, socket, head, ws => wss.emit("connection", ws, req));
    } catch { socket.destroy(); }
  });

  wss.on("connection", (ws: WebSocket, req: IncomingMessage) => {
    const url = new URL(req.url ?? "/", `http://localhost`);
    const sessionId = url.searchParams.get("id") ?? crypto.randomUUID();
    const absCwd = terminalDirectory(cwd, url.searchParams.get("cwd") ?? undefined);
    if (!absCwd) { ws.close(1008, "Invalid terminal directory"); return; }

    const proc = spawn("/bin/bash", ["--login"], {
      cwd: absCwd,
      env: { ...process.env, TERM: "xterm-256color" },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const session: TerminalSession = { id: sessionId, cwd: absCwd, proc };
    sessions.set(sessionId, session);
    proc.on("error", () => {
      sessions.delete(sessionId);
      if (ws.readyState === WebSocket.OPEN) ws.close(1011, "Terminal unavailable");
    });
    proc.on("spawn", () => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "ready", sessionId }));
      else proc.kill("SIGTERM");
    });

    proc.stdout?.on("data", (data: Buffer) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "data", data: data.toString() }));
      }
    });

    proc.stderr?.on("data", (data: Buffer) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "data", data: data.toString() }));
      }
    });

    proc.on("exit", (code) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "exit", code }));
      }
      sessions.delete(sessionId);
    });

    ws.on("message", (msg: Buffer) => {
      try {
        const data = JSON.parse(msg.toString());
        if (data.type === "data" && typeof data.data === "string") {
          // xterm sends CR for Enter, while Bash reads lines from a pipe.
          proc.stdin?.write(data.data.replace(/\r\n?/g, "\n"));
        } else if (data.type === "resize") {
          // node-pty would handle this; with spawn we can't easily resize
        }
      } catch {
        /* ignore */
      }
    });

    ws.on("close", () => {
      proc.kill("SIGTERM");
      sessions.delete(sessionId);
    });

  });

  return wss;
}
