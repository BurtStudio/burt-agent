/**
 * Markdown parsing utilities.
 *
 * Wraps `marked` for tokenization and provides helpers
 * for terminal rendering.
 */

// TODO: Integrate `marked` for full markdown parsing
// The UI markdown component uses a regex-based renderer for now.
// This module should eventually provide:
//   - Token-based parsing
//   - Caching (LRU by content hash)
//   - Table formatting
//   - Code block language detection

/**
 * Check if a string likely contains markdown formatting.
 * Used as a fast-path to skip markdown parsing on plain text.
 */
export function likelyContainsMarkdown(text: string): boolean {
  const sample = text.slice(0, 500);
  return /[#*`\[\]|>-]{2,}|```/.test(sample);
}

/**
 * Extract the language from a fenced code block opening.
 */
export function extractCodeBlockLanguage(line: string): string | null {
  const match = line.match(/^```(\w+)/);
  return match ? match[1] : null;
}

/**
 * Strip markdown formatting to get plain text.
 */
export function stripMarkdown(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, "")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/_([^_]+)_/g, "$1")
    .replace(/^#+\s+/gm, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/^[-*]\s+/gm, "")
    .replace(/^\d+\.\s+/gm, "");
}
