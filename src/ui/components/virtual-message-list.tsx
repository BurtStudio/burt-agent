/**
 * Virtual scrolling message list for long conversations.
 *
 * Only renders visible messages to maintain performance.
 */

import React, { useMemo } from "react";
import { Box, Text } from "ink";
import type { Message } from "../../core/types.js";
import { MessageRow } from "./message-row.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface VirtualMessageListProps {
  messages: Message[];
  maxHeight?: number;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const DEFAULT_ITEM_HEIGHT = 3; // Approximate lines per message
const OVERSCAN = 5; // Render extra items above/below viewport

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function VirtualMessageList({
  messages,
  maxHeight = 20,
}: VirtualMessageListProps) {
  // Calculate visible range based on terminal height
  const visibleRange = useMemo(() => {
    const totalMessages = messages.length;
    if (totalMessages <= maxHeight) {
      return { start: 0, end: totalMessages };
    }

    // Show the most recent messages
    const end = totalMessages;
    const start = Math.max(0, end - maxHeight);

    return { start, end };
  }, [messages, maxHeight]);

  const visibleMessages = messages.slice(
    visibleRange.start,
    visibleRange.end,
  );

  // Add scroll indicator if there are hidden messages
  const hasHiddenAbove = visibleRange.start > 0;
  const hasHiddenBelow = visibleRange.end < messages.length;

  return (
    <Box flexDirection="column">
      {hasHiddenAbove && (
        <Box>
          <Text color="gray" dimColor>
            ─── {visibleRange.start} messages above ───
          </Text>
        </Box>
      )}

      {visibleMessages.map((msg, i) => (
        <MessageRow key={visibleRange.start + i} message={msg} />
      ))}

      {hasHiddenBelow && (
        <Box>
          <Text color="gray" dimColor>
            ─── {messages.length - visibleRange.end} messages below ───
          </Text>
        </Box>
      )}
    </Box>
  );
}
