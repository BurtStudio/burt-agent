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

it("keeps a renamed chat through new replies and database reopen", async () => {
  const data = join(dir, "rename");
  const store = await openSessionStore(data);
  store.save("chat", []);
  expect(store.rename("missing", "Missing chat")).toBe(false);
  expect(store.rename("chat", "检查生产数据")).toBe(true);
  expect(store.list(null, true)[0].title).toBe("检查生产数据");
  store.save("chat", conversation);
  expect(store.list()[0].title).toBe("检查生产数据");
  store.close();
  const reopened = await openSessionStore(data);
  try {
    expect(reopened.customTitle("chat")).toBe("检查生产数据");
    expect(reopened.load("chat")).toEqual(conversation);
    reopened.delete("chat");
    expect(reopened.rename("chat", "Deleted chat")).toBe(false);
    expect(reopened.customTitle("chat")).toBeUndefined();
  } finally { reopened.close(); }
});

it("saves both sides of a relay and does not update either when the target was deleted", async () => {
  const store = await openSessionStore(join(dir, "exchange"));
  try {
    store.saveExchange("source", conversation, "target", conversation);
    expect(store.load("source")).toEqual(conversation);
    expect(store.load("target")).toEqual(conversation);
    store.delete("target");
    expect(() => store.saveExchange("source", [], "target", conversation)).toThrow("Chat was deleted");
    expect(store.load("source")).toEqual(conversation);
    expect(store.load("target")).toEqual([]);
  } finally { store.close(); }
});

it("removes a chat and its Auto grant without letting a stale writer restore it", async () => {
  const data = join(dir, "removed");
  const store = await openSessionStore(data);
  const stale = await openSessionStore(data);
  try {
    store.save("old", conversation);
    store.setPermissionMode("old", "auto");
    store.save("keep", conversation);
    expect(store.list(null).map(chat => chat.id)).toContain("old");
    store.delete("old");
    store.delete("old");
    stale.save("old", conversation);
    stale.setPermissionMode("old", "auto");
    expect(stale.list(null).map(chat => chat.id)).toEqual(["keep"]);
  } finally { stale.close(); store.close(); }
  const reopened = await openSessionStore(data);
  try {
    expect(reopened.isDeleted("old")).toBe(true);
    expect(reopened.load("old")).toEqual([]);
    expect(reopened.permissionMode("old")).toBe("ask");
  } finally { reopened.close(); }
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

it("keeps new empty chats and older history in the unlimited project catalog", async () => {
  const data = join(dir, "data");
  const store = await openSessionStore(data);
  for (let index = 0; index < 205; index++) {
    store.save(`chat-${index}`, [{ role: "user", content: `Chat ${index}` }]);
  }
  store.save("draft", []);
  expect(store.list()).toHaveLength(50);
  expect(store.list(null, true)).toHaveLength(206);
  expect(store.list(null, true).find(chat => chat.id === "draft")).toMatchObject({ title: "", messages: 0 });
  store.save("draft", conversation);
  expect(store.list(null, true).find(chat => chat.id === "draft")).toMatchObject({ title: "add a rate limit", messages: 2 });
  store.close();

  const reopened = await openSessionStore(data);
  expect(reopened.list(null, true).some(chat => chat.title === "Chat 0")).toBe(true);
  expect(reopened.list(null, true)).toHaveLength(206);
  reopened.close();
});

it("persists an opt-in for one chat and leaves other conversations and projects on Ask", async () => {
  const primary = join(dir, "primary");
  const first = await openSessionStore(primary);
  first.save("existing", conversation);
  expect(first.permissionMode("existing")).toBe("ask");
  expect(first.permissionMode("new")).toBe("ask");
  first.setPermissionMode("existing", "auto");
  first.close();

  const reopened = await openSessionStore(primary);
  const otherProject = await openSessionStore(join(dir, "secondary"));
  expect(reopened.permissionMode("existing")).toBe("auto");
  expect(reopened.permissionMode("new")).toBe("ask");
  expect(otherProject.permissionMode("existing")).toBe("ask");
  expect(reopened.load("existing")).toEqual(conversation);
  reopened.setPermissionMode("existing", "ask");
  expect(reopened.permissionMode("existing")).toBe("ask");
  reopened.close();
  otherProject.close();
});
