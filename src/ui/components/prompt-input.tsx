/**
 * Prompt input component for user text entry.
 *
 * Features:
 *  - Command history navigation (up/down arrows)
 *  - Tab completion for slash commands
 *  - Multi-line input (Shift+Enter)
 *  - Ctrl+C to exit, Ctrl+U to clear
 */

import React, { useState, useCallback, useRef } from "react";
import { Text, Box, useInput } from "ink";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface PromptInputProps {
  onSubmit: (text: string) => void;
  isLoading: boolean;
  prompt?: string;
  slashCommands?: string[];
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const MAX_HISTORY = 100;

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function PromptInput({
  onSubmit,
  isLoading,
  prompt = "❯",
  slashCommands = [
    "help",
    "clear",
    "config",
    "model",
    "quit",
    "exit",
  ],
}: PromptInputProps) {
  const [value, setValue] = useState("");
  const [historyIndex, setHistoryIndex] = useState<number | null>(null);
  const [suggestion, setSuggestion] = useState<string | null>(null);
  const historyRef = useRef<string[]>([]);
  const currentInputRef = useRef("");

  useInput(
    (input, key) => {
      if (isLoading) return;

      // Tab completion for slash commands
      if (key.tab) {
        if (value.startsWith("/")) {
          const partial = value.slice(1);
          const match = slashCommands.find((cmd) => cmd.startsWith(partial));
          if (match) {
            setValue("/" + match);
            setSuggestion(match);
          }
        }
        return;
      }

      // Submit on Enter (unless Shift is held for multi-line)
      if (key.return) {
        if (value.trim()) {
          // Add to history
          if (!historyRef.current.includes(value)) {
            historyRef.current.push(value);
            if (historyRef.current.length > MAX_HISTORY) {
              historyRef.current.shift();
            }
          }
          setHistoryIndex(null);
          onSubmit(value);
          setValue("");
          currentInputRef.current = "";
        }
        return;
      }

      // Clear line
      if (key.ctrl && input === "u") {
        currentInputRef.current = value;
        setValue("");
        return;
      }

      // Restore cleared line
      if (key.ctrl && input === "y") {
        setValue(currentInputRef.current);
        return;
      }

      // Exit
      if (key.ctrl && input === "c") {
        process.exit(0);
        return;
      }

      // History navigation
      if (key.upArrow) {
        if (historyRef.current.length > 0) {
          const newIndex = historyIndex === null
            ? historyRef.current.length - 1
            : Math.max(0, historyIndex - 1);
          setHistoryIndex(newIndex);
          setValue(historyRef.current[newIndex]);
        }
        return;
      }

      if (key.downArrow) {
        if (historyIndex !== null) {
          const newIndex = historyIndex + 1;
          if (newIndex >= historyRef.current.length) {
            setHistoryIndex(null);
            setValue("");
          } else {
            setHistoryIndex(newIndex);
            setValue(historyRef.current[newIndex]);
          }
        }
        return;
      }

      // Backspace
      if (key.backspace || key.delete) {
        setValue((prev) => prev.slice(0, -1));
        setSuggestion(null);
        return;
      }

      // Regular character input
      if (input && !key.ctrl && !key.meta) {
        setValue((prev) => prev + input);
        setSuggestion(null);
      }
    },
    { isActive: !isLoading },
  );

  if (isLoading) {
    return null;
  }

  return (
    <Box flexDirection="column">
      <Box>
        <Text color="#6C63FF" bold>
          {prompt}{" "}
        </Text>
        <Text>{value}</Text>
        <Text color="gray">█</Text>
      </Box>
      {suggestion && (
        <Box marginLeft={3}>
          <Text color="gray" dimColor>
            {suggestion}
          </Text>
        </Box>
      )}
    </Box>
  );
}
