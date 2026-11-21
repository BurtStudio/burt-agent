import { afterEach, expect, it, vi } from "vitest";
import { PermissionBroker, type PermissionChange } from "../web/permission-broker.js";

afterEach(() => vi.useRealTimers());

it("notifies after pending state changes and never emits duplicate settlements", async () => {
  const broker = new PermissionBroker(60000);
  const changes: { change: PermissionChange; size: number }[] = [];
  broker.subscribe(change => changes.push({ change, size: broker.size }));
  const request = broker.request("session", "bash", "private command details", { runId: "run", agentId: "burt", reason: "private reason" });
  expect(changes[0]).toEqual({ change: { type: "requested", id: request.info.id, sessionId: "session", runId: "run", agentId: "burt" }, size: 1 });
  expect(broker.resolve(request.info.id, { decision: "allow", scope: "session" })).toBe(true);
  expect(changes[1]).toEqual({ change: { type: "settled", id: request.info.id, sessionId: "session", runId: "run", agentId: "burt", reason: "answer" }, size: 0 });
  expect(broker.resolve(request.info.id, { decision: "deny", scope: "once" })).toBe(false);
  expect(changes).toHaveLength(2);
  await expect(request.reply).resolves.toEqual({ decision: "allow", scope: "session" });
  expect(JSON.stringify(changes)).not.toContain("private");
});

it("notifies timeout denial through the same path without a user response", async () => {
  vi.useFakeTimers();
  const broker = new PermissionBroker(20), changes: PermissionChange[] = [];
  broker.subscribe(change => changes.push(change));
  const request = broker.request("session", "file_write", "file");
  await vi.advanceTimersByTimeAsync(20);
  await expect(request.reply).resolves.toEqual({ decision: "deny", scope: "once" });
  expect(changes.map(change => [change.type, change.reason])).toEqual([["requested", undefined], ["settled", "timeout"]]);
  expect(broker.size).toBe(0);
});

it("notifies each cancelled request while preserving other sessions", async () => {
  const broker = new PermissionBroker(60000), changes: PermissionChange[] = [];
  broker.subscribe(change => changes.push(change));
  const a = broker.request("gone", "bash", "a"), b = broker.request("gone", "bash", "b"), other = broker.request("stay", "bash", "c");
  expect(broker.cancelSession("gone")).toBe(2);
  expect(broker.list().map(request => request.id)).toEqual([other.info.id]);
  expect(changes.filter(change => change.reason === "cancel").map(change => change.id)).toEqual([a.info.id, b.info.id]);
  await expect(a.reply).resolves.toEqual({ decision: "deny", scope: "once" });
  await expect(b.reply).resolves.toEqual({ decision: "deny", scope: "once" });
  broker.resolve(other.info.id, { decision: "allow", scope: "once" }); await other.reply;
});

it("isolates observer failures and supports unsubscribing without affecting decisions", async () => {
  const broker = new PermissionBroker(60000), seen = vi.fn();
  broker.subscribe(() => { throw new Error("observer failed"); });
  const stop = broker.subscribe(seen), request = broker.request("s", "bash", "command");
  expect(seen).toHaveBeenCalledTimes(1); stop();
  expect(broker.resolve(request.info.id, { decision: "deny", scope: "once" })).toBe(true);
  await expect(request.reply).resolves.toEqual({ decision: "deny", scope: "once" });
  expect(seen).toHaveBeenCalledTimes(1);
});
