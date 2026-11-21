/**
 * /thinking command — toggle display of thinking/reasoning tokens.
 */

import type { Command } from "./command.js";

export const toggleThinkingCommand: Command = {
  name: "thinking",
  description: "Toggle display of thinking/reasoning tokens",
  aliases: ["think"],

  async execute(_args, _context) {
    // TODO: This needs session state to actually toggle
    // For now, just show usage
    return "Usage: This command toggles display of the model's thinking process. (Not yet fully implemented)";
  },
};
