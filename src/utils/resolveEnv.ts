/**
 * Docker secrets helper — read a secret from `<VAR>_FILE` (a file path)
 * or fall back to the plain `<VAR>` environment variable.
 *
 * In ECS the compose file mounts secrets as files under /run/secrets/*
 * and sets e.g. `LLM_API_KEY_FILE=/run/secrets/llm_api_key` in the
 * container environment. The application reads the file content at
 * startup instead of receiving the raw value via env.
 *
 * For local development, plain env vars still work (no _FILE needed).
 */

import { readFileSync } from "node:fs";

/**
 * Resolve an environment variable, preferring `<NAME>_FILE` (path to a
 * secrets file whose content is the value) over the plain `<NAME>`.
 *
 * Returns `undefined` when neither variant is set.
 */
export function resolveEnv(name: string): string | undefined {
  const fileKey = `${name}_FILE`;
  const filePath = process.env[fileKey];
  if (filePath) {
    try {
      return readFileSync(filePath, "utf-8").trim();
    } catch (err) {
      console.error(`Failed to read ${fileKey}=${filePath}:`, err);
      return undefined;
    }
  }
  return process.env[name];
}
