import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import http from "node:http";
import { pipeline } from "node:stream";

const LOOPBACK = "127.0.0.1";
const USER = "burt";
const CHALLENGE = 'Basic realm="Burt for iPhone", charset="UTF-8"';
const HOP_HEADERS = ["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"];
const hash = (value) => createHash("sha256").update(value).digest();

export function mobileAccessConfig(value) {
  if (!value || !Number.isInteger(value.port) || value.port < 1024 || value.port > 65535) return null;
  try {
    const url = new URL(value.origin);
    if (url.protocol !== "https:" || url.origin !== value.origin || !url.hostname.endsWith(".ts.net")) return null;
    return { origin: url.origin, host: url.host, port: value.port, verifier: value.verifier };
  } catch { return null; }
}

export function newMobileLogin() {
  const password = randomBytes(16).toString("hex").match(/.{8}/g).join("-");
  return { username: USER, password, verifier: hash(`${USER}:${password}`).toString("hex") };
}

function requestStatus(request, config, verifier, upgrade) {
  const headers = request.headersDistinct;
  if (headers.host?.length !== 1 || headers.host[0] !== config.host) return 421;
  const path = request.url ?? "";
  if (!path.startsWith("/") || path.startsWith("//") || path.includes("#")) return 400;
  const origin = headers.origin;
  const safeMethod = request.method === "GET" || request.method === "HEAD";
  if ((origin && (origin.length !== 1 || origin[0] !== config.origin)) || (!origin && (upgrade || !safeMethod))) return 403;
  const authorization = headers.authorization;
  if (!verifier || authorization?.length !== 1 || authorization[0].length > 4096) return 401;
  const match = /^Basic ([A-Za-z0-9+/]+={0,2})$/i.exec(authorization[0]);
  if (!match) return 401;
  const candidate = Buffer.from(match[1], "base64");
  const accepted = candidate.toString("base64") === match[1] && timingSafeEqual(hash(candidate), verifier);
  candidate.fill(0);
  return accepted ? null : 401;
}

function forwardedHeaders(source) {
  const connectionHeaders = String(source.connection ?? "").toLowerCase().split(",").map(name => name.trim());
  return Object.fromEntries(Object.entries(source).filter(([name]) =>
    !HOP_HEADERS.includes(name) && !connectionHeaders.includes(name) && !name.startsWith("tailscale-") && !name.startsWith("x-forwarded-")));
}

export async function startMobileAccess(rawConfig, currentServer, desktopOrigin) {
  const config = mobileAccessConfig(rawConfig);
  if (!config || !/^[a-f0-9]{64}$/.test(config.verifier ?? "")) throw new Error("Invalid Burt mobile access settings");
  const verifier = Buffer.from(config.verifier, "hex");
  const sockets = new Set();

  const mobile = http.createServer((request, response) => {
    const denied = requestStatus(request, config, verifier, false);
    if (denied) return response.writeHead(denied, denied === 401 ? { "WWW-Authenticate": CHALLENGE } : {}).end();
    const target = currentServer();
    if (!target || target.stopping) return response.writeHead(503).end();
    const headers = forwardedHeaders(request.headers);
    headers.host = `${LOOPBACK}:${target.port}`;
    headers.authorization = target.auth;
    if (request.headers.origin) headers.origin = desktopOrigin;
    const upstream = http.request({ host: LOOPBACK, port: target.port, path: request.url, method: request.method, headers }, reply => {
      response.writeHead(reply.statusCode ?? 502, forwardedHeaders(reply.headers));
      pipeline(reply, response, () => {});
    });
    upstream.on("error", () => {
      if (response.headersSent) response.destroy();
      else response.writeHead(502).end();
    });
    response.once("close", () => upstream.destroy());
    request.pipe(upstream);
  });

  mobile.on("upgrade", (request, socket, buffered) => {
    const denied = requestStatus(request, config, verifier, true);
    if (denied || request.headers.upgrade?.toLowerCase() !== "websocket") {
      socket.end(`HTTP/1.1 ${denied ?? 400} ${http.STATUS_CODES[denied ?? 400]}\r\nConnection: close\r\n${denied === 401 ? `WWW-Authenticate: ${CHALLENGE}\r\n` : ""}\r\n`);
      return;
    }
    const target = currentServer();
    if (!target || target.stopping) {
      socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
      return;
    }
    const headers = {
      ...forwardedHeaders(request.headers), host: `${LOOPBACK}:${target.port}`, authorization: target.auth,
      origin: desktopOrigin, connection: "Upgrade", upgrade: "websocket",
    };
    const upstream = http.request({ host: LOOPBACK, port: target.port, path: request.url, method: request.method, headers });
    socket.once("close", () => upstream.destroy());
    socket.on("error", () => socket.destroy());
    upstream.on("error", () => socket.destroy());
    upstream.on("response", reply => { reply.resume(); socket.destroy(); });
    upstream.on("upgrade", (reply, tunnel, head) => {
      socket.write(`HTTP/1.1 101 Switching Protocols\r\n${reply.rawHeaders.reduce((text, field, index, entries) =>
        index % 2 === 0 ? text + `${field}: ${entries[index + 1]}\r\n` : text, "")}\r\n`);
      if (head.length) socket.write(head);
      if (buffered.length) tunnel.write(buffered);
      socket.pipe(tunnel).pipe(socket);
      tunnel.once("error", () => socket.destroy());
      tunnel.once("close", () => socket.destroy());
      socket.once("close", () => tunnel.destroy());
    });
    upstream.end();
  });
  mobile.on("connection", socket => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    mobile.once("error", reject);
    mobile.listen(config.port, LOOPBACK, resolve);
  });
  return () => new Promise(resolve => {
    mobile.close(resolve);
    for (const socket of sockets) socket.destroy();
  });
}
