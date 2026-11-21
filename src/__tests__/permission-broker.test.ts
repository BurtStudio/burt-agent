import { describe, expect, it } from "vitest";
import {
  PermissionBroker,
  parsePermissionReply,
  summarizeToolInput,
} from "../web/permission-broker.js";

describe("PermissionBroker", () => {
  it("resolves a pending request with the user's answer", async () => {
    const broker = new PermissionBroker(60_000);
    const { info, reply } = broker.request("s1", "bash", "npm test");
    expect(broker.size).toBe(1);
    expect(broker.resolve(info.id, { decision: "allow", scope: "session" })).toBe(true);
    await expect(reply).resolves.toEqual({ decision: "allow", scope: "session" });
    expect(broker.size).toBe(0);
  });

  it("refuses unknown or already-answered ids", async () => {
    const broker = new PermissionBroker(60_000);
    const { info, reply } = broker.request("s1", "bash", "ls");
    expect(broker.resolve("00000000-0000-0000-0000-000000000000", { decision: "allow", scope: "once" })).toBe(false);
    broker.resolve(info.id, { decision: "deny", scope: "once" });
    expect(broker.resolve(info.id, { decision: "allow", scope: "once" })).toBe(false);
    await expect(reply).resolves.toEqual({ decision: "deny", scope: "once" });
  });

  it("denies a request nobody answers before the timeout", async () => {
    const broker = new PermissionBroker(20);
    const { reply } = broker.request("s1", "file_write", "notes.md");
    await expect(reply).resolves.toEqual({ decision: "deny", scope: "once" });
    expect(broker.size).toBe(0);
  });

  it("denies everything pending for a session that disconnects, and only that session", async () => {
    const broker = new PermissionBroker(60_000);
    const a = broker.request("gone", "bash", "rm build");
    const b = broker.request("gone", "file_edit", "src/a.ts");
    const other = broker.request("still-here", "bash", "ls");
    expect(broker.cancelSession("gone")).toBe(2);
    await expect(a.reply).resolves.toEqual({ decision: "deny", scope: "once" });
    await expect(b.reply).resolves.toEqual({ decision: "deny", scope: "once" });
    expect(broker.size).toBe(1);
    broker.resolve(other.info.id, { decision: "allow", scope: "once" });
    await expect(other.reply).resolves.toEqual({ decision: "allow", scope: "once" });
  });
});

describe("parsePermissionReply", () => {
  it("accepts allow/deny with an optional scope", () => {
    expect(parsePermissionReply({ decision: "allow" })).toEqual({ decision: "allow", scope: "once" });
    expect(parsePermissionReply({ decision: "deny", scope: "once" })).toEqual({ decision: "deny", scope: "once" });
    expect(parsePermissionReply({ decision: "allow", scope: "session" })).toEqual({ decision: "allow", scope: "session" });
  });

  it("rejects anything else", () => {
    for (const body of [null, "allow", {}, { decision: "yes" }, { decision: "allow", scope: "forever" }]) {
      expect(parsePermissionReply(body)).toBeNull();
    }
  });
});

describe("summarizeToolInput", () => {
  it("shows the command or path the user is approving", () => {
    expect(summarizeToolInput("bash", { command: "npm   test\n -- src/web" })).toBe("npm test -- src/web");
    expect(summarizeToolInput("file_write", { file_path: "src/a.ts", content: "x" })).toBe("src/a.ts");
    expect(summarizeToolInput("web_fetch", { url: "https://example.invalid/x" })).toBe("https://example.invalid/x");
  });

  it("keeps long input to a single bounded line", () => {
    const out = summarizeToolInput("bash", { command: "echo " + "a".repeat(500) });
    expect(out.length).toBe(300);
    expect(out.endsWith("...")).toBe(true);
  });
});
