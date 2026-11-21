/**
 * Messages list — renders the conversation history.
 */

import React from "react";
import { Box, Text } from "ink";
import type { Message, ThinkingBlock } from "../../core/types.js";
import { MessageRow } from "./message-row.js";
import { StreamingMarkdown } from "./markdown.js";
import { Spinner } from "./spinner.js";
import type { SpinnerMode } from "./spinner.js";
import { VirtualMessageList } from "./virtual-message-list.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface MessagesProps {
  messages: Message[];
  streamingText: string | null;
  isLoading: boolean;
  spinnerMode: SpinnerMode;
  activeToolName?: string;
  showThinking?: boolean;
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function Messages({
  messages,
  streamingText,
  isLoading,
  spinnerMode,
  activeToolName,
  showThinking = false,
}: MessagesProps) {
  // Filter out system messages for display
  const displayMessages = messages.filter((m) => m.role !== "system");

  // Extract thinking blocks if enabled
  const thinkingBlocks: ThinkingBlock[] = [];
  if (showThinking) {
    for (const msg of messages) {
      if (typeof msg.content !== "string") {
        const blocks = msg.content as any[];
        for (const block of blocks) {
          if (block?.type === "thinking") {
            thinkingBlocks.push(block);
          }
        }
      }
    }
  }

  return (
    <Box flexDirection="column">
      {/* Thinking blocks (if enabled) */}
      {showThinking && thinkingBlocks.length > 0 && (
        <Box
          flexDirection="column"
          marginBottom={1}
          paddingX={1}
          borderStyle="round"
          borderColor="gray"
        >
          <Text color="gray" bold>
            💭 Thinking Process
          </Text>
          {thinkingBlocks.map((block, i) => (
            <Box key={i} marginTop={1}>
              <Text color="gray" italic wrap="wrap">
                {block.thinking}
              </Text>
            </Box>
          ))}
        </Box>
      )}

      {/* Messages with virtual scrolling */}
      <VirtualMessageList messages={displayMessages} maxHeight={15} />

      {/* Streaming assistant text */}
      {streamingText && (
        <Box marginBottom={1}>
          <StreamingMarkdown content={streamingText} />
        </Box>
      )}

      {/* Loading spinner */}
      {isLoading && !streamingText && (
        <Spinner
          mode={spinnerMode}
          toolName={activeToolName}
        />
      )}
    </Box>
  );
}
