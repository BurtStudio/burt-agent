import { afterEach, beforeEach, expect, it } from "vitest";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Message } from "../core/types.js";
import { isValidSessionId, openSessionStore } from "../web/session-store.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "burt-sessions-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const conversation: Message[] = [
  { role: "user", content: "add a rate limit" },
  { role: "assistant", content: [{ type: "text", text: "Done." }] },
];

it("keeps sessions across a restart in a private database file", async () => {
  const first = await openSessionStore(join(dir, "data"));
  expect(first.persistent).toBe(true);
  first.save("abc-123", conversation);
  first.close();

  const second = await openSessionStore(join(dir, "data"));
  expect(second.load("abc-123")).toEqual(conversation);
  expect(second.load("never-saved")).toEqual([]);
  second.close();

  expect(statSync(join(dir, "data", "sessions.db")).mode & 0o777).toBe(0o600);
  expect(statSync(join(dir, "data")).mode & 0o777).toBe(0o700);
});

it("overwrites a session on save instead of appending", async () => {
  const store = await openSessionStore(join(dir, "data"));
  store.save("s", conversation);
  store.save("s", conversation.slice(0, 1));
  expect(store.load("s")).toEqual(conversation.slice(0, 1));
  store.close();
});

it("falls back to memory instead of crashing when the directory is unusable", async () => {
  const blocker = join(dir, "not-a-dir");
  writeFileSync(blocker, "file in the way");
  const store = await openSessionStore(join(blocker, "data"));
  expect(store.persistent).toBe(false);
  expect(store.location).toMatch(/^memory only/);
  store.save("s", conversation);
  expect(store.load("s")).toEqual(conversation);
  store.close();
});

it("only accepts simple session ids", () => {
  expect(isValidSessionId("3f2b8c1e-1d2a-4b6f-9c0d-123456789abc")).toBe(true);
  expect(isValidSessionId("default")).toBe(true);
  for (const bad of ["", "../etc", "a b", "x".repeat(129), "id;drop"]) {
    expect(isValidSessionId(bad)).toBe(false);
  }
});

it("lists separate conversations and reopens the earlier model and result after restarting", async () => {
  const store = await openSessionStore(join(dir, "data"));
  const first: Message[] = [...conversation, { role: "assistant", content: "Qwen result", model: "qwen3.7-plus" }];
  store.save("first", first);
  store.save("second", [{ role: "user", content: "second conversation" }]);
  store.save("empty", []);
  expect(store.list().map(s => s.id).sort()).toEqual(["first", "second"]);
  expect(store.list().find(s => s.id === "first")?.title).toBe("add a rate limit");
  store.close();
  const reopened = await openSessionStore(join(dir, "data"));
  expect(reopened.load("first")).toEqual(first);
  expect(reopened.list(1)).toHaveLength(1);
  reopened.close();
});
