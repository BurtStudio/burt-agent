/**
 * WebFetch tool — fetch and read web pages.
 */

import { z } from "zod";
import { buildTool } from "../../core/tool.js";
import type { ToolResult, ToolUseContext } from "../../core/tool.js";
import { registerTool } from "../../core/tool-registry.js";

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

const inputSchema = z.object({
  url: z.string().url().describe("The URL to fetch"),
  max_length: z
    .number()
    .int()
    .min(100)
    .max(100_000)
    .optional()
    .describe("Maximum response length in characters. Default: 50000"),
});

type Input = z.infer<typeof inputSchema>;

interface WebFetchOutput {
  url: string;
  status: number;
  content: string;
  contentType: string;
}

// ---------------------------------------------------------------------------
// Implementation
// ---------------------------------------------------------------------------

export const WebFetchTool = buildTool<Input, WebFetchOutput>({
  name: "web_fetch",
  description: "Fetch content from a URL",
  inputSchema,

  prompt() {
    return `Fetch content from a URL and return it as text. Useful for reading documentation, API responses, etc.

Only supports HTTP/HTTPS URLs. Content is truncated to the specified max_length.`;
  },

  isConcurrencySafe() {
    return true;
  },

  isReadOnly() {
    return true;
  },

  getActivityDescription(input) {
    return `Fetching ${input.url}`;
  },

  async call(input: Input, _context: ToolUseContext): Promise<ToolResult<WebFetchOutput>> {
    const maxLength = input.max_length ?? 50_000;

    const response = await fetch(input.url, {
      headers: {
        "User-Agent": "Burt/0.1 (AI Coding Assistant)",
        Accept: "text/html,application/json,text/plain,*/*",
      },
      redirect: "follow",
      signal: AbortSignal.timeout(30_000),
    });

    const contentType = response.headers.get("content-type") ?? "unknown";
    let content = await response.text();

    if (content.length > maxLength) {
      content = content.slice(0, maxLength) + "\n\n[Content truncated]";
    }

    // Strip HTML tags for readability (basic)
    if (contentType.includes("html")) {
      content = stripHtmlBasic(content);
    }

    return {
      data: {
        url: input.url,
        status: response.status,
        content,
        contentType,
      },
    };
  },

  formatResult(output: WebFetchOutput, _toolUseId: string): string {
    return `URL: ${output.url}\nStatus: ${output.status}\nContent-Type: ${output.contentType}\n\n${output.content}`;
  },
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function stripHtmlBasic(html: string): string {
  return html
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#039;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// ---------------------------------------------------------------------------
// Register
// ---------------------------------------------------------------------------

registerTool(WebFetchTool);
