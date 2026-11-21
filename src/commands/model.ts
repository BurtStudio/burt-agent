/**
 * /model command — show or switch the active model.
 */

import type { Command } from "./command.js";

export const modelCommand: Command = {
  name: "model",
  description: "Show or change the active model",
  aliases: ["m"],

  async execute(args, _context) {
    if (args.length === 0) {
      // TODO: Show current model from session state
      return "Usage: /model <model-id>\nExample: /model claude-sonnet-4-20250514";
    }

    const newModel = args[0];
    // TODO: Actually switch the model in session state
    return `Model switched to ${newModel}`;
  },
};
