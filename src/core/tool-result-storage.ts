/**
 * Tool result persistence for large outputs.
 *
 * When tool results exceed a threshold, they are persisted to disk
 * and replaced with a reference in the conversation.
 */

import { writeFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const PERSISTENCE_THRESHOLD = 20_000; // chars
const MAX_PREVIEW_LENGTH = 2000; // chars

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface PersistedResult {
  type: "persisted";
  id: string;
  preview: string;
  fullPath: string;
}

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------

/**
 * Get the tool results directory for a session.
 */
export function getToolResultsDir(sessionId: string): string {
  return join(process.cwd(), ".burt", "sessions", sessionId, "tool-results");
}

/**
 * Check if a result should be persisted.
 */
export function shouldPersist(content: string): boolean {
  return content.length > PERSISTENCE_THRESHOLD;
}

/**
 * Persist a large tool result to disk.
 */
export async function persistResult(
  sessionId: string,
  content: string,
): Promise<PersistedResult> {
  const id = randomUUID();
  const dir = getToolResultsDir(sessionId);
  const filePath = join(dir, `${id}.txt`);

  await mkdir(dir, { recursive: true });
  await writeFile(filePath, content, "utf-8");

  const preview = content.slice(0, MAX_PREVIEW_LENGTH);
  const truncated = content.length > MAX_PREVIEW_LENGTH;

  return {
    type: "persisted",
    id,
    preview: truncated ? preview + "\n\n[...truncated...]" : preview,
    fullPath: filePath,
  };
}

/**
 * Read a persisted result from disk.
 */
export async function readPersistedResult(
  sessionId: string,
  resultId: string,
): Promise<string> {
  const filePath = join(getToolResultsDir(sessionId), `${resultId}.txt`);
  return await readFile(filePath, "utf-8");
}

/**
 * Format a persisted result for display in the conversation.
 */
export function formatPersistedResult(persisted: PersistedResult): string {
  return `[Large output persisted to: ${persisted.fullPath}]\n\nPreview:\n${persisted.preview}`;
}

/**
 * Wrap content in a persistence tag if needed.
 * Returns either the original content or a persisted reference.
 */
export async function maybePersistContent(
  sessionId: string,
  content: string,
): Promise<{ content: string; persisted?: PersistedResult }> {
  if (!shouldPersist(content)) {
    return { content };
  }

  const persisted = await persistResult(sessionId, content);
  return {
    content: formatPersistedResult(persisted),
    persisted,
  };
}
