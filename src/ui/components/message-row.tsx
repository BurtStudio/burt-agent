/**
 * Message row — routes rendering based on message type.
 */

import React from "react";
import { Text, Box } from "ink";
import type { Message, ContentBlock, TextBlock, ToolUseBlock, ToolResultBlock } from "../../core/types.js";
import { Markdown } from "./markdown.js";
import { ToolUseHeader, ToolResult as ToolResultView } from "./tool-result.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface MessageRowProps {
  message: Message;
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function MessageRow({ message }: MessageRowProps) {
  if (message.role === "user") {
    return <UserMessage message={message} />;
  }
  if (message.role === "assistant") {
    return <AssistantMessage message={message} />;
  }
  return null;
}

// ---------------------------------------------------------------------------
// User message
// ---------------------------------------------------------------------------

function UserMessage({ message }: { message: Message }) {
  // User messages with tool results
  if (typeof message.content !== "string") {
    const blocks = message.content as ContentBlock[];
    const toolResults = blocks.filter(
      (b): b is ToolResultBlock => b.type === "tool_result",
    );
    if (toolResults.length > 0) {
      return (
        <Box flexDirection="column">
          {toolResults.map((tr) => (
            <ToolResultView
              key={tr.tool_use_id}
              toolName={tr.tool_use_id}
              content={
                typeof tr.content === "string"
                  ? tr.content
                  : JSON.stringify(tr.content)
              }
              isError={tr.is_error ?? false}
            />
          ))}
        </Box>
      );
    }
  }

  const text =
    typeof message.content === "string"
      ? message.content
      : (message.content as ContentBlock[])
          .filter((b): b is TextBlock => b.type === "text")
          .map((b) => b.text)
          .join("");

  return (
    <Box marginBottom={1}>
      <Text color="#6C63FF" bold>
        {"❯ "}
      </Text>
      <Text>{text}</Text>
    </Box>
  );
}

// ---------------------------------------------------------------------------
// Assistant message
// ---------------------------------------------------------------------------

function AssistantMessage({ message }: { message: Message }) {
  if (typeof message.content === "string") {
    return (
      <Box marginBottom={1} marginLeft={0}>
        <Markdown content={message.content} />
      </Box>
    );
  }

  const blocks = message.content as ContentBlock[];

  return (
    <Box flexDirection="column" marginBottom={1}>
      {blocks.map((block, i) => (
        <BlockView key={i} block={block} />
      ))}
    </Box>
  );
}

function BlockView({ block }: { block: ContentBlock }) {
  switch (block.type) {
    case "text":
      return <Markdown content={(block as TextBlock).text} />;
    case "tool_use": {
      const tu = block as ToolUseBlock;
      return <ToolUseHeader toolName={tu.name} />;
    }
    case "thinking":
      return (
        <Box marginLeft={2}>
          <Text color="gray" italic>
            {block.thinking}
          </Text>
        </Box>
      );
    default:
      return null;
  }
}
