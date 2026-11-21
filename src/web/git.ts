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
import { safeWorkspacePath } from "./workspace.js";

const execFileAsync = promisify(execFile);

function readGit(cwd: string, args: string[], maxBuffer = 4 * 1024 * 1024) {
  return execFileAsync("git", ["-c", "core.fsmonitor=false", "--no-pager", ...args], {
    cwd: resolve(cwd), encoding: "utf-8", maxBuffer,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
  });
}

export interface GitStatusEntry {
  path: string;
  status: string;
  staged?: boolean;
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
  try {
    const { stdout: branchOut } = await readGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
    const branch = branchOut.trim();

    const { stdout: remoteOut } = await readGit(cwd, ["rev-list", "--count", "--left-right", "HEAD...@{u}"]).catch(() => ({ stdout: "" }));
    let ahead = 0;
    let behind = 0;
    const lines = remoteOut.trim().split("\n").filter(Boolean);
    for (const line of lines) {
      if (line.startsWith("<")) ahead++;
      else if (line.startsWith(">")) behind++;
    }

    const { stdout: statusOut } = await readGit(cwd, ["status", "--porcelain", "-uall", "--renames"]);

    const entries: GitStatusEntry[] = [];
    for (const line of statusOut.split("\n")) {
      if (!line.trim()) continue;
      const xy = line.slice(0, 2);
      const path = line.slice(3).trim();
      if (!path) continue;

      const staged = xy[0] !== " " && xy[0] !== "?";
      const status = xy.replace(/\s+$/, "");

      entries.push({ path, status, staged });
    }

    return { entries, branch, ahead, behind };
  } catch {
    return { entries: [], branch: undefined, ahead: 0, behind: 0 };
  }
}

export async function gitAdd(cwd: string, paths: string[]): Promise<void> {
  await execFileAsync("git", ["add", "--", ...paths], { cwd: resolve(cwd), encoding: "utf-8" });
}

export async function gitReset(cwd: string, paths: string[]): Promise<void> {
  await execFileAsync("git", ["reset", "HEAD", "--", ...paths], { cwd: resolve(cwd), encoding: "utf-8" });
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
  const { stdout } = await readGit(cwd, ["diff", "--no-ext-diff", "--no-textconv", "HEAD", "--", ...(path ? [path] : [])]);
  return stdout;
}

const MAX_DIFF_BYTES = 2 * 1024 * 1024;
/** Read immutable HEAD blobs and bounded workspace bytes, never diff/textconv filters. */
export async function gitFileVersions(cwd: string, path: string) {
  if (!path || path.includes("\0") || path.includes("\\") || isAbsolute(path) || path.split("/").some(p => p === ".." || p.toLowerCase() === ".git")) throw new Error("Invalid workspace path");
  const file = path.split("/").filter(p => p && p !== ".").join("/");
  if (!file) throw new Error("Missing file path");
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
  const tree = head ? (await readGit(root, ["--literal-pathspecs", "ls-tree", "-z", head, "--", file])).stdout : "";
  const entry = /^(\d+) blob ([a-f0-9]+)\t/.exec(tree);
  const originalExists = !!entry, modifiedExists = !!workingStat;
  if (!originalExists && !modifiedExists) throw new Error("Unknown file");
  const originalBytes = entry ? Number((await readGit(root, ["cat-file", "-s", entry[2]])).stdout.trim()) : 0;
  const modifiedBytes = workingStat?.size ?? 0;
  const metadata = { path: file, baseRevision: head, originalExists, modifiedExists, originalBytes, modifiedBytes,
    change: !originalExists ? "added" : !modifiedExists ? "deleted" : "modified" };
  if (entry?.[1] === "120000" || workingStat?.isSymbolicLink() || (workingStat && !workingStat.isFile())) return { ...metadata, kind: "unsupported" };
  if (originalBytes > MAX_DIFF_BYTES || modifiedBytes > MAX_DIFF_BYTES) return { ...metadata, kind: "large" };
  const before = entry ? (await execFileAsync("git", ["-c", "core.fsmonitor=false", "cat-file", "blob", entry[2]], { cwd: root, encoding: "buffer", maxBuffer: MAX_DIFF_BYTES + 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } })).stdout : Buffer.alloc(0);
  let after = Buffer.alloc(0);
  if (workingStat) {
    const handle = await open(real, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const buffer = Buffer.alloc(MAX_DIFF_BYTES + 1); let length = 0;
      while (length < buffer.length) { const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length); if (!bytesRead) break; length += bytesRead; }
      if (length > MAX_DIFF_BYTES) return { ...metadata, kind: "large" };
      after = buffer.subarray(0, length);
    } finally { await handle.close(); }
  }
  let original, modified;
  try {
    if (before.includes(0) || after.includes(0)) throw new Error();
    const decoder = new TextDecoder("utf8", { fatal: true }); original = decoder.decode(before); modified = decoder.decode(after);
  } catch { return { ...metadata, kind: "binary" }; }
  return { ...metadata, kind: "text", change: originalExists && modifiedExists && before.equals(after) ? "unchanged" : metadata.change, original, modified };
}

export async function gitLog(cwd: string, limit = 10): Promise<Array<{ hash: string; subject: string; author: string; date: string }>> {
  const fmt = ["%h", "%s", "%an", "%ai"].join("%x1f");
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error("Invalid log limit");
  const { stdout } = await readGit(cwd, ["log", "-n", String(limit), `--pretty=format:${fmt}`, "--no-decorate"]);
  const lines = stdout.split("\n").filter(Boolean);
  return lines.map((line) => {
    const [hash, subject, author, date] = line.split("\x1f");
    return { hash, subject, author, date: date.split(" ")[0] };
  });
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
