import { expect, it } from "vitest";
import { configuredAgentBrand, modelBrand } from "../web/agent-brand.js";
import type { Agent } from "../web/platform/store.js";

const agent: Agent = {
  id: "burt", name: "Burt", role: "", prompt: "", adapter: "builtin", endpoint: "", providerId: "", model: "",
  tools: [], permission: "confirm", maxTurns: 1, maxTokens: 1000, color: "#E7E5E4", icon: "burt", builtin: true, enabled: true, createdAt: 0,
};
const fallback = { model: "qwen3.7-plus", providerId: "custom-gateway" };

it("chooses the model family through a gateway and keeps an unknown model generic", () => {
  expect(modelBrand(fallback)).toEqual({ kind: "model", logo: "dashscope", label: "qwen3.7-plus" });
  expect(modelBrand({ model: "anthropic/claude-sonnet-4-6", providerId: "openrouter" })?.logo).toBe("anthropic");
  expect(modelBrand({ model: "MiniMax-M2.5", providerId: "dashscope" })?.logo).toBeNull();
});

it("uses configured models ahead of the role avatar for model-based Agents", () => {
  expect(configuredAgentBrand({ ...agent, icon: "hermes" }, fallback)?.logo).toBe("dashscope");
  expect(configuredAgentBrand({ ...agent, model: "gpt-5", providerId: "openrouter" }, fallback)?.logo).toBe("openai");
  expect(configuredAgentBrand({ ...agent, providerId: "deepseek" }, fallback, "deepseek-chat")?.logo).toBe("deepseek");
});

it("uses the Harness identity even when the Harness has a model configured", () => {
  expect(configuredAgentBrand({ ...agent, adapter: "http", icon: "openclaw", model: "qwen3.7-plus" }, fallback)?.logo).toBe("openclaw");
  for (const [endpoint, icon] of [
    ["/bin/hermes --oneshot", "hermes"], ["/usr/local/bin/codex", "codex"], ['"/Applications/Local Tools/claude" --print', "claude-code"],
  ]) {
    expect(configuredAgentBrand({ ...agent, adapter: "cli", endpoint, model: "gpt-5" }, fallback)?.logo).toBe(icon);
  }
  expect(configuredAgentBrand({ ...agent, adapter: "http", model: "qwen3.7-plus" }, fallback)?.logo).toBe("dashscope");
});
