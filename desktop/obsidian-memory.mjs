import { createHash, randomUUID } from "node:crypto";
import { chmodSync, closeSync, constants, existsSync, fstatSync, linkSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";

const MAX_NOTE_BYTES = 1_024_000;
const MAX_NOTES = 4_000;

function noteFile(folder, path) {
  if (!folder || typeof path !== "string" || !/\.md$/i.test(path) || isAbsolute(path) || path.split("/").some(part => !part || part.startsWith("."))) {
    throw Error("OBSIDIAN_UNAVAILABLE");
  }
  const file = join(folder, path);
  if (realpathSync(dirname(file)) !== dirname(file)) throw Error("OBSIDIAN_UNAVAILABLE");
  return file;
}

function readNote(folder, path) {
  const file = noteFile(folder, path);
  if (realpathSync(file) !== file) throw Error("OBSIDIAN_UNAVAILABLE");
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > MAX_NOTE_BYTES) throw Error("OBSIDIAN_SIZE");
    const bytes = readFileSync(fd);
    if (bytes.length > MAX_NOTE_BYTES) throw Error("OBSIDIAN_SIZE");
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    const revision = createHash("sha256").update(file).update("\0").update(bytes).digest("hex");
    return { path, text, revision, mode: info.mode & 0o777 };
  } finally { closeSync(fd); }
}

function publicNote({ mode, ...note }) { return note; }

export function obsidianMemory(dataDir) {
  const binding = join(dataDir, "obsidian-memory.json");
  function linkedFolder() {
    let config;
    try { config = JSON.parse(readFileSync(binding, "utf8")); }
    catch (e) { if (e.code === "ENOENT") return null; throw e; }
    const folder = config.folder;
    if (typeof folder !== "string" || !isAbsolute(folder) || realpathSync(folder) !== folder || !statSync(folder).isDirectory()) {
      throw Error("OBSIDIAN_UNAVAILABLE");
    }
    return folder;
  }
  function list(folder) {
    if (!folder) return { folder: null, notes: [] };
    const notes = [];
    const pending = [folder];
    while (pending.length && notes.length < MAX_NOTES) {
      const directory = pending.pop();
      if (realpathSync(directory) !== directory) continue;
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        if (entry.name.startsWith(".")) continue;
        const file = join(directory, entry.name);
        if (entry.isDirectory()) pending.push(file);
        else if (entry.isFile() && /\.md$/i.test(entry.name)) notes.push(relative(folder, file));
        if (notes.length >= MAX_NOTES) break;
      }
    }
    return { folder, notes: notes.sort((a, b) => a.localeCompare(b)), limited: notes.length === MAX_NOTES };
  }
  return {
    configured: () => existsSync(binding),
    folder: linkedFolder,
    list() { return list(linkedFolder()); },
    read(path) { return { note: publicNote(readNote(linkedFolder(), path)) }; },
    link(path) {
      const folder = realpathSync(path);
      const result = list(folder);
      replaceFile(binding, JSON.stringify({ folder }), 0o600);
      return result;
    },
    save(path, revision, text) {
      if (typeof revision !== "string" || !/^[a-f0-9]{64}$/.test(revision) || typeof text !== "string") throw Error("OBSIDIAN_UNAVAILABLE");
      if (Buffer.byteLength(text, "utf8") > MAX_NOTE_BYTES) throw Error("OBSIDIAN_SIZE");
      const folder = linkedFolder();
      const current = readNote(folder, path);
      if (revision !== current.revision) throw Error("OBSIDIAN_CHANGED");
      // Text areas normalize CRLF on input. Keep the note's original line endings.
      if (/\r\n/.test(current.text) && !/(?<!\r)\n/.test(current.text)) text = text.replace(/(?<!\r)\n/g, "\r\n");
      if (Buffer.byteLength(text, "utf8") > MAX_NOTE_BYTES) throw Error("OBSIDIAN_SIZE");
      if (text !== current.text) replaceFile(join(folder, path), text, current.mode, () => {
        if (readNote(folder, path).revision !== revision) throw Error("OBSIDIAN_CHANGED");
      });
      return { note: publicNote(readNote(folder, path)) };
    },
    create(folder, path, text) {
      if (folder !== linkedFolder() || Buffer.byteLength(text, "utf8") > MAX_NOTE_BYTES) throw Error("OBSIDIAN_CHANGED");
      const file = noteFile(folder, path);
      const temp = join(dirname(file), `.burt-memory-${randomUUID()}.tmp`);
      try {
        writeFileSync(temp, text, { flag: "wx", mode: 0o600, flush: true });
        // Publish a complete file exclusively, even if Obsidian creates it during review.
        linkSync(temp, noteFile(folder, path));
      } catch (error) {
        if (error.code === "EEXIST") throw Error("OBSIDIAN_CHANGED");
        throw error;
      } finally { rmSync(temp, { force: true }); }
    },
  };
}

function replaceFile(path, text, mode, check = () => {}) {
  const temp = join(dirname(path), `.burt-memory-${randomUUID()}.tmp`);
  try {
    writeFileSync(temp, text, { flag: "wx", mode, flush: true });
    chmodSync(temp, mode);
    check();
    renameSync(temp, path);
  } finally { rmSync(temp, { force: true }); }
}
