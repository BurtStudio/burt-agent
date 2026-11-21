/**
 * Terminal markdown renderer.
 *
 * Parses markdown using `marked` and renders it as styled ANSI text
 * using chalk. This is a simplified version — production should handle
 * tables, images, and more complex formatting.
 */

import React from "react";
import { Text, Box } from "ink";
import chalk from "chalk";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface MarkdownProps {
  content: string;
}

interface StreamingMarkdownProps {
  content: string;
}

// ---------------------------------------------------------------------------
// Simplified markdown-to-ANSI renderer
// ---------------------------------------------------------------------------

function renderMarkdown(text: string): string {
  let result = text;

  // Code blocks (```...```)
  result = result.replace(
    /```(\w*)\n([\s\S]*?)```/g,
    (_match, _lang, code) => {
      const lines = (code as string)
        .trimEnd()
        .split("\n")
        .map((line: string) => chalk.gray("  " + line))
        .join("\n");
      return "\n" + lines + "\n";
    },
  );

  // Inline code (`...`)
  result = result.replace(/`([^`]+)`/g, (_match, code) => {
    return chalk.yellow(code);
  });

  // Bold (**...** or __...__)
  result = result.replace(/\*\*([^*]+)\*\*/g, (_match, text) => {
    return chalk.bold(text);
  });
  result = result.replace(/__([^_]+)__/g, (_match, text) => {
    return chalk.bold(text);
  });

  // Italic (*...* or _..._)
  result = result.replace(/(?<!\*)\*([^*]+)\*(?!\*)/g, (_match, text) => {
    return chalk.italic(text);
  });

  // Headers
  result = result.replace(/^### (.+)$/gm, (_match, text) => {
    return chalk.bold.cyan(text);
  });
  result = result.replace(/^## (.+)$/gm, (_match, text) => {
    return chalk.bold.cyan(text);
  });
  result = result.replace(/^# (.+)$/gm, (_match, text) => {
    return chalk.bold.cyan(text);
  });

  // Horizontal rules
  result = result.replace(/^---+$/gm, () => {
    return chalk.gray("─".repeat(40));
  });

  // Bullet lists
  result = result.replace(/^(\s*)[-*] (.+)$/gm, (_match, indent, text) => {
    return `${indent}${chalk.cyan("•")} ${text}`;
  });

  // Numbered lists
  result = result.replace(
    /^(\s*)(\d+)\. (.+)$/gm,
    (_match, indent, num, text) => {
      return `${indent}${chalk.cyan(num + ".")} ${text}`;
    },
  );

  // Links [text](url)
  result = result.replace(
    /\[([^\]]+)\]\(([^)]+)\)/g,
    (_match, text, url) => {
      return `${chalk.blue.underline(text)} (${chalk.gray(url)})`;
    },
  );

  return result;
}

// ---------------------------------------------------------------------------
// Components
// ---------------------------------------------------------------------------

export function Markdown({ content }: MarkdownProps) {
  const rendered = renderMarkdown(content);
  return (
    <Box flexDirection="column">
      <Text>{rendered}</Text>
    </Box>
  );
}

/**
 * Streaming markdown — renders incrementally as text arrives.
 * Splits at the last complete top-level block to avoid re-rendering
 * partial markdown structures.
 */
export function StreamingMarkdown({ content }: StreamingMarkdownProps) {
  // Find the last stable split point (double newline = block boundary)
  const lastBlockEnd = content.lastIndexOf("\n\n");

  if (lastBlockEnd === -1) {
    // No block boundary yet — render as-is
    return <Text>{renderMarkdown(content)}</Text>;
  }

  const stable = content.slice(0, lastBlockEnd);
  const tail = content.slice(lastBlockEnd);

  return (
    <Box flexDirection="column">
      <Text>{renderMarkdown(stable)}</Text>
      <Text>{renderMarkdown(tail)}</Text>
    </Box>
  );
}
