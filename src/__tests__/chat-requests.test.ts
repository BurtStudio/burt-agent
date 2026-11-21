import { expect, it } from "vitest";
import { ChatRequests } from "../web/chat-requests.js";

it("keeps the conversation locked while cancellation is cleaning up tools", () => {
  const chats = new ChatRequests(), active = chats.start("a", "first")!;
  expect(chats.cancel("a", "first")).toBe("stopping");
  expect(active.controller.signal.aborted).toBe(true);
  expect(chats.start("a", "next")).toBeNull();
  expect(chats.start("b", "separate")).not.toBeNull();
  chats.finish("a", active);
  expect(chats.start("a", "next")).not.toBeNull();
});

it("rejects stale stop requests and stale completion cannot unlock a newer reply", () => {
  const chats = new ChatRequests(), first = chats.start("a", "first")!;
  chats.finish("a", first);
  const second = chats.start("a", "second")!;
  expect(chats.cancel("a", "first")).toBe("mismatch");
  expect(second.controller.signal.aborted).toBe(false);
  chats.finish("a", first);
  expect(chats.has("a")).toBe(true);
  chats.finish("a", second);
  expect(chats.cancel("a", "second")).toBe("idle");
});

it("honours a stop that arrives before the request without affecting another conversation", () => {
  const chats = new ChatRequests();
  expect(chats.cancel("a", "early")).toBe("idle");
  expect(chats.start("b", "early")!.controller.signal.aborted).toBe(false);
  expect(chats.start("a", "early")!.controller.signal.aborted).toBe(true);
});

it("expires an unused cancellation instead of retaining it indefinitely", () => {
  let now = 0; const chats = new ChatRequests(() => now);
  chats.cancel("a", "early"); now = 60_001;
  expect(chats.start("a", "early")!.controller.signal.aborted).toBe(false);
});
