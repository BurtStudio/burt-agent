/**
 * Permission prompt component for interactive tool approval.
 */

import React, { useState } from "react";
import { Box, Text, useInput } from "ink";
import chalk from "chalk";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface PermissionPromptProps {
  toolName: string;
  activityDescription?: string;
  reason?: string;
  onDecision: (decision: "allow" | "deny" | "allow_always" | "deny_always") => void;
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function PermissionPrompt({
  toolName,
  activityDescription,
  reason,
  onDecision,
}: PermissionPromptProps) {
  const [selected, setSelected] = useState<0 | 1 | 2 | 3>(0);

  useInput((input, key) => {
    if (key.upArrow) {
      setSelected((prev) => {
        const next = prev - 1;
        return (next < 0 ? 3 : next) as 0 | 1 | 2 | 3;
      });
    } else if (key.downArrow) {
      setSelected((prev) => {
        const next = prev + 1;
        return (next > 3 ? 0 : next) as 0 | 1 | 2 | 3;
      });
    } else if (key.return) {
      const decisions = ["allow", "deny", "allow_always", "deny_always"] as const;
      onDecision(decisions[selected]);
    }
  });

  const options = [
    { key: "y", label: "Yes, allow this time", value: "allow" as const },
    { key: "n", label: "No, deny this time", value: "deny" as const },
    { key: "a", label: "Always allow for this tool", value: "allow_always" as const },
    { key: "d", label: "Always deny for this tool", value: "deny_always" as const },
  ];

  return (
    <Box flexDirection="column" marginTop={1}>
      <Box>
        <Text color="yellow" bold>
          ⚠️  Permission Required
        </Text>
      </Box>

      <Box marginTop={1} flexDirection="column">
        <Text>
          Tool: <Text color="cyan" bold>{toolName}</Text>
        </Text>
        {activityDescription && (
          <Text>
            Activity: <Text color="gray">{activityDescription}</Text>
          </Text>
        )}
        {reason && (
          <Text>
            Reason: <Text color="yellow">{reason}</Text>
          </Text>
        )}
      </Box>

      <Box marginTop={1} flexDirection="column">
        {options.map((opt, i) => (
          <Box key={opt.value}>
            <Text>
              {i === selected ? chalk.bold("❯ ") : "  "}
              {i === selected ? chalk.bold.white(`[${opt.key.toUpperCase()}]`) : chalk.gray(`[${opt.key.toUpperCase()}]`)}{" "}
              {opt.label}
            </Text>
          </Box>
        ))}
      </Box>
    </Box>
  );
}
