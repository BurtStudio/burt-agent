/**
 * /help command — list available slash commands.
 */

import type { Command } from "./command.js";

export function createHelpCommand(getCommands: () => Command[]): Command {
  return {
    name: "help",
    description: "Show available commands",
    aliases: ["h", "?"],

    async execute() {
      const commands = getCommands();
      const lines = commands.map((cmd) => {
        const aliases = cmd.aliases?.length
          ? ` (${cmd.aliases.map((a) => "/" + a).join(", ")})`
          : "";
        return `  /${cmd.name}${aliases} — ${cmd.description}`;
      });
      return "Available commands:\n" + lines.join("\n");
    },
  };
}
