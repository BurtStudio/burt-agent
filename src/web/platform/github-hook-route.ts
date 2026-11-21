/** The only unauthenticated application route: a bounded, raw-body HMAC capability. */
import type http from "node:http";
import { IntegrationError } from "./integrations-config.js";
import type { IntegrationService } from "./integrations.js";

export async function handleGitHubHook(req: http.IncomingMessage, res: http.ServerResponse, url: URL, service: IntegrationService | null): Promise<boolean> {
  if (url.pathname !== "/api/hooks/github" || url.search || req.method !== "POST") return false;
  const send = (status: number, value: unknown) => { if (!res.destroyed) { res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" }); res.end(JSON.stringify(value)); } };
  if (!service) { send(503, { error: "Integration service is unavailable" }); return true; }
  const header = (name: string) => {
    const value = req.headers[name];
    const count = req.rawHeaders.filter((entry, index) => index % 2 === 0 && entry.toLowerCase() === name).length;
    if (count !== 1 || typeof value !== "string" || value.length > 256) throw new IntegrationError("Invalid GitHub webhook headers");
    return value;
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const headers = { signature: header("x-hub-signature-256"), event: header("x-github-event"), delivery: header("x-github-delivery") };
    if (!/^application\/json(?:\s*;|$)/i.test(String(req.headers["content-type"] ?? "")) || (req.headers["content-encoding"] && req.headers["content-encoding"] !== "identity")) throw new IntegrationError("GitHub webhook requires an uncompressed JSON body", 415);
    if (Number(req.headers["content-length"] ?? 0) > 1024 * 1024) throw new IntegrationError("GitHub webhook body is too large", 413);
    const chunks: Buffer[] = []; let size = 0;
    timer = setTimeout(() => { send(408, { error: "GitHub webhook body timed out" }); req.destroy(); }, 5000);
    for await (const chunk of req) { const bytes = Buffer.from(chunk); size += bytes.length; if (size > 1024 * 1024) throw new IntegrationError("GitHub webhook body is too large", 413); chunks.push(bytes); }
    clearTimeout(timer);
    send(202, service.acceptGitHub(Buffer.concat(chunks), headers));
  } catch (error) {
    send(error instanceof IntegrationError ? error.status : 400, { error: error instanceof IntegrationError ? error.message : "Invalid GitHub webhook event" });
  } finally { clearTimeout(timer); }
  return true;
}
