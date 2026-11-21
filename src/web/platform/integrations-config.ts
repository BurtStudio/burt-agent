/** Public integration settings only. Secrets never enter group JSON or exports. */
import type { GitHubTrigger, GroupChannel } from "./store.js";
import { canonicalGitHubRepository } from "./github-webhook.js";
export class IntegrationError extends Error {
  constructor(message: string, readonly status = 400) { super(message); this.name = "IntegrationError"; }
}
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
function text(value: unknown, max: number): string {
  if (typeof value !== "string" || value.length > max || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)) throw new IntegrationError("Invalid integration text");
  return value.trim();
}
export function normalizeGitHubTrigger(value: unknown, previous?: GitHubTrigger): GitHubTrigger | undefined {
  if (value === undefined) return previous;
  if (value === null) return undefined;
  if (!object(value)) throw new IntegrationError("Invalid GitHub trigger settings");
  const enabled = value.enabled === true, repository = text(value.repository ?? "", 200), label = text(value.label ?? "", 100);
  const subject = value.subject ?? "both", promptTemplate = text(value.promptTemplate ?? "Discuss {{title}}.\n{{body}}\n{{url}}", 4000);
  if (!["issue", "pr", "both"].includes(String(subject))) throw new IntegrationError("Invalid GitHub event type");
  if (repository && !canonicalGitHubRepository(repository)) throw new IntegrationError("GitHub repository must be owner/name");
  if (enabled && (!repository || !label || !promptTemplate)) throw new IntegrationError("An enabled GitHub trigger needs a repository, label and prompt");
  return { enabled, repository, label, subject: subject as GitHubTrigger["subject"], promptTemplate };
}
export function normalizeGroupChannel(value: unknown, previous?: GroupChannel): GroupChannel | undefined {
  if (value === undefined) return previous;
  if (value === null) return undefined;
  if (!object(value)) throw new IntegrationError("Invalid channel settings");
  const provider = value.provider ?? "local";
  if (!["local", "telegram", "feishu", "wecom"].includes(String(provider))) throw new IntegrationError("Unsupported chat channel");
  const enabled = value.enabled === true;
  if (provider !== "local" && enabled) throw new IntegrationError("This external channel has no live connection yet");
  if (!Array.isArray(value.allowedSenders) || value.allowedSenders.length > 50) throw new IntegrationError("Channel sender allowlist must contain at most 50 identities");
  const allowedSenders = [...new Set(value.allowedSenders.map(item => text(item, 128)))];
  if (allowedSenders.some(id => !/^[A-Za-z0-9_][A-Za-z0-9_.:@-]{0,127}$/.test(id))) throw new IntegrationError("Channel sender identities must be stable IDs without whitespace");
  if (enabled && !allowedSenders.length) throw new IntegrationError("An enabled local channel needs an allowed sender");
  if (value.config !== undefined && !object(value.config)) throw new IntegrationError("Invalid channel public configuration");
  const allowed: Record<string, string[]> = { local: [], telegram: ["botUsername"], feishu: ["appId"], wecom: ["corpId", "agentId"] };
  const config: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value.config ?? {})) {
    if (!allowed[String(provider)].includes(key)) throw new IntegrationError("Channel configuration accepts public fields only");
    config[key] = text(entry, 200);
  }
  return { enabled, provider: provider as GroupChannel["provider"], allowedSenders, config };
}
