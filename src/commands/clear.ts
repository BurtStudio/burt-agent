/**
 * /clear command — clear conversation history.
 */

import type { Command } from "./command.js";

export const clearCommand: Command = {
  name: "clear",
  description: "Clear conversation history",
  aliases: ["c"],

  async execute(_args, context) {
    context.setMessages([]);
    return "Conversation cleared.";
  },
};
