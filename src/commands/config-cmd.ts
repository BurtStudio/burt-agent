/**
 * /config command — view/edit configuration.
 */

import type { Command } from "./command.js";
import { loadConfig } from "../config/config.js";

export const configCommand: Command = {
  name: "config",
  description: "View current configuration",

  async execute(_args, context) {
    const config = await loadConfig(context.cwd);
    const display = {
      provider: config.provider,
      model: config.model,
      maxTokens: config.maxTokens,
      temperature: config.temperature,
      permissionMode: config.permissionMode,
      theme: config.theme,
      showThinking: config.showThinking,
    };
    return "Current config:\n" + JSON.stringify(display, null, 2);
  },
};
