import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath, stat } from "node:fs/promises";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";
import type { ToolUseContext } from "../../core/tool.js";
import type { CompletionDecision, CompletionState } from "../../core/query.js";
import { DEFAULT_PREVIEW_SIZES, type PreviewCheckSummary } from "./preview-check-types.js";

const execute = promisify(execFile);
const MAX_FILES = 5000, MAX_FILE_BYTES = 8 * 1024 * 1024, MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const SKIP = new Set(["node_modules", ".git", ".tools", "dist", "build", "coverage", "vendor", ".next", ".turbo", "target", "test", "tests", "__tests__"]);
const WEB_SOURCE = /\.(?:html?|css|scss|sass|less|js|mjs|cjs|jsx|ts|tsx|vue|svelte|svg|png|jpe?g|webp|gif|avif|ico|woff2?|ttf|otf)$/i;
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return !!rel && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
}
function potentialWebSource(path: string): boolean {
  return WEB_SOURCE.test(path) && !/\.(?:d\.ts|test\.[^.]+|spec\.[^.]+)$/i.test(path)
    && !path.split("/").some(part => SKIP.has(part) || part.startsWith("."));
}

/**
 * Content signature of potential web sources (conservative for mixed JS/TS repos).
 * Includes tracked and untracked source contents, so committing checkpoints does
 * not make a changed tree look clean. Exceeding any bound is an explicit failure.
 */
export async function webFingerprint(workspace: string): Promise<string> {
  const root = await realpath(workspace);
  let stdout: string;
  try {
    ({ stdout } = await execute("git", ["-c", "core.fsmonitor=false", "-C", root, "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
      { encoding: "utf8", timeout: 5000, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } }));
  } catch { throw new Error("Cannot fingerprint web sources: Git file enumeration failed or exceeded its limit"); }
  const files = [...new Set(stdout.split("\0").filter(potentialWebSource))].sort();
  if (files.length > MAX_FILES) throw new Error(`Cannot fingerprint web sources: more than ${MAX_FILES} source files`);
  const hash = createHash("sha256"); let bytes = 0;
  for (const file of files) {
    if (isAbsolute(file) || file.split("/").some(part => part === ".." || !part)) throw new Error("Cannot fingerprint an invalid web source path");
    const full = resolve(root, file);
    hash.update(file).update("\0");
    let info;
    try { info = await lstat(full); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") { hash.update("missing\0"); continue; } throw error; }
    const real = await realpath(full);
    if (!inside(root, real)) throw new Error("Cannot fingerprint a web source outside the task workspace");
    if (info.isSymbolicLink()) info = await lstat(real);
    if (!info.isFile()) throw new Error("Cannot fingerprint a non-regular web source");
    // Do not follow a leaf replaced with a symlink, or block opening a FIFO.
    // The inode and canonical path are checked again before reading any bytes,
    // covering a directory component exchanged between realpath and open too.
    const handle = await open(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = await handle.stat();
      const canonical = await realpath(full);
      const linked = await lstat(real);
      if (!inside(root, canonical) || canonical !== real || !opened.isFile() || !linked.isFile()
        || opened.dev !== info.dev || opened.ino !== info.ino || opened.dev !== linked.dev || opened.ino !== linked.ino) {
        throw new Error("Web source identity changed while its fingerprint was being read");
      }
      if (opened.size > MAX_FILE_BYTES || bytes + opened.size > MAX_TOTAL_BYTES) throw new Error("Cannot fingerprint web sources: source byte limit exceeded");
      // One extra byte detects growth, without ever allocating or reading an
      // unbounded replacement file. A shrinking/concurrently written file fails.
      const data = Buffer.alloc(opened.size + 1);
      let offset = 0;
      while (offset < data.length) {
        const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      const after = await handle.stat();
      if (offset !== opened.size || after.size !== opened.size || after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs) {
        throw new Error("Web sources changed while their fingerprint was being read");
      }
      bytes += offset; hash.update(data.subarray(0, offset)).update("\0");
    } finally { await handle.close(); }
  }
  return hash.digest("hex");
}

export async function resolvePreviewEntry(workspace: string, explicit?: string): Promise<string | null> {
  const root = await realpath(workspace);
  const candidates = explicit ? [explicit] : ["index.html", "public/index.html", "web/public/index.html"];
  for (const candidate of candidates) {
    if (!candidate || isAbsolute(candidate) || candidate.includes("\\") || candidate.includes("\0") || candidate.split("/").some(part => !part || part.startsWith(".")) || ![".html", ".htm"].includes(extname(candidate).toLowerCase())) {
      if (explicit) throw new Error("Automatic preview entry must be a workspace-relative HTML file");
      continue;
    }
    try {
      const path = await realpath(resolve(root, candidate));
      if (!inside(root, path)) throw new Error("Automatic preview entry is outside the task workspace");
      const info = await stat(path);
      if (!info.isFile() || info.size > 20 * 1024 * 1024) throw new Error("Automatic preview entry must be a regular HTML file no larger than 20 MB");
      return candidate;
    } catch (error) {
      if (!explicit && (error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
  }
  return null;
}

export interface AutoPreviewOptions {
  workspace: string;
  maxFixRounds?: number;
  entry?: string;
  design?: string;
  check: (context: ToolUseContext, input: { path: string; design?: string }) => Promise<PreviewCheckSummary | null>;
  onBlocked?: (reason: string, path?: string) => void;
  /** Stops explicit model-driven repair loops at the same global repair cap. */
  onFailure?: (reason: string) => void;
  /** Injection seams for focused tests, not alternate production state sources. */
  fingerprint?: () => Promise<string>;
  findEntry?: () => Promise<string | null>;
}
export interface AutoPreviewController {
  onResult(summary: PreviewCheckSummary): Promise<void>;
  beforeComplete(context: ToolUseContext, state: CompletionState): Promise<CompletionDecision | void>;
}
const requiredSizes = (summary: PreviewCheckSummary): boolean => Array.isArray(summary.sizes) && DEFAULT_PREVIEW_SIZES.every(size => summary.sizes.some(item => item.width === size.width && item.height === size.height));
function validFingerprint(value: unknown): value is string { return typeof value === "string" && /^[a-f0-9]{64}$/.test(value); }

/** One controller spans the original run and all bounded repair continuations. */
export async function createAutoPreviewController(options: AutoPreviewOptions): Promise<AutoPreviewController> {
  const fingerprint = options.fingerprint ?? (() => webFingerprint(options.workspace));
  const findEntry = options.findEntry ?? (() => resolvePreviewEntry(options.workspace, options.entry));
  const maxFixRounds = Number.isInteger(options.maxFixRounds) ? Math.max(0, Math.min(5, options.maxFixRounds!)) : 2;
  let baseline: string | null = null, initialError = "", last: PreviewCheckSummary | null = null, observedDirty = false, fixes = 0;
  let seriousFingerprint: string | null = null, reservedRepair = false, failure = "";
  const seen = new Set<string>();
  const matchesSettings = (summary: PreviewCheckSummary): boolean => summary.source === "path"
    && !!summary.path && (options.entry ? summary.path === options.entry : ["index.html", "public/index.html", "web/public/index.html"].includes(summary.path))
    && (summary.design || "") === (options.design || "") && requiredSizes(summary) && validFingerprint(summary.fingerprint);
  const fail = (reason: string) => { if (!failure) { failure = reason; options.onFailure?.(reason); } };
  try { baseline = await fingerprint(); if (!validFingerprint(baseline)) throw new Error("Invalid web source fingerprint"); }
  catch (error) { initialError = errorText(error); }
  const blocked = (reason: string, path?: string): CompletionDecision => {
    options.onBlocked?.(reason, path);
    return { error: `Automatic preview check is blocked: ${reason}` };
  };
  const onResult = async (summary: PreviewCheckSummary): Promise<void> => {
    if (!matchesSettings(summary) || seen.has(summary.id)) return;
    // Default entry precedence can change when the model creates/deletes HTML.
    // Only the current resolved entry and current source state consume rounds.
    try {
      if (summary.path !== await findEntry() || summary.fingerprint !== await fingerprint()) return;
    } catch { return; } // Completion independently turns these failures into blocked results.
    if (summary.fingerprint !== baseline) observedDirty = true;
    last = summary;
    seen.add(summary.id);
    if (!observedDirty || summary.blocked) return;
    // Count a model-initiated repair only when sources changed after an issue.
    // A continuation requested below has already reserved that same round.
    if (seriousFingerprint && summary.fingerprint !== seriousFingerprint) {
      if (reservedRepair) reservedRepair = false;
      else fixes++;
    }
    if (fixes > maxFixRounds) fail(`Automatic preview exceeded ${maxFixRounds} repair round(s)`);
    if (summary.serious) {
      seriousFingerprint = summary.fingerprint!;
      if (fixes >= maxFixRounds) fail(`Automatic preview check still has serious issues after ${fixes} repair round(s): ${summary.summary}`);
    } else { seriousFingerprint = null; reservedRepair = false; }
  };
  return {
    onResult,
    async beforeComplete(context, state) {
      if (context.abortSignal.aborted) return;
      if (failure) return { error: failure };
      if (initialError) return blocked(initialError);
      let current: string, entry: string | null;
      try { current = await fingerprint(); if (!validFingerprint(current)) throw new Error("Invalid web source fingerprint"); }
      catch (error) { return blocked(errorText(error)); }
      if (current !== baseline) observedDirty = true;
      if (!observedDirty) return;
      try { entry = await findEntry(); } catch (error) { return blocked(errorText(error)); }
      if (!entry) return blocked("No HTML entry is available in this task worktree; configure an explicit preview entry");
      const qualifies = (value: PreviewCheckSummary | null): value is PreviewCheckSummary => !!value && value.source === "path" && value.path === entry && (value.design || "") === (options.design || "") && requiredSizes(value) && value.fingerprint === current;
      if (!qualifies(last)) {
        try {
          last = await options.check(context, { path: entry, ...(options.design ? { design: options.design } : {}) });
          if (last) await onResult(last);
          if (context.abortSignal.aborted) return;
          // A post-tool hook can change files after the tool recorded its result.
          const after = await fingerprint();
          if (!validFingerprint(after) || after !== current) return blocked("Web sources changed during the automatic check", entry);
        } catch (error) { if (context.abortSignal.aborted) return; return blocked(errorText(error), entry); }
        if (!last) return blocked("preview_check did not produce a structured result", entry);
        if (last.blocked) return { error: `Automatic preview check is blocked: ${last.summary}` };
        if (!qualifies(last)) return blocked("preview_check did not verify this worktree entry at all three required sizes and the current source fingerprint", entry);
      }
      if (failure) return { error: failure };
      if (last.blocked) return { error: `Automatic preview check is blocked: ${last.summary}` };
      if (!last.serious) return;
      if (state.exhausted) return { error: `Automatic preview check found unresolved issues at the model turn limit: ${last.summary}` };
      if (fixes >= maxFixRounds) return { error: `Automatic preview check still has serious issues after ${fixes} repair round(s): ${last.summary}` };
      fixes++; reservedRepair = true; seriousFingerprint = last.fingerprint!;
      return { continueWith: `Automatic preview_check found serious issues in the current task worktree (repair ${fixes}/${maxFixRounds}). Fix the relevant frontend files, then verify them again before finishing. Keep all existing permission and budget constraints.\n\n${last.summary}` };
    },
  };
}
