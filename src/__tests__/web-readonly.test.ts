import { afterEach, beforeEach, expect, it } from "vitest";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { getGitStatus, gitAdd, gitCommit, gitDiff, gitLogPage } from "../web/git.js";
import { workspaceSearch } from "../web/search.js";
let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "burt-readonly-"));
  execFileSync("git", ["init", "--initial-branch=main"], { cwd: root, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "CI fixture"], { cwd: root });
  execFileSync("git", ["config", "user.email", "fixture@example.invalid"], { cwd: root });
  writeFileSync(join(root, "fixture.txt"), "searchable synthetic text\n");
  execFileSync("git", ["add", "fixture.txt"], { cwd: root });
  execFileSync("git", ["commit", "-m", "fixture"], { cwd: root, stdio: "ignore" });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
it("treats Git diff shell substitutions as a literal path", async () => {
  await gitDiff(root, "$(touch injected)"); expect(existsSync(join(root, "injected"))).toBe(false);
});
it("does not execute configured external diff tools on GET", async () => {
  execFileSync("git", ["config", "diff.external", "touch injected"], { cwd: root });
  writeFileSync(join(root, "fixture.txt"), "changed\n");
  expect(await gitDiff(root, "fixture.txt")).toContain("changed"); expect(existsSync(join(root, "injected"))).toBe(false);
});
it("treats search shell substitutions as a literal query", async () => {
  expect(await workspaceSearch(root, "$(touch injected)")).toEqual([]); expect(existsSync(join(root, "injected"))).toBe(false);
});
it("preserves ordinary search results", async () => {
  expect((await workspaceSearch(root, "searchable")).some(r => r.file.endsWith("fixture.txt") && r.text.includes("synthetic"))).toBe(true);
});

it("does not run repository filesystem-monitor hooks during GET status", async () => {
  const hook = join(root, "monitor.sh");
  writeFileSync(hook, "#!/bin/sh\ntouch injected\n"); chmodSync(hook, 0o700);
  execFileSync("git", ["config", "core.fsmonitor", hook], { cwd: root });
  expect((await getGitStatus(root)).branch).toBe("main"); expect(existsSync(join(root, "injected"))).toBe(false);
});

it("keeps shell metacharacters literal in authorized Git file and message operations", async () => {
  const name = "$(touch injected)"; writeFileSync(join(root, name), "literal filename\n");
  await gitAdd(root, [name]); await gitCommit(root, "$(touch message-injected)");
  expect(existsSync(join(root, "injected"))).toBe(false);
  expect(existsSync(join(root, "message-injected"))).toBe(false);
  expect((await gitLogPage(root, 1)).log[0].subject).toBe("$(touch message-injected)");
});
