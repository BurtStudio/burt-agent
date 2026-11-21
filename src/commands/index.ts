/**
 * Slash command registry.
 */

import type { Command, CommandContext } from "./command.js";
import { createHelpCommand } from "./help.js";
import { clearCommand } from "./clear.js";
import { configCommand } from "./config-cmd.js";
import { modelCommand } from "./model.js";
import { toggleThinkingCommand } from "./toggle-thinking.js";

export type { Command, CommandContext } from "./command.js";

let _commands: Command[] | null = null;

/**
 * Get all registered slash commands.
 */
export function getCommands(): Command[] {
  if (!_commands) {
    _commands = [
      createHelpCommand(() => getCommands()),
      clearCommand,
      configCommand,
      modelCommand,
      toggleThinkingCommand,
      {
        name: "quit",
        description: "Exit burt",
        aliases: ["q", "exit"],
        async execute() {
          process.exit(0);
        },
      },
    ];
  }
  return _commands;
}

/**
 * Find a command by name or alias.
 */
export function findCommand(input: string): Command | undefined {
  const name = input.toLowerCase();
  return getCommands().find(
    (cmd) =>
      cmd.name === name || cmd.aliases?.includes(name),
  );
}

/**
 * Process a slash command string.
 * Returns the result message, or undefined if the command wasn't found.
 */
export async function processSlashCommand(
  input: string,
  context: CommandContext,
): Promise<string | undefined> {
  const trimmed = input.startsWith("/") ? input.slice(1) : input;
  const parts = trimmed.split(/\s+/);
  const commandName = parts[0];
  const args = parts.slice(1);

  if (!commandName) return undefined;

  const command = findCommand(commandName);
  if (!command) {
    return `Unknown command: /${commandName}. Type /help for available commands.`;
  }

  const result = await command.execute(args, context);
  return result ?? undefined;
}
