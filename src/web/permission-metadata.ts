/** Small, factual approval metadata. Never infer shell effects or persist file contents. */
import type { PermissionDecision } from "../core/tool.js";
import { explainPermission, type PermissionContext } from "../permissions/permission.js";
import type { PermissionImpact, PermissionRuleSnapshot } from "./permission-broker.js";

export function permissionMetadata(toolName: string, input: Record<string, unknown>, decision: PermissionDecision, context: PermissionContext): { rule: PermissionRuleSnapshot; impact: PermissionImpact } {
  const explained = explainPermission(toolName, input, context);
  const matched = explained.ruleIndex === null ? undefined : context.rules[explained.ruleIndex];
  // A tool can escalate an allow decision to ask. That request was not caused
  // by an ask rule, even if the rule engine had matched an allow rule.
  const toolEscalated = decision.behavior === "ask" && explained.decision.behavior !== "ask";
  const rule: PermissionRuleSnapshot = decision.explanation ? { ...decision.explanation } : toolEscalated
    ? { source: "tool", action: decision.behavior, ...(decision.message ? { reason: decision.message } : {}) }
    : { source: explained.source, action: decision.behavior,
      ...(matched && explained.source === "rule" ? { tool: matched.tool, ...(matched.inputPattern ? { pattern: matched.inputPattern } : {}) } : {}),
      ...(decision.message || matched?.reason ? { reason: decision.message || matched?.reason } : {}) };
  const effective = decision.updatedInput ?? input;
  let kind: PermissionImpact["kind"] = "unknown", filesKnown = false;
  const files: string[] = [];
  if (toolName === "file_write" || toolName === "file_edit") {
    kind = toolName === "file_write" ? "file-write" : "file-edit";
    const path = [effective.file_path, effective.path].find(value => typeof value === "string" && value.trim()) as string | undefined;
    if (path) { files.push(path); filesKnown = true; }
  } else if (toolName === "bash") kind = "shell";
  else if (toolName === "web_fetch") kind = "network";
  return { rule: Object.freeze(rule), impact: Object.freeze({ kind, filesKnown, files: Object.freeze(files) }) };
}
