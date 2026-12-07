import { readFileSync, renameSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { CodexBridge } from "./codex-bridge.js";

const ID = /^[A-Za-z0-9_-]{1,128}$/;
const CONVERSATION = /^\/api\/codex\/threads\/([A-Za-z0-9_-]{1,128})(?:\/(open|turns|stop|approval|models))?$/;
const ERROR_STATUS: Record<string, number> = {
  CODEX_THREAD_MISSING: 404, CODEX_MODEL_UNAVAILABLE: 400, CODEX_BAD_REQUEST: 400,
  CODEX_BUSY: 409, CODEX_HANDOFF_REQUIRED: 409, CODEX_TURN_CHANGED: 409, CODEX_APPROVAL_CHANGED: 409,
  CODEX_RPC_REJECTED: 502, CODEX_TIMEOUT: 504, CODEX_DISCONNECTED: 503,
};

function field(value: unknown, max: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > max) throw new Error("CODEX_BAD_REQUEST");
  return value;
}

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const part of req) {
    const chunk = Buffer.from(part);
    size += chunk.length;
    if (size > 65_536) throw new Error("CODEX_BAD_REQUEST");
    chunks.push(chunk);
  }
  try {
    const obj = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (obj && typeof obj === "object" && !Array.isArray(obj)) return obj;
  } catch { /* Bad JSON is handled below. */ }
  throw new Error("CODEX_BAD_REQUEST");
}

export function codexDesktopRoutes(dataDir: string, workspace: (id: string) => string | undefined) {
  const file = join(dataDir, "codex-chats.json");
  const managed = new Set<string>();
  try {
    const ids: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (Array.isArray(ids)) for (const id of ids) if (typeof id === "string" && ID.test(id)) managed.add(id);
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  const bridge = new CodexBridge(undefined, id => {
    // Write before publishing a new managed thread to this Burt instance.
    const ids = [...new Set([...managed, id])];
    writeFileSync(file + ".new", JSON.stringify(ids), { mode: 0o600 });
    renameSync(file + ".new", file);
    managed.add(id);
  }, [...managed]);
  const clients = new Set<ServerResponse>();
  const send = (res: ServerResponse, status: number, data: unknown) => {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
    res.end(JSON.stringify(data));
  };
  return {
    close() { for (const client of clients) client.end(); bridge.close(); },
    async handle(req: IncomingMessage, res: ServerResponse, url: URL) {
      const path = url.pathname;
      try {
        const cursor = url.searchParams.get("cursor") || undefined;
        if (cursor && cursor.length > 1024) throw new Error("CODEX_BAD_REQUEST");
        const archived = url.searchParams.get("archived") === "1";
        if (path === "/api/codex/events" && req.method === "GET") {
          await bridge.connect();
          if (res.destroyed) return;
          res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no" });
          res.write("data: {\"type\":\"connected\"}\n\n");
          clients.add(res);
          const dispose = bridge.subscribe(event => {
            if (res.writableLength > 256 * 1024) return res.end();
            res.write(`data: ${JSON.stringify(event)}\n\n`);
          });
          const ping = setInterval(() => res.write(": ping\n\n"), 20_000);
          res.once("close", () => { clients.delete(res); clearInterval(ping); dispose(); });
          return;
        }
        if (path === "/api/codex/models" && req.method === "GET") return send(res, 200, await bridge.models());
        if (path === "/api/codex/threads") {
          if (req.method === "GET") {
            const included = url.searchParams.get("ids")?.split(",");
            if (included && (cursor || included.length > 40 || included.some(id => !ID.test(id)))) throw new Error("CODEX_BAD_REQUEST");
            return send(res, 200, await bridge.threads(archived, cursor, included));
          }
          if (req.method !== "POST") return res.writeHead(405).end();
          const { projectId } = await body(req);
          const cwd = workspace(field(projectId, 128));
          if (!cwd) throw new Error("CODEX_BAD_REQUEST");
          return send(res, 201, await bridge.create(cwd));
        }
        const match = CONVERSATION.exec(path);
        if (!match) return res.writeHead(404).end();
        const [, id, action] = match;
        if (!action && req.method === "GET") return send(res, 200, await bridge.history(id, archived, cursor));
        if (action === "models" && req.method === "GET") return send(res, 200, await bridge.models(id));
        if (req.method !== "POST") return res.writeHead(405).end();
        const data = await body(req);
        if (action === "open") return send(res, 200, await bridge.openThread(id, data.handoff === true));
        if (action === "turns") return send(res, 201, await bridge.send(id, field(data.text, 16000),
          data.model == null ? undefined : field(data.model, 150), data.effort == null ? undefined : field(data.effort, 32)));
        if (action === "stop") {
          await bridge.stop(id, field(data.turnId, 128));
          return send(res, 200, {});
        }
        if (action === "approval") {
          if (!["allow", "deny"].includes(data.decision as string)) throw new Error("CODEX_BAD_REQUEST");
          await bridge.decide(id, field(data.key, 128), data.decision === "allow");
          return send(res, 200, {});
        }
        return res.writeHead(405).end();
      } catch (error) {
        if (res.destroyed) return;
        const code = error instanceof Error && Object.hasOwn(ERROR_STATUS, error.message) ? error.message : "CODEX_DISCONNECTED";
        send(res, ERROR_STATUS[code], { error: code });
      }
    },
  };
}
