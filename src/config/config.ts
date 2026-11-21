/**
 * Configuration loading and merging.
 *
 * Merge order (later wins):
 * 1. Built-in defaults
 * 2. Global config ~/.config/burt/config.json
 * 3. Project config .burt/config.json
 * 4. Environment variables (BURT_*)
 * 5. CLI flags
 */

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import { DEFAULT_CONFIG } from "./defaults.js";
import type { BurtConfig } from "./defaults.js";
import { safeValidateSettings } from "./settings.js";
import type { Settings } from "./settings.js";
import { resolveEnv } from "../utils/resolveEnv.js";

// ---------------------------------------------------------------------------
// Config paths
// ---------------------------------------------------------------------------

export function getGlobalConfigDir(): string {
  return join(homedir(), ".config", "burt");
}

export function getGlobalConfigPath(): string {
  return join(getGlobalConfigDir(), "config.json");
}

export function getProjectConfigPath(cwd: string): string {
  return join(cwd, ".burt", "config.json");
}

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------

async function loadJsonFile(path: string): Promise<unknown | null> {
  try {
    const content = await readFile(path, "utf-8");
    return JSON.parse(content);
  } catch {
    return null;
  }
}

/**
 * Load and merge all configuration sources.
 */
export async function loadConfig(
  cwd: string,
  cliOverrides: Partial<BurtConfig> = {},
): Promise<BurtConfig> {
  // 1. Start with defaults
  let config: BurtConfig = { ...DEFAULT_CONFIG };

  // 2. Global config
  const globalRaw = await loadJsonFile(getGlobalConfigPath());
  if (globalRaw) {
    const result = safeValidateSettings(globalRaw);
    if (result.success) {
      config = mergeConfig(config, result.data);
    }
  }

  // 3. Project config
  const projectRaw = await loadJsonFile(getProjectConfigPath(cwd));
  if (projectRaw) {
    const result = safeValidateSettings(projectRaw);
    if (result.success) {
      config = mergeConfig(config, result.data);
    }
  }

  // 4. Environment variables
  config = applyEnvOverrides(config);

  // 5. CLI flags
  config = { ...config, ...stripUndefined(cliOverrides) };

  return config;
}

// ---------------------------------------------------------------------------
// Saving
// ---------------------------------------------------------------------------

/**
 * Save settings to the global config file.
 */
export async function saveGlobalConfig(
  settings: Partial<Settings>,
): Promise<void> {
  const path = getGlobalConfigPath();
  const existing = (await loadJsonFile(path)) as Record<string, unknown> | null;
  const merged = { ...(existing ?? {}), ...settings };
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(merged, null, 2) + "\n", "utf-8");
}

/**
 * Save settings to the project config file.
 */
export async function saveProjectConfig(
  cwd: string,
  settings: Partial<Settings>,
): Promise<void> {
  const path = getProjectConfigPath(cwd);
  const existing = (await loadJsonFile(path)) as Record<string, unknown> | null;
  const merged = { ...(existing ?? {}), ...settings };
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(merged, null, 2) + "\n", "utf-8");
}

// ---------------------------------------------------------------------------
// Merge helpers
// ---------------------------------------------------------------------------

function mergeConfig(base: BurtConfig, overrides: Settings): BurtConfig {
  const result = { ...base };
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined) {
      (result as Record<string, unknown>)[key] = value;
    }
  }
  if (overrides.apiKeys) {
    result.apiKeys = { ...base.apiKeys, ...overrides.apiKeys };
  }
  return result;
}

function applyEnvOverrides(config: BurtConfig): BurtConfig {
  const result = { ...config };

  // Unified LLM_* secrets (preferred for CI / ECS) — support _FILE suffix.
  // Note: LLM_BASE_URL is consumed directly by providers/openai.ts, not here.
  const llmApiKey = resolveEnv("LLM_API_KEY");
  const llmModel = resolveEnv("LLM_MODEL");
  const burtProvider = resolveEnv("BURT_PROVIDER");

  if (llmApiKey) {
    // OpenAI-compatible endpoint when using LLM_* (unless BURT_PROVIDER overrides)
    if (!burtProvider) {
      result.provider = "openai";
    }
    result.apiKeys = {
      ...result.apiKeys,
      openai: llmApiKey,
      // Also stash for anthropic if someone forces provider=anthropic
      anthropic: result.apiKeys.anthropic ?? llmApiKey,
    };
  }
  if (llmModel) {
    result.model = llmModel;
  }

  if (burtProvider) {
    result.provider = burtProvider as BurtConfig["provider"];
  }
  if (process.env.BURT_MODEL) {
    result.model = process.env.BURT_MODEL;
  }
  if (process.env.BURT_MAX_TOKENS) {
    result.maxTokens = parseInt(process.env.BURT_MAX_TOKENS, 10);
  }
  if (process.env.ANTHROPIC_API_KEY) {
    result.apiKeys = {
      ...result.apiKeys,
      anthropic: process.env.ANTHROPIC_API_KEY,
    };
  }
  if (process.env.OPENAI_API_KEY) {
    result.apiKeys = {
      ...result.apiKeys,
      openai: process.env.OPENAI_API_KEY,
    };
  }

  return result;
}

function stripUndefined<T extends Record<string, unknown>>(obj: T): Partial<T> {
  const result: Partial<T> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) {
      (result as Record<string, unknown>)[key] = value;
    }
  }
  return result;
}
