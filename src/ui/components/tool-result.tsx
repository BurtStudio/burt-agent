/**
 * Tool result display components.
 */

import React from "react";
import { Text, Box } from "ink";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface ToolResultProps {
  toolName: string;
  content: string;
  isError: boolean;
}

interface ToolUseHeaderProps {
  toolName: string;
  activityDescription?: string;
}

// ---------------------------------------------------------------------------
// Components
// ---------------------------------------------------------------------------

export function ToolUseHeader({ toolName, activityDescription }: ToolUseHeaderProps) {
  return (
    <Box>
      <Text color="cyan" bold>
        {"⚡ "}
      </Text>
      <Text color="cyan" bold>
        {toolName}
      </Text>
      {activityDescription && (
        <Text color="gray"> — {activityDescription}</Text>
      )}
    </Box>
  );
}

export function ToolResult({ toolName, content, isError }: ToolResultProps) {
  const maxPreviewLines = 20;
  const lines = content.split("\n");
  const truncated = lines.length > maxPreviewLines;
  const displayContent = truncated
    ? lines.slice(0, maxPreviewLines).join("\n") +
      `\n... (${lines.length - maxPreviewLines} more lines)`
    : content;

  return (
    <Box flexDirection="column" marginLeft={2}>
      {isError ? (
        <Text color="red">{"✗ "}{toolName} error:</Text>
      ) : (
        <Text color="green" dimColor>
          {"✓ "}{toolName}
        </Text>
      )}
      <Box marginLeft={2}>
        <Text color={isError ? "red" : "gray"} wrap="wrap">
          {displayContent}
        </Text>
      </Box>
    </Box>
  );
}
