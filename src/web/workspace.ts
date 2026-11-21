/**
 * Workspace file API helpers — all paths confined under cwd.
 */

import { mkdir, readdir, readFile, writeFile, stat } from "node:fs/promises";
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
  const abs = safeWorkspacePath(cwd, relPath);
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
  const abs = safeWorkspacePath(cwd, relPath);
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
  const rel = relative(cwdResolved(cwd), abs).replace(/\\/g, "/");
  return { content, path: rel };
}

export async function writeWorkspaceFile(
  cwd: string,
  relPath: string,
  content: string,
): Promise<void> {
  const abs = safeWorkspacePath(cwd, relPath);
  if (!abs) throw new Error("Invalid path");
  const st = await stat(abs).catch(() => null);
  if (st && !st.isFile()) throw new Error("Not a file");
  await mkdir(dirname(abs), { recursive: true });
  await writeFile(abs, content, "utf-8");
}
