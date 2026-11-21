/**
 * Slash command type definition.
 */

import type { Message } from "../core/types.js";

export interface CommandContext {
  cwd: string;
  messages: Message[];
  setMessages: (msgs: Message[]) => void;
}

export interface Command {
  /** Command name (without the leading slash). */
  name: string;
  /** Short description for /help. */
  description: string;
  /** Aliases (e.g., ["q"] for "quit"). */
  aliases?: string[];
  /** Execute the command. Returns a string message to display, or void. */
  execute(args: string[], context: CommandContext): Promise<string | void>;
}
