import { VERSION } from "./version.js";
/**
 * CLI entry point for burt.
 *
 * Sets up Commander, loads config, initializes the provider,
 * registers tools, and launches the Ink REPL.
 */

import { Command } from "commander";
import { render } from "ink";
import React from "react";
import { loadConfig } from "./config/config.js";
import type { BurtConfig } from "./config/defaults.js";
import { createProvider } from "./providers/index.js";
import type { ProviderName } from "./providers/index.js";
import { getAllTools } from "./core/tool-registry.js";
import { App } from "./app.js";

// Import all tools (triggers registerTool() calls)
import "./tools/index.js";

// ---------------------------------------------------------------------------
// Version
// ---------------------------------------------------------------------------


// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const program = new Command();

  program
    .name("burt")
    .description("AI-powered coding assistant for the terminal")
    .version(VERSION)
    .argument("[prompt]", "Initial prompt to send (non-interactive if provided with --print)")
    .option("-m, --model <model>", "Model ID to use")
    .option("-p, --provider <provider>", "LLM provider (anthropic, openai)")
    .option("--print", "Print mode: send prompt, print response, exit")
    .option("--max-tokens <n>", "Maximum output tokens", parseInt)
    .option("--temperature <n>", "Temperature (0-2)", parseFloat)
    .option(
      "--dangerously-skip-permissions",
      "Skip all permission checks",
    )
    .option("--system-prompt <prompt>", "Override system prompt")
    .action(async (prompt: string | undefined, options: Record<string, unknown>) => {
      const cwd = process.cwd();

      // Load config
      const cliOverrides: Partial<BurtConfig> = {};
      if (options.model) cliOverrides.model = options.model as string;
      if (options.provider)
        cliOverrides.provider = options.provider as ProviderName;
      if (options.maxTokens)
        cliOverrides.maxTokens = options.maxTokens as number;
      if (options.temperature)
        cliOverrides.temperature = options.temperature as number;
      if (options.dangerouslySkipPermissions)
        cliOverrides.permissionMode = "permissive";
      if (options.systemPrompt)
        cliOverrides.systemPrompt = options.systemPrompt as string;

      const config = await loadConfig(cwd, cliOverrides);

      // Create provider
      const provider = createProvider(config.provider, {
        apiKey: config.apiKeys[config.provider],
      });

      // Validate provider
      const validation = await provider.validateConfig();
      if (!validation.valid) {
        console.error(`Error: ${validation.message}`);
        process.exit(1);
      }

      // Get tools
      const tools = getAllTools();

      if (options.print && prompt) {
        // Print mode: non-interactive
        await runPrintMode(config, provider, tools, prompt);
      } else {
        // Interactive REPL mode
        const { waitUntilExit } = render(
          React.createElement(App, {
            provider,
            config,
            tools,
            initialPrompt: prompt,
          }),
        );
        await waitUntilExit();
      }
    });

  program
    .command("web")
    .description("Start the Burt web UI (IDE)")
    .option("--port <n>", "Listen port", (v) => parseInt(v, 10), 3025)
    .option("--host <host>", "Bind host", "0.0.0.0")
    .option("--projects-root <directory>", "Enable local multi-project mode and allow projects under this directory")
    .action(async (options: { port: number; host: string; projectsRoot?: string }) => {
      const cwd = process.cwd();
      if (options.projectsRoot) {
        const { startProjectsServer } = await import("./web/projects.js");
        await startProjectsServer({ cwd, port: Number(options.port) || 3025, projectsRoot: options.projectsRoot });
        return;
      }
      const { startWebServer } = await import("./web/server.js");
      const projectWorker = process.env.BURT_PROJECT_WORKER === "1" && typeof process.send === "function";
      if (projectWorker) process.once("disconnect", () => process.exit(0));
      const port = projectWorker ? 0 : Number(options.port) || 3025;
      const host = projectWorker ? "127.0.0.1" : options.host || "0.0.0.0";
      await startWebServer({
        cwd,
        port,
        host,
        projectWorker,
      });
    });

  program
    .command("config")
    .description("View or edit configuration")
    .option("--global", "Edit global config")
    .option("--project", "Edit project config")
    .action(async () => {
      // TODO: Implement config management UI
      const config = await loadConfig(process.cwd());
      console.log(JSON.stringify(config, null, 2));
    });

  program
    .command("models")
    .description("List available models")
    .option("-p, --provider <provider>", "Filter by provider")
    .action(async (options: Record<string, unknown>) => {
      const config = await loadConfig(process.cwd());
      const providerName = (options.provider as ProviderName) ?? config.provider;
      const provider = createProvider(providerName);
      const models = await provider.listModels();
      console.log(`\nAvailable models (${providerName}):\n`);
      for (const model of models) {
        const current = model.id === config.model ? " (current)" : "";
        console.log(
          `  ${model.id}${current}\n` +
            `    ${model.name} — ${model.contextWindow / 1000}K context, ` +
            `${model.maxOutputTokens / 1000}K max output`,
        );
      }
      console.log();
    });

  program
    .command("doctor")
    .description("Check burt configuration and dependencies")
    .action(async () => {
      console.log("\nBurt Doctor\n");

      // Check Node.js version
      const nodeVersion = process.versions.node;
      const [major] = nodeVersion.split(".");
      const nodeOk = parseInt(major) >= 20;
      console.log(
        `  ${nodeOk ? "✓" : "✗"} Node.js ${nodeVersion} ${nodeOk ? "" : "(requires >= 20)"}`,
      );

      // Check providers
      for (const name of ["anthropic", "openai"] as const) {
        try {
          const p = createProvider(name);
          const result = await p.validateConfig();
          console.log(
            `  ${result.valid ? "✓" : "✗"} ${name} ${result.valid ? "configured" : result.message}`,
          );
        } catch {
          console.log(`  ✗ ${name} — not available`);
        }
      }

      // Check ripgrep
      const { execSync } = await import("node:child_process");
      try {
        execSync("rg --version", { stdio: "pipe" });
        console.log("  ✓ ripgrep installed");
      } catch {
        console.log("  ✗ ripgrep not found (grep tool will use fallback)");
      }

      console.log();
    });

  await program.parseAsync(process.argv);
}

// ---------------------------------------------------------------------------
// Print mode (non-interactive)
// ---------------------------------------------------------------------------

async function runPrintMode(
  config: BurtConfig,
  provider: ReturnType<typeof createProvider>,
  tools: ReturnType<typeof getAllTools>,
  prompt: string,
): Promise<void> {
  const { queryLoop } = await import("./core/query.js");
  const { createPermissionContext } = await import("./permissions/permission.js");
  const { DEFAULT_RULES } = await import("./permissions/rules.js");

  const messages = [{ role: "user" as const, content: prompt }];

  const systemPrompt = config.systemPrompt
    .replace("{{cwd}}", process.cwd())
    .replace("{{os}}", process.platform)
    .replace("{{date}}", new Date().toISOString().split("T")[0]);

  // Non-interactive: use config permission mode; "ask" becomes deny without a handler
  const permissionContext = createPermissionContext(config.permissionMode, [
    ...DEFAULT_RULES,
    ...config.permissionRules,
  ]);

  for await (const event of queryLoop({
    provider,
    model: config.model,
    messages,
    systemPrompt,
    tools,
    maxTokens: config.maxTokens,
    temperature: config.temperature,
    executorOptions: {
      permissionContext,
      // In print mode, auto-allow when ask would otherwise block (or use permissive flag)
      onPermissionAsk: async () => config.permissionMode === "permissive",
    },
  })) {
    if (event.type === "text_delta") {
      process.stdout.write(event.text);
    }
  }
  process.stdout.write("\n");
}

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------

main().catch((error) => {
  console.error("Fatal error:", error);
  process.exit(1);
});
