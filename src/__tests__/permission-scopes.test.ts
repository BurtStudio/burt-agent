import { describe, expect, it } from "vitest";
import { PermissionBroker, parsePermissionReply } from "../web/permission-broker.js";

describe("approval run scope and immutable request snapshots", () => {
  it("keeps once as the default and parses the new run scope", () => {
    expect(parsePermissionReply({ decision: "allow" })).toEqual({ decision: "allow", scope: "once" });
    expect(parsePermissionReply({ decision: "allow", scope: "run" })).toEqual({ decision: "allow", scope: "run" });
    expect(parsePermissionReply({ decision: "allow", scope: "forever" })).toBeNull();
  });

  it("rejects run scope without run and agent metadata without settling the request", async () => {
    const broker = new PermissionBroker();
    const plain = broker.request("chat", "bash", "command");
    const missingAgent = broker.request("chat", "bash", "command", { runId: "run" });
    for (const request of [plain, missingAgent]) {
      expect(request.info.scopes).toEqual(["once", "session"]);
      expect(broker.resolve(request.info.id, { decision: "allow", scope: "run" })).toBe(false);
      expect(broker.get(request.info.id)).toBe(request.info);
      expect(broker.resolve(request.info.id, { decision: "deny", scope: "once" })).toBe(true);
      await expect(request.reply).resolves.toEqual({ decision: "deny", scope: "once" });
    }
  });

  it("advertises and resolves run scope only for an identified run and agent", async () => {
    const broker = new PermissionBroker(), request = broker.request("session", "bash", "command", { runId: "run", agentId: "burt" });
    expect(request.info.scopes).toEqual(["once", "run", "session"]);
    expect(broker.resolve(request.info.id, { decision: "allow", scope: "run" })).toBe(true);
    await expect(request.reply).resolves.toEqual({ decision: "allow", scope: "run" });
    expect(broker.get(request.info.id)).toBeNull();
  });

  it("isolates nested metadata from caller mutations and refuses edits to returned snapshots", async () => {
    const broker = new PermissionBroker();
    const rule = { source: "rule" as const, tool: "file_write", action: "ask" as const, reason: "Original" };
    const impact = { kind: "file-write" as const, filesKnown: true, files: ["a.ts"] };
    const request = broker.request("s", "file_write", "a.ts", { runId: "r", agentId: "a", rule, impact });
    rule.reason = "Changed"; impact.files.push("b.ts");
    expect(request.info.rule?.reason).toBe("Original");
    expect(request.info.impact?.files).toEqual(["a.ts"]);
    expect(Object.isFrozen(request.info)).toBe(true);
    expect(Object.isFrozen(request.info.rule)).toBe(true);
    expect(Object.isFrozen(request.info.impact?.files)).toBe(true);
    expect(Object.isFrozen(request.info.scopes)).toBe(true);
    expect(() => { (request.info.impact!.files as string[]).push("c.ts"); }).toThrow();
    broker.resolve(request.info.id, { decision: "deny", scope: "once" }); await request.reply;
  });

  it("marks legacy requests without impact evidence as unknown rather than inferring shell files", async () => {
    const broker = new PermissionBroker(), request = broker.request("s", "bash", "echo secret > real.txt");
    expect(request.info.impact).toEqual({ kind: "unknown", filesKnown: false, files: [] });
    expect(request.info.rule).toEqual({ source: "unknown", action: "ask" });
    broker.resolve(request.info.id, { decision: "deny", scope: "once" }); await request.reply;
  });
});
