/**
 * Path utilities.
 */

import { resolve, isAbsolute, relative, sep } from "node:path";
import { homedir } from "node:os";

/**
 * Expand ~ to the home directory.
 */
export function expandPath(filePath: string): string {
  if (filePath.startsWith("~")) {
    return resolve(homedir(), filePath.slice(2));
  }
  return filePath;
}

/**
 * Resolve a path relative to cwd, expanding ~ if needed.
 */
export function resolvePath(filePath: string, cwd: string): string {
  const expanded = expandPath(filePath);
  return isAbsolute(expanded) ? resolve(expanded) : resolve(cwd, expanded);
}

/**
 * Get a display-friendly relative path (with ~ for home dir).
 */
export function displayPath(absPath: string, cwd: string): string {
  const rel = relative(cwd, absPath);
  if (!rel.startsWith("..")) {
    return rel || ".";
  }
  const home = homedir();
  if (absPath.startsWith(home)) {
    return "~" + absPath.slice(home.length);
  }
  return absPath;
}

/**
 * Normalize path separators to forward slashes (for display).
 */
export function normalizeSep(path: string): string {
  if (sep === "/") return path;
  return path.split(sep).join("/");
}
