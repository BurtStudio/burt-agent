/**
 * Workspace text search (ripgrep or fallback).
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolve } from "node:path";
import { safeWorkspacePath } from "./workspace.js";

const execFileAsync = promisify(execFile);

export interface SearchResult {
  file: string;
  line: number;
  column: number;
  text: string;
  match: string;
}

export async function workspaceSearch(
  cwd: string,
  query: string,
): Promise<SearchResult[]> {
  const cwdResolved = resolve(cwd);
  const abs = safeWorkspacePath(cwd, ".");
  if (!abs) throw new Error("Invalid workspace path");

  const opts = {
    cwd: cwdResolved,
    encoding: "utf-8" as const,
    maxBuffer: 8 * 1024 * 1024,
  };

  try {
    const { stdout } = await execFileAsync("rg", ["--json", "--line-number", "--column", "--color", "never", "--max-count", "100", "--", query, "."], opts);
    const results: SearchResult[] = [];
    for (const line of stdout.split("\n").filter(Boolean)) {
      try {
        const obj = JSON.parse(line);
        if (obj.type === "match") {
          results.push({
            file: obj.data.path.text,
            line: obj.data.line_number,
            column: obj.data.submatches[0]?.start ?? 0,
            text: obj.data.lines.text?.trimEnd() ?? "",
            match: obj.data.submatches[0]?.match ?? "",
          });
        }
      } catch {
        /* ignore parse errors */
      }
    }
    return results;
  } catch (error) {
    if ((error as { code?: number | string }).code === 1) return [];
    // Fallback: simple grep (no column, less accurate)
    const { stdout } = await execFileAsync("grep", ["-rn", "--include=*", "--max-count", "100", "--", query, "."], opts).catch(error => {
      if (error.code === 1) return { stdout: "" };
      throw error;
    });
    const results: SearchResult[] = [];
    for (const line of stdout.split("\n").filter(Boolean)) {
      const m = line.match(/^([^:]+):(\d+):(.*)$/);
      if (m) {
        results.push({
          file: m[1],
          line: parseInt(m[2], 10),
          column: 0,
          text: m[3],
          match: query,
        });
      }
    }
    return results;
  }
}
