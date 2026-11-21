import { describe, expect, it } from "vitest";
import type { PermissionContext, PermissionRule } from "../permissions/permission.js";
import { createPermissionContext } from "../permissions/permission.js";
import { permissionMetadata } from "../web/permission-metadata.js";

const ask = { behavior: "ask" as const };

describe("permission request metadata", () => {
  it("snapshots the exact matching rule without including file contents", () => {
    const context = createPermissionContext("normal", [
      { tool: "file_write", inputPattern: "src/*", behavior: "ask", reason: "Review source changes" },
    ]);
    const metadata = permissionMetadata("file_write", { file_path: "src/button.tsx", content: "private fixture body" },
      { behavior: "ask", message: "Review source changes" }, context);
    expect(metadata.rule).toEqual({ source: "rule", tool: "file_write", pattern: "src/*", action: "ask", reason: "Review source changes" });
    expect(metadata.impact).toEqual({ kind: "file-write", filesKnown: true, files: ["src/button.tsx"] });
    expect(JSON.stringify(metadata)).not.toContain("private fixture body");
  });

  it("uses the rule that actually matched the input, rather than another rule for the tool", () => {
    const context = createPermissionContext("normal", [
      { tool: "bash", inputPattern: "git push *", behavior: "ask", reason: "Remote operation" },
      { tool: "*", behavior: "ask", reason: "Ask before other operations" },
    ]);
    const metadata = permissionMetadata("bash", { command: "git commit -m fixture" },
      { behavior: "ask", message: "Ask before other operations" }, context);
    expect(metadata.rule).toMatchObject({ source: "rule", tool: "*", action: "ask", reason: "Ask before other operations" });
    expect(metadata.rule.pattern).toBeUndefined();
    expect(JSON.stringify(metadata)).not.toContain("Remote operation");
  });

  const escalatedContexts: [string, () => PermissionContext][] = [
    ["allow rule", () => createPermissionContext("normal", [{ tool: "bash", inputPattern: "git *", behavior: "allow", reason: "Configured allow" }])],
    ["permissive mode", () => createPermissionContext("permissive")],
    ["session override", () => {
      const context = createPermissionContext("normal", [{ tool: "bash", behavior: "ask" }]);
      context.sessionOverrides.set("bash", "allow");
      return context;
    }],
  ];
  it.each(escalatedContexts)("attributes an ask escalation after %s to the tool", (_name, makeContext) => {
    const metadata = permissionMetadata("bash", { command: "git status" },
      { behavior: "ask", message: "Tool requires confirmation" }, makeContext());
    expect(metadata.rule).toMatchObject({ source: "tool", action: "ask", reason: "Tool requires confirmation" });
    expect(metadata.rule.pattern).toBeUndefined();
    expect(JSON.stringify(metadata)).not.toContain("Configured allow");
  });

  it("preserves the captured rule explanation when a concurrent run grant changes the context", () => {
    const context = createPermissionContext("normal", [
      { tool: "bash", inputPattern: "git *", behavior: "ask", reason: "Original" },
    ]);
    context.runOverrides = new Map([["bash", "allow" as const]]);
    const metadata = permissionMetadata("bash", { command: "git status" }, {
      behavior: "ask", message: "Original",
      explanation: { source: "rule", tool: "bash", pattern: "git *", action: "ask", reason: "Original" },
    }, context);
    expect(metadata.rule).toEqual({ source: "rule", tool: "bash", pattern: "git *", action: "ask", reason: "Original" });
  });

  it("reports the default ask without inventing a matching rule", () => {
    const metadata = permissionMetadata("custom_tool", {}, ask, createPermissionContext());
    expect(metadata.rule).toMatchObject({ source: "default", action: "ask" });
    expect(metadata.rule.pattern).toBeUndefined();
    expect(metadata.rule.reason).toBeUndefined();
  });

  it.each([
    ["file_write", "file-write"],
    ["file_edit", "file-edit"],
  ] as const)("uses only the declared target of %s", (tool, kind) => {
    const metadata = permissionMetadata(tool, {
      file_path: "src/screen.tsx", content: "write-body fixture", old_string: "old-body fixture", new_string: "new-body fixture",
      files: ["not-an-authoritative-target.ts"],
    }, ask, createPermissionContext());
    expect(metadata.impact).toEqual({ kind, filesKnown: true, files: ["src/screen.tsx"] });
    const serialized = JSON.stringify(metadata);
    for (const forbidden of ["write-body fixture", "old-body fixture", "new-body fixture", "not-an-authoritative-target.ts"]) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  it("uses a nonempty path fallback without normalizing the supplied path", () => {
    const path = "./src/space name.ts";
    const metadata = permissionMetadata("file_edit", { file_path: "  ", path }, ask, createPermissionContext());
    expect(metadata.impact).toEqual({ kind: "file-edit", filesKnown: true, files: [path] });
  });

  it.each([
    {},
    { file_path: " \t ", path: "" },
    { file_path: 42 },
    { file_path: ["src/guess.ts"] },
  ])("does not invent a file target for invalid or missing file input %#", input => {
    const metadata = permissionMetadata("file_write", input, ask, createPermissionContext());
    expect(metadata.impact).toEqual({ kind: "file-write", filesKnown: false, files: [] });
  });

  it.each([
    ["bash", { command: "printf '39 tests passed' > result.txt && git commit -m fixture && git push", file_path: "not-proven.ts" }, "shell"],
    ["web_fetch", { url: "https://example.invalid/data", path: "not-proven.json" }, "network"],
    ["plugin_change", { file_path: "not-proven.ts", files: ["other.ts"], testsPassed: 39 }, "unknown"],
  ] as const)("keeps %s file effects unknown instead of guessing from input", (tool, input, kind) => {
    const metadata = permissionMetadata(tool, input, ask, createPermissionContext());
    expect(metadata.impact).toEqual({ kind, filesKnown: false, files: [] });
    const serialized = JSON.stringify(metadata);
    for (const forbidden of ["39 tests passed", "testsPassed", "result.txt", "not-proven", "other.ts", "git push"]) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  it("retains the original snapshot when caller rules, decision and input later change", () => {
    const rule: PermissionRule = { tool: "file_edit", inputPattern: "src/*", behavior: "ask", reason: "Original reason" };
    const context = createPermissionContext("normal", [rule]);
    const input = { file_path: "src/original.ts", new_string: "original body" };
    const decision = { behavior: "ask" as const, message: "Original reason" };
    const metadata = permissionMetadata("file_edit", input, decision, context);
    rule.tool = "bash"; rule.inputPattern = "*"; rule.behavior = "allow"; rule.reason = "Changed reason";
    input.file_path = "changed.ts"; input.new_string = "changed body"; decision.message = "Changed decision";
    context.rules.push({ tool: "*", behavior: "deny", reason: "Later rule" });
    expect(metadata.rule).toEqual({ source: "rule", tool: "file_edit", pattern: "src/*", action: "ask", reason: "Original reason" });
    expect(metadata.impact).toEqual({ kind: "file-edit", filesKnown: true, files: ["src/original.ts"] });
  });
});
