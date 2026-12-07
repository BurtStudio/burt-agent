/**
 * Settings schema and validation with Zod.
 */

import { z } from "zod";

export const PermissionRuleSchema = z.object({
  tool: z.string(),
  behavior: z.enum(["allow", "deny", "ask"]),
  inputPattern: z.string().optional(),
  reason: z.string().optional(),
});

export const SettingsSchema = z.object({
  provider: z.enum(["anthropic", "openai"]).optional(),
  model: z.string().optional(),
  maxTokens: z.number().int().min(1).max(200_000).optional(),
  temperature: z.number().min(0).max(2).optional(),
  systemPrompt: z.string().optional(),
  permissionMode: z.enum(["normal", "permissive", "strict"]).optional(),
  permissionRules: z.array(PermissionRuleSchema).optional(),
  apiKeys: z
    .object({
      anthropic: z.string().optional(),
      openai: z.string().optional(),
    })
    .optional(),
  theme: z.enum(["auto", "dark", "light"]).optional(),
  showThinking: z.boolean().optional(),
  enableThinking: z.boolean().optional(),
  thinkingBudget: z.number().int().min(1000).max(100_000).optional(),
});

export type Settings = z.infer<typeof SettingsSchema>;

/**
 * Validate a settings object. Returns the parsed result or throws.
 */
export function validateSettings(raw: unknown): Settings {
  return SettingsSchema.parse(raw);
}

/**
 * Safely validate settings, returning errors instead of throwing.
 */
export function safeValidateSettings(
  raw: unknown,
): { success: true; data: Settings } | { success: false; error: string } {
  const result = SettingsSchema.safeParse(raw);
  if (result.success) {
    return { success: true, data: result.data };
  }
  const errors = result.error.issues
    .map((i) => `${i.path.join(".")}: ${i.message}`)
    .join("; ");
  return { success: false, error: errors };
}
