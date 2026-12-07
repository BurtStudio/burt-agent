import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, expect, test } from "vitest";
import { localAgentRoutes } from "../web/local-agents.js";
import { loadLocalConnections } from "../web/local-agent-connections.js";

let home: string, base: string, gateway: string;
let fakeGateway: Server, server: Server, service: ReturnType<typeof localAgentRoutes>;
let requiredCredential: string | undefined;
type TestChat = { id: string; status: string; messages: { role: string; text: string }[] };
type TestSchedules = { jobs: { name: string; next?: number }[] }[];
const received: { user: string; text: string }[] = [];

async function listen(server: Server) {
  await new Promise<void>(ready => server.listen(0, "127.0.0.1", ready));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No test server");
  return "http://127.0.0.1:" + address.port;
}
async function api<T = unknown>(path: string, data?: object) {
  const res = await fetch(base + "/api/local-agents/" + path, data === undefined ? undefined : {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data),
  });
  return { code: res.status, data: await res.json() as T };
}
async function waitStatus(id: string, status: string) {
  for (let n = 0; n < 80; n++) {
    const chat = (await api<TestChat>("chats/" + id)).data;
    if (chat.status === status) return chat;
    await delay(25);
  }
  throw new Error("Chat state failed to settle");
}

beforeEach(async () => {
  received.length = 0;
  requiredCredential = undefined;
  home = await mkdtemp(join(tmpdir(), "burt-local-agents-"));
  fakeGateway = createServer(async (req, res) => {
    if (requiredCredential && req.headers.authorization !== "Bearer " + requiredCredential) {
      res.writeHead(401).end();
      return;
    }
    if (req.url === "/v1/models") {
      res.writeHead(200, { "Content-Type": "application/json" }).end('{"data":[]}');
      return;
    }
    const chunks: Uint8Array[] = [];
    for await (const item of req) chunks.push(item);
    const { user, messages } = JSON.parse(Buffer.concat(chunks).toString());
    const text = messages[0].content;
    received.push({ user, text });
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write("data: " + JSON.stringify({ choices: [{ delta: { content: "OpenClaw: " } }] }) + "\n\n");
    const timer = setTimeout(() => res.end("data: " + JSON.stringify({ choices: [{ delta: { content: text } }] }) + "\n\ndata: [DONE]\n\n"),
      text === "stop me" ? 5_000 : 15);
    res.once("close", () => clearTimeout(timer));
  });
  gateway = await listen(fakeGateway);
  await writeFile(join(home, "hermes"), '#!/bin/sh\nif [ "$1" = --version ]; then echo "Hermes Agent fixture"; exit 0; fi\nprintf "Hermes session %s: " "$3"\n/bin/cat\n', { mode: 0o700 });
  await writeFile(join(home, "openclaw"), '#!/bin/sh\nprintf "%s" \'{"jobs":[{"id":"brief","name":"Morning digest","enabled":true,"state":{"lastRunStatus":"ok","nextRunAtMs":1796432400000}}]}\'\n', { mode: 0o700 });
  await mkdir(join(home, "cron"));
  await writeFile(join(home, "cron", "jobs.json"), JSON.stringify({ jobs: [
    { id: "sync", name: "Sync notes", enabled: false, next_run_at: "2026-12-04T23:00:00+08:00", last_status: "error", prompt: "never return this" },
  ] }));
  await writeFile(join(home, "local-agents.json"), JSON.stringify({
    openclawUrl: gateway + "/v1", hermesBin: join(home, "hermes"), openclawBin: join(home, "openclaw"), hermesHome: home,
  }), { mode: 0o600 });
  service = localAgentRoutes(home);
  server = createServer((req, res) => void service.handle(req, res, new URL(req.url!, "http://127.0.0.1")));
  base = await listen(server);
});

afterEach(async () => {
  service?.close();
  await Promise.all([server, fakeGateway].map(instance => new Promise<void>(resolve => {
    instance.closeAllConnections();
    instance.close(() => resolve());
  })));
  await rm(home, { recursive: true, force: true });
});

test("keeps independent conversations on both agents and makes retries idempotent", async () => {
  expect((await api("connections")).data).toEqual([
    { agent: "openclaw", state: "ready" }, { agent: "hermes", state: "ready" },
  ]);
  const open = (await api<TestChat>("chats", { agent: "openclaw" })).data;
  const hermes = (await api<TestChat>("chats", { agent: "hermes" })).data;
  const one = { text: "A", turn: randomUUID() };
  const two = { text: "B", turn: randomUUID() };
  const [a, b] = await Promise.all([api(`chats/${open.id}/turns`, one), api(`chats/${hermes.id}/turns`, two)]);
  expect([a.code, b.code]).toEqual([202, 202]);
  const [left, right] = await Promise.all([waitStatus(open.id, "done"), waitStatus(hermes.id, "done")]);
  expect(left.messages.map((message: { text: string }) => message.text)).toEqual(["A", "OpenClaw: A"]);
  expect(right.messages[1].text).toBe("Hermes session Burt-" + hermes.id + ": B");
  expect((await api(`chats/${open.id}/turns`, one)).code).toBe(202);
  expect(received).toEqual([{ user: "burt-" + open.id, text: "A" }]);
  await api(`chats/${open.id}/turns`, { text: "follow-up", turn: randomUUID() });
  expect((await waitStatus(open.id, "done")).messages).toHaveLength(4);
  expect(received[1]?.user).toEqual(received[0].user);
});

test("stops one transcript and shows an explicit stopped state", async () => {
  const open = (await api<TestChat>("chats", { agent: "openclaw" })).data;
  const slow = { text: "stop me", turn: randomUUID() };
  await api(`chats/${open.id}/turns`, slow);
  const another = await api(`chats/${open.id}/turns`, { text: "new", turn: randomUUID() });
  expect(another.code).toBe(409);
  await api(`chats/${open.id}/stop`, {});
  const stopped = await waitStatus(open.id, "stopped");
  expect(stopped.messages[0].text).toBe(slow.text);
});

test("reads schedule metadata without returning prompts and rejects a nonlocal gateway", async () => {
  const response = await api<TestSchedules>("schedules");
  expect(response.code).toBe(200);
  expect(response.data[0].jobs[0]).toMatchObject({ name: "Morning digest", enabled: true, result: "success" });
  expect(response.data[1].jobs[0]).toMatchObject({ name: "Sync notes", enabled: false, result: "failed" });
  expect(response.data[1].jobs[0].next).toBeUndefined();
  expect(JSON.stringify(response.data)).not.toContain("never return this");
  await writeFile(join(home, "local-agents.json"), '{"openclawUrl":"https://example.invalid/v1"}');
  await expect(loadLocalConnections(home)).rejects.toThrow("loopback");
});

test("verifies and saves both local connections without returning the credential", async () => {
  requiredCredential = "synthetic-gateway-fixture";
  const url = gateway + "/v1";
  const hermes = { agent: "hermes", home, bin: join(home, "hermes") };
  const [clawSaved, hermesSaved] = await Promise.all([
    api("setup", { agent: "openclaw", url, token: requiredCredential }),
    api("setup", hermes),
  ]);
  expect(clawSaved).toEqual({ code: 200, data: { running: true, hasCredential: true } });
  expect(hermesSaved).toEqual({ code: 200, data: { running: false, hasCredential: false } });
  const json = await readFile(join(home, "local-agents.json"), "utf8");
  expect(json).not.toContain(requiredCredential);
  const setup = await api("setup");
  expect(setup.data).toMatchObject({ openclaw: { url, hasCredential: true }, hermes: { home, bin: hermes.bin } });
  expect(JSON.stringify(setup.data)).not.toContain(requiredCredential);
  expect((await api("setup", { agent: "openclaw", url, token: "incorrect" })).code).toBe(403);
  expect((await api("setup", { agent: "openclaw", url: "http://example.invalid/v1" })).code).toBe(400);
  expect(await readFile(join(home, "local-agents.json"), "utf8")).toBe(json);
  const chat = (await api<TestChat>("chats", { agent: "openclaw" })).data;
  expect((await api(`chats/${chat.id}/turns`, { text: "Still connected", turn: randomUUID() })).code).toBe(202);
  expect((await waitStatus(chat.id, "done")).messages[1].text).toBe("OpenClaw: Still connected");
});
