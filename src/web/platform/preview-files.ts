/** Read-only, bounded access to a task's frontend files and saved PNG artifacts. */
import { randomUUID } from "node:crypto";
import { constants, closeSync, fstatSync, mkdirSync, openSync, readSync, realpathSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import { extname, isAbsolute, join, relative, resolve } from "node:path";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".htm": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif", ".svg": "image/svg+xml",
  ".ico": "image/x-icon", ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf", ".otf": "font/otf",
};
const ID = /^[a-f0-9-]{8,64}$/;
const PNG = /^(desktop|tablet|phone|size[1-6])(?:-design|-diff)?\.png$/;

export function readPreviewFile(workspace: string, file: string): { body: Buffer; mime: string } {
  if (!file || isAbsolute(file) || /^[a-z]:/i.test(file) || file.includes("\\") || file.includes("\0") || file.split("/").some(p => !p || p.startsWith(".") || p === "node_modules")) throw new Error("Preview paths must name non-hidden frontend files inside the task workspace");
  const mime = MIME[extname(file).toLowerCase()];
  if (!mime) throw new Error("This file type cannot be served by the static preview");
  const root = realpathSync(workspace), path = realpathSync(resolve(root, file)), rel = relative(root, path);
  if (!rel || isAbsolute(rel) || rel.startsWith("../") || rel.split("/").some(p => p.startsWith(".") || p === "node_modules")) throw new Error("Preview file is outside the task workspace");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd), now = statSync(path);
    if (!st.isFile() || st.size > 20 * 1024 * 1024 || realpathSync(path) !== path || st.ino !== now.ino || st.dev !== now.dev) throw new Error("Preview files must be regular files no larger than 20 MB");
    const body = Buffer.alloc(st.size + 1); let size = 0, n = 0;
    while (size < body.length && (n = readSync(fd, body, size, body.length - size, null)) > 0) size += n;
    if (size !== st.size) throw new Error("Preview file changed while reading");
    return { body: body.subarray(0, size), mime };
  } finally { closeSync(fd); }
}

export async function servePreview(workspace: string, entry: string): Promise<{ url: string; origin: string; close(): Promise<void> }> {
  if (!/\.html?$/i.test(entry)) throw new Error("The automatic preview entry must be an HTML file in this task's workspace");
  readPreviewFile(workspace, entry);
  const nonce = randomUUID(); let origin = "", bytes = 0, requests = 0;
  const server = http.createServer((req, res) => {
    const reject = (status: number) => { res.writeHead(status, { "Content-Type": "text/plain", "Cache-Control": "no-store" }); res.end("Static preview resource unavailable"); };
    try {
      if (!["GET", "HEAD"].includes(req.method ?? "") || req.headers.host !== new URL(origin).host) return reject(403);
      const url = new URL(req.url ?? "/", origin);
      const initial = url.searchParams.get("burtPreview") === nonce;
      if (!initial && !req.headers.cookie?.split(/;\s*/).includes(`burt-preview=${nonce}`)) return reject(403);
      if (++requests > 2000 || bytes > 100 * 1024 * 1024) return reject(429);
      if (url.pathname === "/favicon.ico") { res.writeHead(204); return res.end(); }
      const file = decodeURIComponent(url.pathname.slice(1));
      const resource = readPreviewFile(workspace, file || entry); bytes += resource.body.length;
      res.writeHead(200, {
        "Content-Type": resource.mime, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
        // It is a static inspection, not a backend or an authenticated app session.
        "Content-Security-Policy": "connect-src 'none'; frame-src 'none'; child-src 'none'; object-src 'none'; form-action 'none'; base-uri 'self'",
        ...(initial ? { "Set-Cookie": `burt-preview=${nonce}; HttpOnly; SameSite=Strict; Path=/` } : {}),
      });
      res.end(req.method === "HEAD" ? undefined : resource.body);
    } catch { reject(404); }
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => { server.removeListener("error", reject); resolve(); }); });
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return { origin, url: `${origin}/${entry.split("/").map(encodeURIComponent).join("/")}?burtPreview=${nonce}`, close: () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }) };
}

function artifactPath(dataDir: string, runId: string, id: string, file: string): string {
  if (!ID.test(runId) || !ID.test(id) || !PNG.test(file)) throw new Error("Invalid preview artifact identifier");
  return join(dataDir, "preview-artifacts", runId, id, file);
}

export function savePreviewPNG(dataDir: string, runId: string, id: string, file: string, dataURL: string): string {
  if (!dataURL.startsWith("data:image/png;base64,")) throw new Error("Preview artifact is not PNG");
  const path = artifactPath(dataDir, runId, id, file), png = Buffer.from(dataURL.slice(22), "base64");
  if (png.length > 20 * 1024 * 1024 || png.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") throw new Error("Invalid preview PNG");
  mkdirSync(join(dataDir, "preview-artifacts", runId, id), { recursive: true, mode: 0o700 });
  writeFileSync(path, png, { flag: "wx", mode: 0o600 });
  return `/api/runs/${runId}/preview/${id}/${file}`;
}

export function readPreviewPNG(dataDir: string, runId: string, id: string, file: string): Buffer {
  const path = artifactPath(dataDir, runId, id, file);
  const root = realpathSync(join(dataDir, "preview-artifacts")), full = realpathSync(path);
  if (full !== join(root, runId, id, file) || relative(root, full).startsWith("../")) throw new Error("Invalid preview artifact path");
  const fd = openSync(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > 20 * 1024 * 1024) throw new Error("Invalid preview artifact");
    const body = Buffer.alloc(st.size); let size = 0, n = 0;
    while (size < body.length && (n = readSync(fd, body, size, body.length - size, null)) > 0) size += n;
    if (size !== body.length || body.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") throw new Error("Invalid preview artifact");
    return body;
  } finally { closeSync(fd); }
}
