import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { createConnection } from "node:net";
import { test } from "node:test";
import { mobileAccessConfig, newMobileLogin, startMobileAccess } from "../mobile-access.mjs";

const origin = "https://test-device.tailnet.ts.net";
const host = new URL(origin).host;
const desktopOrigin = "https://burt.desktop";
const desktopAuth = "Basic Zml4dHVyZTpmaXh0dXJl";
const listen = async (server) => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
};
const close = (server) => new Promise(resolve => server.close(resolve));

test("mobile access requires a canonical HTTPS origin on the tailnet", () => {
  for (const candidate of ["http://mac.ts.net", "https://mac.ts.net/", "https://mac.ts.net#auth", "https://mac.ts.net.example.org"]) {
    assert.equal(mobileAccessConfig({ origin: candidate, port: 8080 }), null);
  }
  assert.equal(mobileAccessConfig({ origin, port: 8080 }).host, host);
});

test("mobile ingress authenticates requests and forwards them to the existing desktop service", async (t) => {
  const login = newMobileLogin();
  const authorization = "Basic " + Buffer.from(`${login.username}:${login.password}`).toString("base64");
  const upstream = http.createServer(async (req, res) => {
    if (req.headers.authorization !== desktopAuth) return res.writeHead(401).end();
    if (req.method === "POST" && req.headers.origin !== desktopOrigin) return res.writeHead(403).end();
    if (req.headers["tailscale-user-login"] || req.headers["x-forwarded-host"]) return res.writeHead(400).end();
    if (req.url === "/stream") return res.writeHead(200, { "Content-Type": "text/event-stream" }).end("data: ready\n\n");
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    res.end(Buffer.concat(chunks).toString() || "desktop");
  });
  upstream.on("upgrade", (req, socket) => {
    if (req.headers.authorization !== desktopAuth || req.headers.origin !== desktopOrigin) return socket.destroy();
    socket.end("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
  });
  const upstreamPort = await listen(upstream);
  t.after(() => close(upstream));
  const reservation = http.createServer();
  const port = await listen(reservation);
  await close(reservation);
  let desktop = { port: upstreamPort, auth: desktopAuth };
  const stop = await startMobileAccess({ origin, port, verifier: login.verifier }, () => desktop, desktopOrigin);
  t.after(stop);

  const send = (path, headers = {}, method = "GET", body) => new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path, method, headers: { host, ...headers } }, async (res) => {
      const chunks = [];
      for await (const chunk of res) chunks.push(chunk);
      resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() });
    });
    req.on("error", reject);
    req.end(body);
  });
  const denied = await send("/");
  assert.equal(denied.status, 401);
  assert.match(denied.headers["www-authenticate"], /Basic/);
  assert.equal((await send("/", { authorization: desktopAuth })).status, 401);
  assert.equal((await send("/", { host: "localhost", authorization })).status, 421);
  assert.equal((await send("/", { origin: "https://different.example", authorization })).status, 403);
  assert.equal((await send("/", { authorization }, "POST")).status, 403);
  assert.equal((await send("/", { authorization })).body, "desktop");
  assert.equal((await send("/", { authorization, origin, "tailscale-user-login": "fixture", "x-forwarded-host": "fixture" }, "POST", "same data")).body, "same data");
  assert.equal((await send("/stream", { authorization })).body, "data: ready\n\n");

  const upgrade = (headers) => new Promise((resolve, reject) => {
    const client = createConnection({ host: "127.0.0.1", port });
    let reply = "";
    client.on("error", reject);
    client.once("connect", () => client.write(`GET /terminal HTTP/1.1\r\nHost: ${host}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n${headers}\r\n`));
    client.on("data", chunk => { reply += chunk; });
    client.on("end", () => resolve(reply));
  });
  assert.match(await upgrade(`Origin: ${origin}\r\n`), /^HTTP\/1\.1 401/);
  assert.match(await upgrade(`Authorization: ${authorization}\r\nOrigin: https://cross-site.example\r\n`), /^HTTP\/1\.1 403/);
  assert.match(await upgrade(`Authorization: ${authorization}\r\nOrigin: ${origin}\r\n`), /^HTTP\/1\.1 101/);
  desktop = null;
  assert.equal((await send("/", { authorization })).status, 503);
});
