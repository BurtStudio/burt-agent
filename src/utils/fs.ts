/**
 * File system helpers.
 */

import {
  access,
  readFile,
  writeFile,
  stat,
  mkdir,
  readdir,
} from "node:fs/promises";
import { constants } from "node:fs";
import { dirname } from "node:path";

/**
 * Check if a file exists and is readable.
 */
export async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Check if a path is a directory.
 */
export async function isDirectory(path: string): Promise<boolean> {
  try {
    const s = await stat(path);
    return s.isDirectory();
  } catch {
    return false;
  }
}

/**
 * Ensure a directory exists, creating it recursively if needed.
 */
export async function ensureDir(path: string): Promise<void> {
  await mkdir(path, { recursive: true });
}

/**
 * Read a file as UTF-8, returning null if it doesn't exist.
 */
export async function readFileOrNull(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf-8");
  } catch {
    return null;
  }
}

/**
 * Write a file, creating parent directories as needed.
 */
export async function writeFileSafe(
  path: string,
  content: string,
): Promise<void> {
  await ensureDir(dirname(path));
  await writeFile(path, content, "utf-8");
}

/**
 * Get file size in bytes, or 0 if not found.
 */
export async function getFileSize(path: string): Promise<number> {
  try {
    const s = await stat(path);
    return s.size;
  } catch {
    return 0;
  }
}
