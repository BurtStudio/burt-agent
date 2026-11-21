/**
 * Spinner component for loading/thinking states.
 */

import React, { useState, useEffect } from "react";
import { Text, Box } from "ink";

// ---------------------------------------------------------------------------
// Spinner frames
// ---------------------------------------------------------------------------

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const SPINNER_INTERVAL = 80;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type SpinnerMode =
  | "thinking"
  | "responding"
  | "tool_calling"
  | "loading";

interface SpinnerProps {
  mode: SpinnerMode;
  toolName?: string;
  activityDescription?: string;
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

const MODE_LABELS: Record<SpinnerMode, string> = {
  thinking: "Thinking",
  responding: "Responding",
  tool_calling: "Using tool",
  loading: "Loading",
};

export function Spinner({ mode, toolName, activityDescription }: SpinnerProps) {
  const [frameIndex, setFrameIndex] = useState(0);

  useEffect(() => {
    const timer = setInterval(() => {
      setFrameIndex((prev) => (prev + 1) % SPINNER_FRAMES.length);
    }, SPINNER_INTERVAL);
    return () => clearInterval(timer);
  }, []);

  const frame = SPINNER_FRAMES[frameIndex];
  const label = activityDescription ?? (
    mode === "tool_calling" && toolName
      ? `Using ${toolName}`
      : MODE_LABELS[mode]
  );

  return (
    <Box>
      <Text color="cyan">{frame}</Text>
      <Text color="gray"> {label}...</Text>
    </Box>
  );
}
