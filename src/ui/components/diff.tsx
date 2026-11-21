/**
 * Structured diff display for file edits.
 *
 * Uses the `diff` package for proper line-level diffing.
 */

import React from "react";
import { Text, Box } from "ink";
import chalk from "chalk";
import { createTwoFilesPatch, diffLines } from "diff";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface DiffHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: DiffLine[];
}

export interface DiffLine {
  type: "add" | "remove" | "context";
  content: string;
  oldLineNumber?: number;
  newLineNumber?: number;
}

interface DiffProps {
  filePath: string;
  oldContent: string;
  newContent: string;
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function Diff({ filePath, oldContent, newContent }: DiffProps) {
  const hunks = createDiff(oldContent, newContent);

  return (
    <Box flexDirection="column">
      <Text bold color="white">
        {filePath}
      </Text>
      {hunks.length === 0 ? (
        <Text color="gray" dimColor>
          (no changes)
        </Text>
      ) : (
        hunks.map((hunk, i) => (
          <HunkView key={i} hunk={hunk} />
        ))
      )}
    </Box>
  );
}

function HunkView({ hunk }: { hunk: DiffHunk }) {
  const header = `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`;

  return (
    <Box flexDirection="column" marginTop={1}>
      <Text color="cyan">{header}</Text>
      {hunk.lines.map((line, i) => (
        <DiffLineView key={i} line={line} />
      ))}
    </Box>
  );
}

function DiffLineView({ line }: { line: DiffLine }) {
  switch (line.type) {
    case "add":
      return (
        <Text backgroundColor="green" color="black">
          {"+ "}
          {line.content || " "}
        </Text>
      );
    case "remove":
      return (
        <Text backgroundColor="red" color="white">
          {"- "}
          {line.content || " "}
        </Text>
      );
    case "context":
      return (
        <Text color="gray">
          {"  "}
          {line.content}
        </Text>
      );
  }
}

// ---------------------------------------------------------------------------
// Diff creation
// ---------------------------------------------------------------------------

/**
 * Create a line-level diff using the `diff` package.
 */
export function createDiff(
  oldContent: string,
  newContent: string,
): DiffHunk[] {
  const changes = diffLines(oldContent, newContent);

  const hunks: DiffHunk[] = [];
  let currentHunk: DiffHunk | null = null;
  let oldLineNum = 1;
  let newLineNum = 1;

  for (const change of changes) {
    const lines = change.value.split("\n");
    // Remove last empty element if content ends with newline
    if (lines[lines.length - 1] === "") {
      lines.pop();
    }

    for (const line of lines) {
      if (change.added) {
        if (!currentHunk) {
          currentHunk = createHunk(oldLineNum - 1, newLineNum);
        }
        currentHunk.lines.push({
          type: "add",
          content: line,
          newLineNumber: newLineNum,
        });
        currentHunk.newLines++;
        newLineNum++;
      } else if (change.removed) {
        if (!currentHunk) {
          currentHunk = createHunk(oldLineNum, newLineNum - 1);
        }
        currentHunk.lines.push({
          type: "remove",
          content: line,
          oldLineNumber: oldLineNum,
        });
        currentHunk.oldLines++;
        oldLineNum++;
      } else {
        // Context line
        if (currentHunk) {
          // Close current hunk if we have changes
          if (currentHunk.lines.some((l) => l.type !== "context")) {
            hunks.push(currentHunk);
            currentHunk = null;
          }
        }
        oldLineNum++;
        newLineNum++;
      }
    }
  }

  // Close final hunk
  if (currentHunk && currentHunk.lines.some((l) => l.type !== "context")) {
    hunks.push(currentHunk);
  }

  // Merge adjacent hunks if needed
  return mergeAdjacentHunks(hunks);
}

function createHunk(oldStart: number, newStart: number): DiffHunk {
  return {
    oldStart,
    oldLines: 0,
    newStart,
    newLines: 0,
    lines: [],
  };
}

function mergeAdjacentHunks(hunks: DiffHunk[]): DiffHunk[] {
  if (hunks.length <= 1) return hunks;

  const merged: DiffHunk[] = [];
  let current = { ...hunks[0] };

  for (let i = 1; i < hunks.length; i++) {
    const next = hunks[i];
    const gap = next.oldStart - (current.oldStart + current.oldLines);

    if (gap <= 1) {
      // Merge
      current.oldLines += next.oldLines;
      current.newLines += next.newLines;
      current.lines.push(...next.lines);
    } else {
      // Push current and start new
      merged.push(current);
      current = { ...next };
    }
  }

  merged.push(current);
  return merged;
}
