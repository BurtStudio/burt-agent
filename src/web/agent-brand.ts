import type { Agent } from "./platform/store.js";

const modelLogos = ["anthropic", "dashscope", "openai", "deepseek", "openrouter", "ollama"] as const;
type ModelLogo = typeof modelLogos[number];
type HarnessLogo = "openclaw" | "hermes" | "codex" | "claude-code";
export type AgentBrand = { kind: "model"; logo: ModelLogo | null; label: string }
  | { kind: "harness"; logo: HarnessLogo | null; label: string };

const harnessAliases = new Map<string, HarnessLogo>([
  ["openclaw", "openclaw"], ["hermes", "hermes"], ["hermes-agent", "hermes"],
  ["codex", "codex"], ["claude", "claude-code"], ["claude-code", "claude-code"],
]);
const harnessNames: Record<HarnessLogo, string> = { openclaw: "OpenClaw", hermes: "Hermes", codex: "Codex", "claude-code": "Claude Code" };
type ModelChoice = { model: string; providerId?: string };

export function modelBrand(choice: ModelChoice | null): AgentBrand | undefined {
  if (!choice?.model) return undefined;
  const family = choice.model.toLowerCase().split("/").at(-1) ?? "";
  let logo: ModelLogo | null = null;
  if (/^(?:claude)(?:[.-]|$)/.test(family)) logo = "anthropic";
  else if (/^(?:qwen|qwq)(?:\d|[.-]|$)/.test(family)) logo = "dashscope";
  else if (/^deepseek(?:[.-]|$)/.test(family)) logo = "deepseek";
  else if (/^(?:gpt|chatgpt|o[1-9])(?:[.-]|$)/.test(family)) logo = "openai";
  else if (family === "default") logo = modelLogos.find(id => id === choice.providerId) ?? null;
  return { kind: "model", logo, label: choice.model };
}

function harnessAlias(text: string | undefined): HarnessLogo | undefined {
  return harnessAliases.get((text ?? "").trim().toLowerCase().replace(/\.exe$/, "").replace(/\s+/g, "-"));
}

/** Resolve only display identity. Never infer a CLI harness from a model name. */
export function configuredAgentBrand(agent: Agent, fallback: ModelChoice | null, providerDefault?: string): AgentBrand | undefined {
  if (agent.adapter !== "builtin") {
    const command = agent.adapter === "cli" ? agent.endpoint.match(/^\s*(?:"([^"]+)"|'([^']+)'|(\S+))/) : null;
    const executable = (command?.[1] ?? command?.[2] ?? command?.[3])?.split(/[\\/]/).at(-1);
    const logo = harnessAlias(agent.adapter === "local" ? agent.endpoint : executable) ?? harnessAlias(agent.icon) ?? harnessAlias(agent.id) ?? harnessAlias(agent.name);
    if (logo || agent.adapter === "cli" || agent.adapter === "a2a") return { kind: "harness", logo: logo ?? null, label: logo ? harnessNames[logo] : agent.name };
    return modelBrand({ model: agent.model || "default" });
  }
  const model = agent.model || providerDefault || fallback?.model;
  return modelBrand(model ? { model, providerId: agent.providerId || fallback?.providerId } : null);
}
