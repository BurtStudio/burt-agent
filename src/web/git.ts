/**
 * Git helpers for the web workspace.
 * All operations confined under cwd.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolve } from "node:path";
import { dirname, isAbsolute, relative } from "node:path";
import { lstat, open, realpath } from "node:fs/promises";
import { constants } from "node:fs";
import { structuredPatch } from "diff";
import { safeWorkspacePath } from "./workspace.js";

const execFileAsync = promisify(execFile);
const readEnv = () => ({ ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1" });

function readGit(cwd: string, args: string[], maxBuffer = 4 * 1024 * 1024) {
  return execFileAsync("git", ["-c", "core.fsmonitor=false", "--no-pager", ...args], {
    cwd: resolve(cwd), encoding: "utf-8", maxBuffer,
    env: readEnv(),
  });
}

export interface GitStatusEntry {
  path: string;
  status: string;
  staged?: boolean;
  originalPath?: string;
}

export interface GitStatus {
  entries: GitStatusEntry[];
  branch?: string;
  ahead?: number;
  behind?: number;
}

export async function isGitRepo(cwd: string): Promise<boolean> {
  const abs = safeWorkspacePath(cwd, ".git");
  if (!abs) return false;
  try {
    const { stat } = await import("node:fs/promises");
    const st = await stat(abs);
    return st.isDirectory() || st.isFile();
  } catch {
    return false;
  }
}

export async function getGitStatus(cwd: string): Promise<GitStatus> {
  const [{ stdout: branchOut }, { stdout: remoteOut }, { stdout: statusOut }] = await Promise.all([
    readGit(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]).catch(() => ({ stdout: "HEAD" })),
    readGit(cwd, ["rev-list", "--count", "--left-right", "HEAD...@{u}"]).catch(() => ({ stdout: "0 0" })),
    readGit(cwd, ["status", "--porcelain", "-z", "-uall", "--renames"]),
  ]);
  const [ahead = 0, behind = 0] = remoteOut.trim().split(/\s+/).map(Number);
  const records = statusOut.split("\0");
  const entries: GitStatusEntry[] = [];
  for (let i = 0; i < records.length; i++) {
    const xy = records[i].slice(0, 2);
    const path = records[i].slice(3);
    if (!path) continue;
    const staged = xy[0] !== " " && xy[0] !== "?";
    const originalPath = /[RC]/.test(xy) ? records[++i] : undefined;
    entries.push({ path, status: xy.trimEnd(), staged, originalPath });
  }
  return { entries, branch: branchOut.trim(), ahead, behind };
}

export function gitInlineDiff(path: string, original: string, modified: string) {
  const patch = structuredPatch(path, path, original, modified, undefined, undefined, { context: 3, timeout: 500 });
  if (!patch) return { lines: [], truncated: true };
  const lines: string[] = [];
  let length = 0;
  for (const hunk of patch.hunks) {
    const oldStart = hunk.oldLines ? hunk.oldStart : hunk.oldStart - 1;
    const newStart = hunk.newLines ? hunk.newStart : hunk.newStart - 1;
    lines.push(`@@ -${oldStart},${hunk.oldLines} +${newStart},${hunk.newLines} @@`);
    for (const line of hunk.lines) {
      length += line.length;
      if (lines.length >= 4000 || length > 500_000) return { lines, truncated: true };
      lines.push(line);
    }
  }
  return { lines, truncated: false };
}

export async function gitAdd(cwd: string, paths: string[]): Promise<void> {
  const validated = paths.map((p) => {
    const abs = safeWorkspacePath(cwd, p);
    if (!abs) throw new Error(`Invalid path: ${p}`);
    return p;
  });
  await execFileAsync("git", ["--literal-pathspecs", "add", "--", ...validated], { cwd: resolve(cwd), encoding: "utf-8" });
}

export async function gitReset(cwd: string, paths: string[]): Promise<void> {
  const validated = paths.map((p) => {
    const abs = safeWorkspacePath(cwd, p);
    if (!abs) throw new Error(`Invalid path: ${p}`);
    return p;
  });
  await execFileAsync("git", ["--literal-pathspecs", "reset", "--", ...validated], { cwd: resolve(cwd), encoding: "utf-8" });
}

export async function gitCommit(cwd: string, message: string): Promise<void> {
  await execFileAsync("git", ["commit", "-m", message], { cwd: resolve(cwd), encoding: "utf-8" });
}

/** Push the current branch; sets the upstream to origin on first push. Never prompts for credentials. */
export async function gitPush(cwd: string): Promise<string> {
  const dir = resolve(cwd);
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "echo" };
  let upstream = true;
  try { await execFileAsync("git", ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], { cwd: dir, encoding: "utf-8", env }); } catch { upstream = false; }
  const args = upstream ? ["push"] : ["push", "-u", "origin", "HEAD"];
  const { stdout, stderr } = await execFileAsync("git", args, { cwd: dir, encoding: "utf-8", env, timeout: 120_000 });
  return `${stdout}${stderr}`.trim().slice(-2000);
}

export async function gitDiff(cwd: string, path?: string): Promise<string> {
  if (path !== undefined) {
    const abs = safeWorkspacePath(cwd, path);
    if (!abs) throw new Error(`Invalid path: ${path}`);
  }
  const { stdout } = await readGit(cwd, ["diff", "--no-ext-diff", "--no-textconv", "HEAD", "--", ...(path ? [path] : [])]);
  return stdout;
}

const MAX_DIFF_BYTES = 2 * 1024 * 1024;
type DiffScope = "workspace" | "staged" | "unstaged";

function diffPath(path: string): string {
  if (!path || path.includes("\0") || path.includes("\\") || isAbsolute(path) || path.split("/").some(p => p === ".." || p.toLowerCase() === ".git")) throw new Error("Invalid workspace path");
  const file = path.split("/").filter(p => p && p !== ".").join("/");
  if (!file) throw new Error("Missing file path");
  return file;
}

async function gitBlobSize(root: string, oid?: string) {
  return oid ? Number((await readGit(root, ["cat-file", "-s", oid])).stdout.trim()) : 0;
}

async function gitBlob(root: string, oid?: string): Promise<Buffer> {
  if (!oid) return Buffer.alloc(0);
  return (await execFileAsync("git", ["-c", "core.fsmonitor=false", "cat-file", "blob", oid], {
    cwd: root, encoding: "buffer", maxBuffer: MAX_DIFF_BYTES + 1024, env: readEnv(),
  })).stdout;
}

/** Compare bounded file content from HEAD, the index or the worktree without Git filters. */
export async function gitFileVersions(cwd: string, path: string, scope: DiffScope = "workspace", previousPath?: string) {
  const file = diffPath(path);
  const originalFile = previousPath ? diffPath(previousPath) : file;
  const root = await realpath(cwd), target = resolve(root, file);
  let ancestor = target, workingStat;
  while (true) {
    try { const st = await lstat(ancestor); if (ancestor === target) workingStat = st; break; }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; ancestor = dirname(ancestor); }
  }
  const real = await realpath(ancestor);
  const rel = relative(root, real);
  if (rel === ".." || rel.startsWith("../") || isAbsolute(rel)) throw new Error("File is outside the workspace");
  await readGit(root, ["rev-parse", "--is-inside-work-tree"]);
  const head = (await readGit(root, ["rev-parse", "--verify", "HEAD"]).catch(() => ({ stdout: "" }))).stdout.trim();
  const treeOut = head && scope !== "unstaged" ? (await readGit(root, ["--literal-pathspecs", "ls-tree", "-z", head, "--", originalFile])).stdout : "";
  const indexOut = scope !== "workspace" ? (await readGit(root, ["--literal-pathspecs", "ls-files", "-s", "-z", "--", file])).stdout : "";
  const tree = /^(\d+) blob ([a-f0-9]+)\t/.exec(treeOut);
  const index = indexOut.split("\0").map(line => /^(\d+) ([a-f0-9]+) 0\t/.exec(line)).find(Boolean);
  const beforeEntry = scope === "unstaged" ? index : tree;
  const originalExists = Boolean(beforeEntry);
  const modifiedExists = scope === "staged" ? Boolean(index) : Boolean(workingStat);
  if (!originalExists && !modifiedExists) throw new Error("Unknown file");
  const [originalBytes, modifiedBytes] = await Promise.all([
    gitBlobSize(root, beforeEntry?.[2]), scope === "staged" ? gitBlobSize(root, index?.[2]) : workingStat?.size ?? 0,
  ]);
  const metadata = { path: file, baseRevision: head, originalExists, modifiedExists, originalBytes, modifiedBytes,
    change: !originalExists ? "added" : !modifiedExists ? "deleted" : "modified" };
  const unsupported = scope === "staged" ? index && !index[1].startsWith("100")
    : workingStat && !workingStat.isFile();
  if (beforeEntry && !beforeEntry[1].startsWith("100") || unsupported) return { ...metadata, kind: "unsupported" };
  if (originalBytes > MAX_DIFF_BYTES || modifiedBytes > MAX_DIFF_BYTES) return { ...metadata, kind: "large" };
  const before = await gitBlob(root, beforeEntry?.[2]);
  let after: Buffer = Buffer.alloc(0);
  if (scope === "staged") after = await gitBlob(root, index?.[2]);
  else if (workingStat) {
    const handle = await open(real, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const buffer = Buffer.alloc(MAX_DIFF_BYTES + 1); let length = 0;
      while (length < buffer.length) { const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length); if (!bytesRead) break; length += bytesRead; }
      if (length > MAX_DIFF_BYTES) return { ...metadata, kind: "large" };
      after = buffer.subarray(0, length);
    } finally { await handle.close(); }
  }
  return decodeFileVersions(metadata, before, after);
}

function decodeFileVersions<T extends { originalExists: boolean; modifiedExists: boolean; change: string }>(metadata: T, before: Buffer, after: Buffer) {
  let original, modified;
  try {
    if (before.includes(0) || after.includes(0)) throw new Error();
    const decoder = new TextDecoder("utf8", { fatal: true }); original = decoder.decode(before); modified = decoder.decode(after);
  } catch { return { ...metadata, kind: "binary" as const }; }
  return { ...metadata, kind: "text" as const, change: metadata.originalExists && metadata.modifiedExists && before.equals(after) ? "unchanged" : metadata.change, original, modified };
}

function commitId(id: string) {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(id)) throw new Error("Invalid commit ID");
  return id;
}

export async function gitLogPage(cwd: string, limit = 10, offset = 0, from?: string) {
  const fmt = ["%H", "%h", "%s", "%an", "%as"].join("%x00");
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error("Invalid log limit");
  if (!Number.isSafeInteger(offset) || offset < 0 || (offset > 0 && !from)) throw new Error("Invalid log offset");
  const anchor = from ? commitId(from) : (await readGit(cwd, ["rev-parse", "--verify", "-q", "HEAD^{commit}"]).then(result => result.stdout.trim(), () => ""));
  if (!anchor) return { log: [], nextOffset: null, anchor: null };
  const { stdout } = await readGit(cwd, ["log", "-z", `--max-count=${limit + 1}`, `--skip=${offset}`, `--format=tformat:${fmt}`, "--no-decorate", "--no-show-signature", `${anchor}^{commit}`, "--"]);
  const fields = stdout.split("\0");
  const log = [];
  for (let i = 0; fields[i] && i + 4 < fields.length; i += 5) {
    const [id, hash, subject, author, date] = fields.slice(i, i + 5);
    log.push({ id, hash, subject, author, date });
  }
  return { log: log.slice(0, limit), nextOffset: log.length > limit ? offset + limit : null, anchor };
}

/** The first parent is the checked-out side of a merge. Compare a root commit with an empty tree. */
async function commitChanges(cwd: string, revision: string) {
  const { stdout: header } = await readGit(cwd, ["show", "-s", "--no-show-signature", "--format=%H%x00%P", `${commitId(revision)}^{commit}`, "--"]);
  const [id, parentList] = header.trimEnd().split("\0");
  const parents = parentList ? parentList.split(" ") : [];
  if (!parents.length) {
    // Pretty format hides parent IDs at shallow boundaries, even though the commit itself has them.
    const { stdout: raw } = await readGit(cwd, ["cat-file", "commit", id]);
    for (const [, parent] of raw.split("\n\n", 1)[0].matchAll(/^parent ([a-f0-9]+)$/gm)) parents.push(parent);
  }
  const info = { id, parent: parents[0] ?? null, merge: parents.length > 1 };
  if (info.parent) {
    const haveParent = await readGit(cwd, ["cat-file", "-e", `${info.parent}^{tree}`]).then(() => true, () => false);
    if (!haveParent) return { ...info, parentUnavailable: true, changes: [] };
  }
  const { stdout } = await readGit(cwd, ["diff-tree", "--no-commit-id", "--no-ext-diff", "--no-textconv", "--raw", "--no-abbrev", "-r", "-z", "--find-renames",
    ...(parents.length ? [parents[0], id] : ["--root", id]), "--"]);
  const fields = stdout.split("\0");
  const changes = [];
  for (let i = 0; fields[i];) {
    const [beforeMode, afterMode, beforeId, afterId, status] = fields[i++].slice(1).split(" ");
    const originalPath = /^[RC]/.test(status) ? fields[i++] : undefined;
    changes.push({ path: fields[i++], originalPath, status: status[0], beforeMode, afterMode, beforeId, afterId });
  }
  return { ...info, parentUnavailable: false, changes };
}

export async function gitCommitFiles(cwd: string, revision: string) {
  const { changes, ...commit } = await commitChanges(cwd, revision);
  return { ...commit, files: changes.map(({ path, originalPath, status }) => ({ path, originalPath, status })) };
}

async function gitHasPromisor(cwd: string): Promise<boolean> {
  try {
    const { stdout } = await readGit(cwd, ["config", "--type=bool", "--get-regexp", "^remote\\..*\\.promisor$"]);
    return stdout.split("\n").some(line => line.endsWith(" true"));
  } catch { return false; }
}

async function fetchMissingGitBlob(cwd: string, oid: string) {
  // Let Git select the configured promisor and write to its object cache. Never prompt for credentials in the background service.
  await execFileAsync("git", ["-c", "core.fsmonitor=false", "--no-pager", "cat-file", "-s", oid], {
    cwd: resolve(cwd), timeout: 30_000, maxBuffer: 128 * 1024,
    env: { ...readEnv(), GIT_NO_LAZY_FETCH: "0", GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "echo", GCM_INTERACTIVE: "never" },
  });
}

export async function gitCommitFileDiff(cwd: string, revision: string, path: string, download = false) {
  const { id, parent, changes, parentUnavailable } = await commitChanges(cwd, revision);
  if (parentUnavailable) throw new Error("Parent commit is unavailable locally");
  const entry = changes.find(entry => entry.path === path);
  if (!entry) throw new Error("File is not changed in this commit");
  const originalExists = entry.beforeMode !== "000000", modifiedExists = entry.afterMode !== "000000";
  const metadata = { path, originalPath: entry.originalPath, id, parent, originalExists, modifiedExists,
    change: !originalExists ? "added" : !modifiedExists ? "deleted" : "modified" };
  if ((originalExists && !entry.beforeMode.startsWith("100")) || (modifiedExists && !entry.afterMode.startsWith("100"))) return { ...metadata, kind: "unsupported" };
  const beforeId = originalExists ? entry.beforeId : undefined, afterId = modifiedExists ? entry.afterId : undefined;
  const ids = [...new Set([beforeId, afterId].filter((oid): oid is string => Boolean(oid)))];
  const check = (oid: string) => gitBlobSize(cwd, oid).catch(() => null);
  let sizes = await Promise.all(ids.map(check));
  if (sizes.includes(null)) {
    const canDownload = await gitHasPromisor(cwd);
    let downloadFailed = false;
    if (download && canDownload && !sizes.some(size => size !== null && size > MAX_DIFF_BYTES)) {
      const requests = await Promise.allSettled(ids.filter((_, i) => sizes[i] === null).map(oid => fetchMissingGitBlob(cwd, oid)));
      downloadFailed = requests.some(request => request.status === "rejected");
      sizes = await Promise.all(ids.map(check));
    }
    if (sizes.some(size => size !== null && size > MAX_DIFF_BYTES)) return { ...metadata, kind: "large" };
    if (sizes.includes(null)) return { ...metadata, kind: "missing", canDownload, downloadFailed };
  }
  if (sizes.some(size => size !== null && size > MAX_DIFF_BYTES)) return { ...metadata, kind: "large" };
  const [before, after] = await Promise.all([gitBlob(cwd, beforeId), gitBlob(cwd, afterId)]);
  const decoded = decodeFileVersions(metadata, before, after);
  if (decoded.kind !== "text") return decoded;
  return { ...metadata, kind: "text", ...gitInlineDiff(path, decoded.original, decoded.modified) };
}

export async function gitBranches(cwd: string): Promise<{ name: string; current: boolean }[]> {
  const { stdout } = await readGit(cwd, ["branch", "--no-color"]);
  const branches: { name: string; current: boolean }[] = [];
  for (const line of stdout.split("\n").filter(Boolean)) {
    const current = line.startsWith("*");
    const name = line.slice(current ? 2 : 1).trim();
    if (name && name !== "(HEAD detached at" && !name.startsWith("(")) {
      branches.push({ name, current });
    }
  }
  return branches;
}

export async function gitCheckout(cwd: string, branch: string): Promise<void> {
  if (!branch || branch.startsWith("-")) throw new Error("Invalid branch");
  await execFileAsync("git", ["checkout", branch, "--"], { cwd: resolve(cwd), encoding: "utf-8" });
}

export async function gitCheckoutNew(cwd: string, branch: string): Promise<void> {
  if (!branch || branch.startsWith("-")) throw new Error("Invalid branch");
  await execFileAsync("git", ["checkout", "-b", branch], { cwd: resolve(cwd), encoding: "utf-8" });
}
