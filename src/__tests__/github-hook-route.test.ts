import { afterEach, beforeEach, expect, it } from "vitest";
import http from "node:http";
import { createHmac } from "node:crypto";
import { handleGitHubHook } from "../web/platform/github-hook-route.js";
import { verifyGitHubSignature } from "../web/platform/github-webhook.js";
import { IntegrationError } from "../web/platform/integrations-config.js";
import type { IntegrationService } from "../web/platform/integrations.js";
let server: http.Server, base: string, received: Buffer[], ordinaryRequests: number;
const secret = "local-route-fixture-only-secret";
beforeEach(async () => {
  received = []; ordinaryRequests = 0;
  const service = { acceptGitHub(raw: Buffer, headers: { signature: string }) {
    if (!verifyGitHubSignature(raw, headers.signature, secret)) throw new IntegrationError("GitHub webhook signature is invalid", 401);
    received.push(raw); return { accepted: true, duplicate: false, runs: 0 };
  } } as IntegrationService;
  server = http.createServer(async (req, res) => {
    if (await handleGitHubHook(req, res, new URL(req.url!, "http://localhost"), service)) return;
    ordinaryRequests++; res.writeHead(401).end("Administrator authentication required");
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}`;
});
afterEach(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
const signature = (body: string) => "sha256=" + createHmac("sha256", secret).update(body).digest("hex");
const headers = (body: string) => ({ "Content-Type": "application/json", "X-GitHub-Event": "issues", "X-GitHub-Delivery": "fixture-delivery", "X-Hub-Signature-256": signature(body) });

it("accepts the exact signed endpoint without Basic auth and preserves raw UTF-8 whitespace", async () => {
  const body = ' { "title": "中文・日本語" }\n';
  const response = await fetch(base + "/api/hooks/github", { method: "POST", headers: headers(body), body });
  expect(response.status).toBe(202); expect(await response.json()).toMatchObject({ accepted: true });
  expect(received[0].equals(Buffer.from(body))).toBe(true); expect(ordinaryRequests).toBe(0);
  const changed = await fetch(base + "/api/hooks/github", { method: "POST", headers: headers(body), body: JSON.stringify(JSON.parse(body)) });
  expect(changed.status).toBe(401); expect(received).toHaveLength(1);
});

it("never exempts query, alternate path, method or administrator API from normal authentication", async () => {
  const body = "{}";
  for (const path of ["/api/hooks/github?extra=1", "/api/hooks/github/", "/api/hooks/other", "/api/groups", "/api/integrations/github"]) {
    expect((await fetch(base + path, { method: "POST", headers: headers(body), body })).status).toBe(401);
  }
  expect((await fetch(base + "/api/hooks/github")).status).toBe(401); expect(received).toEqual([]); expect(ordinaryRequests).toBe(6);
});

it("rejects missing signatures and untrusted body encodings before dispatch", async () => {
  expect((await fetch(base + "/api/hooks/github", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status).toBe(400);
  const wrongType = await fetch(base + "/api/hooks/github", { method: "POST", headers: { ...headers("{}"), "Content-Type": "text/plain" }, body: "{}" });
  expect(wrongType.status).toBe(415); expect(received).toEqual([]);
});
