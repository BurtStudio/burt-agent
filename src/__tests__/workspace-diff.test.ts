import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it } from "vitest";
import { gitFileVersions } from "../web/git.js";

let root: string;
const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { stdio: "ignore" });
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "burt-diff-"));
  git("init", "-q", "--initial-branch=main"); mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src/app.js"), "const value = 1;\n");
  writeFileSync(join(root, "remove.txt"), "previous text\n");
  writeFileSync(join(root, "image.bin"), Buffer.from([1, 0, 2, 3]));
  git("add", "-A"); git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "initial");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
it("returns HEAD and working content without raw diff headers or executing diff filters", async () => {
  git("config", "diff.external", "touch injected");
  git("config", "diff.fixture.textconv", "touch injected");
  writeFileSync(join(root, ".gitattributes"), "*.js diff=fixture\n");
  writeFileSync(join(root, "src/app.js"), "const value = 2;\nconst other = 3;\n");
  const result = await gitFileVersions(root, "src/app.js");
  expect(result).toMatchObject({ kind: "text", change: "modified", original: "const value = 1;\n", modified: "const value = 2;\nconst other = 3;\n" });
  expect(result.baseRevision).toMatch(/^[a-f0-9]{40}$/);
  expect(() => execFileSync("test", ["-e", join(root, "injected")])).toThrow();
});
it("handles new, deleted, unchanged and binary files", async () => {
  writeFileSync(join(root, "new.txt"), "new content\n"); unlinkSync(join(root, "remove.txt"));
  expect(await gitFileVersions(root, "new.txt")).toMatchObject({ kind: "text", change: "added", originalExists: false, modified: "new content\n" });
  expect(await gitFileVersions(root, "remove.txt")).toMatchObject({ kind: "text", change: "deleted", modifiedExists: false, original: "previous text\n", modified: "" });
  expect(await gitFileVersions(root, "src/app.js")).toMatchObject({ change: "unchanged" });
  const binary = await gitFileVersions(root, "image.bin");
  expect(binary.kind).toBe("binary"); expect("original" in binary).toBe(false);
});
it("keeps shell characters literal, bounds large files and rejects traversal or symlink escapes", async () => {
  const name = "$(touch injected)"; writeFileSync(join(root, name), "literal\n");
  expect(await gitFileVersions(root, name)).toMatchObject({ kind: "text", modified: "literal\n" });
  writeFileSync(join(root, "large.txt"), Buffer.alloc(2 * 1024 * 1024 + 1, 65));
  expect((await gitFileVersions(root, "large.txt")).kind).toBe("large");
  symlinkSync("/etc/hosts", join(root, "escape.txt"));
  for (const path of ["../outside", "/etc/hosts", ".git/config", "escape.txt", "src/../../outside"]) await expect(gitFileVersions(root, path)).rejects.toThrow();
});
