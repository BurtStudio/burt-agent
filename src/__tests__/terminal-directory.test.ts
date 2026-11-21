import { afterEach, beforeEach, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { terminalDirectory } from "../web/terminal.js";
let base: string; let root: string;
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "burt-terminal-"))); root = join(base, "workspace");
  mkdirSync(root); mkdirSync(join(root, "child")); mkdirSync(join(base, "outside"));
});
afterEach(() => rmSync(base, { recursive: true, force: true }));
it("uses the workspace itself by default, without duplicating an absolute path", () => expect(terminalDirectory(root)).toBe(root));
it("resolves an absolute workspace directory safely", () => expect(terminalDirectory(root, root)).toBe(root));
it("resolves an existing relative subdirectory", () => expect(terminalDirectory(root, "child")).toBe(join(root, "child")));
it("rejects missing, file, escaping and symlink-escaping directories", () => {
  writeFileSync(join(root, "file"), "fixture"); symlinkSync(join(base, "outside"), join(root, "link"));
  for (const path of ["missing", "file", "../outside", join(base, "outside"), "link"]) expect(terminalDirectory(root, path)).toBeNull();
});
