import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it } from "vitest";
import { getGitStatus, gitAdd, gitCommitFileDiff, gitCommitFiles, gitFileVersions, gitLogPage, gitReset } from "../web/git.js";

let root: string;
const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { stdio: "ignore" });
const commit = (message: string) => git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", message);
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "burt-diff-"));
  git("init", "-q", "--initial-branch=main"); mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src/app.js"), "const value = 1;\n");
  writeFileSync(join(root, "remove.txt"), "previous text\n");
  writeFileSync(join(root, "image.bin"), Buffer.from([1, 0, 2, 3]));
  git("add", "-A"); commit("initial");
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
it("separates staged and unstaged changes in the same file", async () => {
  const file = "src/app.js";
  writeFileSync(join(root, file), "staged\n");
  await gitAdd(root, [file]);
  writeFileSync(join(root, file), "working\n");
  expect((await getGitStatus(root)).entries).toContainEqual({ path: file, staged: true, status: "MM", originalPath: undefined });
  expect(await gitFileVersions(root, file, "staged")).toMatchObject({ original: "const value = 1;\n", modified: "staged\n" });
  expect(await gitFileVersions(root, file, "unstaged")).toMatchObject({ original: "staged\n", modified: "working\n" });
  await gitReset(root, [file]);
  expect(await gitFileVersions(root, file, "unstaged")).toMatchObject({ original: "const value = 1;\n", modified: "working\n" });
});
it("preserves spaces and rename sources in the Git catalog", async () => {
  git("mv", "remove.txt", "new name.txt");
  const entry = (await getGitStatus(root)).entries[0];
  expect(entry).toMatchObject({ path: "new name.txt", originalPath: "remove.txt", staged: true });
  expect(await gitFileVersions(root, entry.path, "staged", entry.originalPath)).toMatchObject({ original: "previous text\n", modified: "previous text\n" });
  await gitReset(root, [entry.path, entry.originalPath!]);
  expect((await getGitStatus(root)).entries.every(row => !row.staged)).toBe(true);
});
it("keeps shell characters literal, bounds large files and rejects traversal or symlink escapes", async () => {
  const name = "$(touch injected)"; writeFileSync(join(root, name), "literal\n");
  expect(await gitFileVersions(root, name)).toMatchObject({ kind: "text", modified: "literal\n" });
  writeFileSync(join(root, "large.txt"), Buffer.alloc(2 * 1024 * 1024 + 1, 65));
  expect((await gitFileVersions(root, "large.txt")).kind).toBe("large");
  symlinkSync("/etc/hosts", join(root, "escape.txt"));
  for (const path of ["../outside", "/etc/hosts", ".git/config", "escape.txt", "src/../../outside"]) await expect(gitFileVersions(root, path)).rejects.toThrow();
});

it("shows changes committed in each version regardless of the working tree", async () => {
  const initial = (await gitLogPage(root)).log[0].id;
  writeFileSync(join(root, "src/app.js"), "const value = 2;\n");
  git("mv", "remove.txt", "new name #100%.txt");
  writeFileSync(join(root, "image.bin"), Buffer.from([1, 0, 2, 4]));
  git("add", "-A"); commit("next");
  const next = (await gitLogPage(root)).log[0].id;
  writeFileSync(join(root, "src/app.js"), "uncommitted\n");
  expect(await gitCommitFiles(root, next)).toMatchObject({ parent: initial, merge: false,
    files: expect.arrayContaining([{ path: "new name #100%.txt", originalPath: "remove.txt", status: "R" }, { path: "src/app.js", originalPath: undefined, status: "M" }]) });
  expect(await gitCommitFileDiff(root, next, "src/app.js")).toMatchObject({ kind: "text", lines: ["@@ -1,1 +1,1 @@", "-const value = 1;", "+const value = 2;"] });
  expect(await gitCommitFileDiff(root, next, "new name #100%.txt")).toMatchObject({ kind: "text", originalPath: "remove.txt", lines: [] });
  expect(await gitCommitFileDiff(root, next, "image.bin")).toMatchObject({ kind: "binary" });
  expect(await gitCommitFiles(root, initial)).toMatchObject({ parent: null, files: expect.arrayContaining([{ path: "src/app.js", originalPath: undefined, status: "A" }]) });
  expect(await gitCommitFileDiff(root, initial, "src/app.js")).toMatchObject({ lines: expect.arrayContaining(["+const value = 1;"]) });
  await expect(gitCommitFileDiff(root, next, "../../outside")).rejects.toThrow("File is not changed");
  await expect(gitCommitFiles(root, "--output=/tmp/file")).rejects.toThrow("Invalid commit ID");
});

it("uses the first parent for merges and paginates against the same branch tip", async () => {
  const first = (await gitLogPage(root)).log[0].id;
  git("checkout", "-qb", "topic");
  git("rm", "remove.txt"); commit("remove on topic");
  git("checkout", "-q", "main");
  writeFileSync(join(root, "main.txt"), "already on main\n");
  git("add", "-A"); commit("advance main");
  const main = (await gitLogPage(root)).log[0].id;
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "merge", "--no-ff", "-qm", "merge topic", "topic");
  const page = await gitLogPage(root, 1);
  const merge = page.log[0].id;
  expect(await gitCommitFiles(root, merge)).toMatchObject({ parent: main, merge: true, files: [{ path: "remove.txt", status: "D" }] });
  expect(await gitCommitFileDiff(root, merge, "remove.txt")).toMatchObject({ change: "deleted", lines: expect.arrayContaining(["-previous text"]) });
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "new tip");
  const older = await gitLogPage(root, 100, page.nextOffset!, page.anchor!);
  expect(older.log.map(entry => entry.id)).toHaveLength(3);
  expect(older.log.at(-1)?.id).toBe(first);
  expect(older.log.some(entry => entry.subject === "new tip")).toBe(false);
  expect(older.nextOffset).toBeNull();
});

it("identifies shallow history as missing a parent without listing existing files as newly added", async () => {
  const first = (await gitLogPage(root)).log[0].id;
  writeFileSync(join(root, "src/app.js"), "modified\n");
  git("add", "-A"); commit("shallow tip");
  const shallow = join(root, "shallow-clone");
  git("clone", "--depth=1", pathToFileURL(root).href, shallow);
  const tip = (await gitLogPage(shallow)).log[0].id;
  expect(await gitCommitFiles(shallow, tip)).toMatchObject({ parent: first, parentUnavailable: true, files: [] });
  await expect(gitCommitFileDiff(shallow, tip, "src/app.js")).rejects.toThrow("Parent commit is unavailable locally");
});

it("reads partial-clone outlines offline and downloads only on request", async () => {
  git("config", "uploadpack.allowFilter", "true");
  writeFileSync(join(root, "src/app.js"), "const value = 3;\n");
  git("add", "-A"); commit("partial clone sample");
  const partial = join(root, "blobless-clone");
  git("clone", "--filter=blob:none", "--no-checkout", pathToFileURL(root).href, partial);
  const tip = (await gitLogPage(partial)).log[0].id;
  expect(await gitCommitFiles(partial, tip)).toMatchObject({ parentUnavailable: false, files: [{ path: "src/app.js", status: "M" }] });
  const paths = ["src/app.js", "image.bin"];
  const refs = execFileSync("git", ["-C", partial, "show-ref"], { encoding: "utf8" });
  expect(await gitCommitFileDiff(partial, tip, paths[0])).toMatchObject({ kind: "missing", canDownload: true, downloadFailed: false });
  const result = await gitCommitFileDiff(partial, tip, paths[0], true);
  expect(result).toMatchObject({ kind: "text", lines: expect.arrayContaining(["-const value = 1;", "+const value = 3;"]) });
  expect(await gitCommitFileDiff(partial, tip, paths[0])).toEqual(result);
  expect(execFileSync("git", ["-C", partial, "show-ref"], { encoding: "utf8" })).toBe(refs);
  expect(() => execFileSync("git", ["-C", partial, "--no-lazy-fetch", "cat-file", "-e", `HEAD:${paths[1]}`], { stdio: "ignore" })).toThrow();
  execFileSync("git", ["-C", partial, "remote", "set-url", "origin", pathToFileURL(join(root, "missing-remote")).href], { stdio: "ignore" });
  const initial = (await gitLogPage(root)).log.at(-1)!.id;
  expect(await gitCommitFileDiff(partial, initial, paths[1], true)).toMatchObject({ kind: "missing", canDownload: true, downloadFailed: true });
});
