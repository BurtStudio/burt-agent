/**
 * Workspace file API helpers — all paths confined under cwd.
 */

import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

const MAX_READ_BYTES = 2 * 1024 * 1024;

/** Directory names to hide in the explorer (at any depth). */
const HIDDEN_DIRS = new Set([
  "node_modules",
  ".git",
  ".svn",
  "dist",
  ".next",
  ".turbo",
  "coverage",
]);

export function safeWorkspacePath(cwd: string, rel: string): string | null {
  const cwdResolved = resolve(cwd);
  const abs = resolve(join(cwdResolved, rel));
  const prefix = cwdResolved.endsWith(sep) ? cwdResolved : cwdResolved + sep;
  if (abs !== cwdResolved && !abs.startsWith(prefix)) {
    return null;
  }
  return abs;
}

/** Resolve an existing path, or an existing ancestor of a new file, inside the workspace. */
async function safeWorkspacePathReal(cwd: string, rel: string, allowMissing = false): Promise<string | null> {
  const lexical = safeWorkspacePath(cwd, rel);
  if (!lexical) return null;
  const cwdAbsolute = resolve(cwd);
  const cwdReal = await realpath(cwdAbsolute);
  const prefix = cwdReal.endsWith(sep) ? cwdReal : cwdReal + sep;
  const missing: string[] = [];
  let candidate = lexical;
  for (;;) {
    try {
      await lstat(candidate);
    } catch (error) {
      if (!allowMissing || (error as NodeJS.ErrnoException).code !== "ENOENT" || candidate === cwdAbsolute) throw error;
      missing.unshift(basename(candidate));
      candidate = dirname(candidate);
      continue;
    }
    // A dangling link exists according to lstat but fails realpath. Propagate
    // that error instead of treating it as a file the editor can create.
    const real = await realpath(candidate);
    return real === cwdReal || real.startsWith(prefix) ? join(real, ...missing) : null;
  }
}

function cwdResolved(cwd: string): string {
  return resolve(cwd);
}

export function workspaceLabel(cwd: string): string {
  return basename(cwdResolved(cwd));
}

export interface DirEntry {
  name: string;
  path: string;
  kind: "file" | "dir";
}

/**
 * List direct children of `relPath` (relative to cwd).
 */
export async function listDir(
  cwd: string,
  relPath: string,
): Promise<DirEntry[]> {
  const abs = await safeWorkspacePathReal(cwd, relPath);
  if (!abs) throw new Error("Invalid path");
  const st = await stat(abs);
  if (!st.isDirectory()) throw new Error("Not a directory");

  const names = await readdir(abs, { withFileTypes: true });
  const entries: DirEntry[] = [];

  for (const d of names) {
    if (d.name.startsWith(".")) continue;
    if (d.isDirectory() && HIDDEN_DIRS.has(d.name)) continue;

    const childRel = relPath ? `${relPath}/${d.name}` : d.name;
    entries.push({
      name: d.name,
      path: childRel.replace(/\\/g, "/"),
      kind: d.isDirectory() ? "dir" : "file",
    });
  }

  entries.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  return entries;
}

export async function readWorkspaceFile(
  cwd: string,
  relPath: string,
): Promise<{ content: string; path: string }> {
  const abs = await safeWorkspacePathReal(cwd, relPath);
  if (!abs) throw new Error("Invalid path");
  const st = await stat(abs);
  if (!st.isFile()) throw new Error("Not a file");
  if (st.size > MAX_READ_BYTES) {
    throw new Error(`File too large (max ${MAX_READ_BYTES} bytes)`);
  }
  const buf = await readFile(abs);
  const scan = Math.min(buf.length, 8192);
  for (let i = 0; i < scan; i++) {
    if (buf[i] === 0) {
      throw new Error("Binary file (not shown in editor)");
    }
  }
  const content = buf.toString("utf-8");
  const rel = relative(cwdResolved(cwd), resolve(join(cwd, relPath))).replace(/\\/g, "/");
  return { content, path: rel };
}

export async function writeWorkspaceFile(
  cwd: string,
  relPath: string,
  content: string,
): Promise<void> {
  const abs = await safeWorkspacePathReal(cwd, relPath, true);
  if (!abs) throw new Error("Invalid path");
  await mkdir(dirname(abs), { recursive: true });
  if (await safeWorkspacePathReal(cwd, relPath, true) !== abs) throw new Error("The file path changed while saving");
  const file = await open(abs, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!(await file.stat()).isFile()) throw new Error("Not a file");
    await file.truncate(0);
    await file.writeFile(content, "utf-8");
  } finally {
    await file.close();
  }
}
