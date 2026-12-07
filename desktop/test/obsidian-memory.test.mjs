import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { obsidianMemory } from "../obsidian-memory.mjs";

function fixture(t) {
  const temp = mkdtempSync(join(realpathSync(tmpdir()), "burt-obsidian-"));
  const folder = join(temp, "vault"), data = join(temp, "profile");
  mkdirSync(join(folder, "projects"), { recursive: true });
  mkdirSync(data);
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  return { temp, folder, data, library: obsidianMemory(data) };
}

test("remembers the folder and updates the original Markdown, preserving line endings and permissions", t => {
  const { folder, data, library } = fixture(t);
  const path = "projects/笔记.md", file = join(folder, path);
  writeFileSync(file, "---\r\ntags: [project]\r\n---\r\n# Notes\r\n原文\r\n", { mode: 0o640 });
  assert.deepEqual(library.list(), { folder: null, notes: [] });
  assert.deepEqual(library.link(folder).notes, [path]);
  const reopened = obsidianMemory(data);
  const { note } = reopened.read(path);
  const update = note.text.replaceAll("\r\n", "\n").replace("原文", "更新");
  assert.notEqual(reopened.save(path, note.revision, update).note.revision, note.revision);
  assert.equal(readFileSync(file, "utf8"), note.text.replace("原文", "更新"));
  assert.equal(statSync(file).mode & 0o777, 0o640);
});

test("rejects stale revisions and keeps the existing note after the directory is changed", t => {
  const { temp, folder, library } = fixture(t);
  writeFileSync(join(folder, "notes.md"), "original");
  library.link(folder);
  const { note } = library.read("notes.md");
  writeFileSync(join(folder, "notes.md"), "edit from Obsidian");
  assert.throws(() => library.save("notes.md", note.revision, "draft"), /OBSIDIAN_CHANGED/);
  const other = join(temp, "other");
  mkdirSync(other);
  writeFileSync(join(other, "notes.md"), "original");
  library.link(other);
  assert.throws(() => library.save("notes.md", note.revision, "draft"), /OBSIDIAN_CHANGED/);
  assert.equal(readFileSync(join(folder, "notes.md"), "utf8"), "edit from Obsidian");
  assert.equal(readFileSync(join(other, "notes.md"), "utf8"), "original");
});

test("limits listing and editing to Markdown inside the chosen folder", t => {
  const { temp, folder, library } = fixture(t);
  writeFileSync(join(temp, "outside.md"), "outside");
  writeFileSync(join(folder, "keep.md"), "inside");
  writeFileSync(join(folder, "skip.json"), "{}");
  mkdirSync(join(folder, ".obsidian"));
  writeFileSync(join(folder, ".obsidian", "skip.md"), "hidden");
  symlinkSync(join(temp, "outside.md"), join(folder, "alias.md"));
  assert.deepEqual(library.link(folder).notes, ["keep.md"]);
  for (const path of ["../outside.md", "alias.md", ".obsidian/skip.md", "skip.json"]) {
    assert.throws(() => library.read(path), /OBSIDIAN_UNAVAILABLE/);
  }
});
