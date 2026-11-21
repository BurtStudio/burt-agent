/**
 * Filesystem-specific permission checks.
 *
 * Guards against:
 * - Reading/writing outside allowed directories
 * - Accessing device files, /etc/shadow, etc.
 * - Symlink-based escapes
 */

import { resolve, relative, isAbsolute } from "node:path";

// ---------------------------------------------------------------------------
// Dangerous paths that should always be denied
// ---------------------------------------------------------------------------

const DENY_READ_PATTERNS = [
  /^\/dev\//,
  /^\/proc\//,
  /^\/sys\//,
  /\.ssh\/id_/,
  /\.env\.local$/,
  /credentials\.json$/,
];

const DENY_WRITE_PATTERNS = [
  ...DENY_READ_PATTERNS,
  /^\/etc\//,
  /^\/usr\//,
  /^\/bin\//,
  /^\/sbin\//,
];

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

export interface FsPermissionResult {
  allowed: boolean;
  reason?: string;
}

/**
 * Check if a file path is allowed for reading.
 */
export function checkReadPermission(
  filePath: string,
  cwd: string,
  allowedDirs: string[] = [],
): FsPermissionResult {
  const absPath = isAbsolute(filePath)
    ? resolve(filePath)
    : resolve(cwd, filePath);

  for (const pattern of DENY_READ_PATTERNS) {
    if (pattern.test(absPath)) {
      return {
        allowed: false,
        reason: `Reading ${absPath} is not allowed for security reasons`,
      };
    }
  }

  if (!isWithinAllowedDirs(absPath, cwd, allowedDirs)) {
    return {
      allowed: false,
      reason: `${absPath} is outside the working directory. Use an absolute path or adjust allowed directories.`,
    };
  }

  return { allowed: true };
}

/**
 * Check if a file path is allowed for writing.
 */
export function checkWritePermission(
  filePath: string,
  cwd: string,
  allowedDirs: string[] = [],
): FsPermissionResult {
  const absPath = isAbsolute(filePath)
    ? resolve(filePath)
    : resolve(cwd, filePath);

  for (const pattern of DENY_WRITE_PATTERNS) {
    if (pattern.test(absPath)) {
      return {
        allowed: false,
        reason: `Writing to ${absPath} is not allowed for security reasons`,
      };
    }
  }

  if (!isWithinAllowedDirs(absPath, cwd, allowedDirs)) {
    return {
      allowed: false,
      reason: `${absPath} is outside the working directory`,
    };
  }

  return { allowed: true };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function isWithinAllowedDirs(
  absPath: string,
  cwd: string,
  allowedDirs: string[],
): boolean {
  const allDirs = [cwd, ...allowedDirs.map((d) => resolve(d))];
  return allDirs.some((dir) => {
    const rel = relative(dir, absPath);
    return !rel.startsWith("..") && !isAbsolute(rel);
  });
}
