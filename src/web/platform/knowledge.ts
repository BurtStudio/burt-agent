/**
 * Skills (SKILL.md folders), plugins (manifest listing) and long-term memory,
 * plus the per-run tools that expose them to agents (use_skill, remember).
 */

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { buildTool } from "../../core/tool.js";
import type { Tool } from "../../core/tool.js";
import type { Memory, MemoryScope, PlatformStore } from "./store.js";

// ------------------------------------------------------------------ skills

export interface Skill { id: string; name: string; description: string; source: "project" | "user"; path: string; enabled: boolean; body: string }

function parseSkill(file: string): { name: string; description: string; body: string } | null {
  let raw: string;
  try {
    if (statSync(file).size > 64 * 1024) return null;
    raw = readFileSync(file, "utf8");
  } catch { return null; }
  const m = /^---\s*\n([\s\S]*?)\n---\s*\n?([\s\S]*)$/.exec(raw);
  if (!m) return null;
  const meta: Record<string, string> = {};
  let key = "";
  for (const line of m[1].split("\n")) {
    const kv = /^([A-Za-z_-]+):\s*(.*)$/.exec(line);
    if (kv) { key = kv[1].toLowerCase(); meta[key] = kv[2].trim(); }
    else if (key && /^\s+\S/.test(line)) meta[key] += " " + line.trim();
  }
  if (!meta.name || !meta.description) return null;
  return { name: meta.name.replace(/^["']|["']$/g, ""), description: meta.description.replace(/^["']|["']$/g, ""), body: m[2].trim() };
}

export function discoverSkills(cwd: string, dataDir: string, store: PlatformStore): Skill[] {
  const disabled = new Set<string>(JSON.parse(store.kvGet("skills_disabled") ?? "[]") as string[]);
  const out: Skill[] = [];
  const roots: [string, Skill["source"]][] = [[join(cwd, ".burt", "skills"), "project"], [join(dataDir, "skills"), "user"]];
  for (const [root, source] of roots) {
    let entries: string[] = [];
    try { entries = readdirSync(root); } catch { continue; }
    for (const dir of entries.slice(0, 200)) {
      const file = join(root, dir, "SKILL.md");
      if (!existsSync(file)) continue;
      const parsed = parseSkill(file);
      if (!parsed) continue;
      const id = `${source}:${dir}`;
      out.push({ id, ...parsed, source, path: file, enabled: !disabled.has(id) });
    }
  }
  return out;
}

export function setSkillEnabled(store: PlatformStore, id: string, enabled: boolean): void {
  const disabled = new Set<string>(JSON.parse(store.kvGet("skills_disabled") ?? "[]") as string[]);
  if (enabled) disabled.delete(id); else disabled.add(id);
  store.kvSet("skills_disabled", JSON.stringify([...disabled]));
}

export function skillsIndexPrompt(skills: Skill[]): string {
  const on = skills.filter((s) => s.enabled);
  if (!on.length) return "";
  return "\n\n## Skills\nLoad a skill's full instructions with the use_skill tool before doing work it describes:\n" +
    on.map((s) => `- ${s.name}: ${s.description}`).join("\n");
}

export function useSkillTool(skills: Skill[]): Tool {
  return buildTool({
    name: "use_skill",
    description: "Load the full instructions of a named skill",
    inputSchema: z.object({ name: z.string().describe("Skill name from the Skills list") }),
    prompt: () => "Load the full instructions of one of the available skills (see the Skills section of the system prompt). Call it before doing the work the skill describes.",
    isReadOnly: () => true,
    isConcurrencySafe: () => true,
    async call(input) {
      const s = skills.find((x) => x.enabled && x.name === input.name);
      return { data: s ? s.body.slice(0, 20_000) : `No enabled skill named "${input.name}".` };
    },
    formatResult: (out) => String(out),
  }) as unknown as Tool;
}

// ------------------------------------------------------------------ plugins

export interface PluginInfo { id: string; name: string; version: string; provides: string[]; permissions: Record<string, unknown>; enabled: boolean; path: string }

export function discoverPlugins(dataDir: string, store: PlatformStore): PluginInfo[] {
  const enabled = new Set<string>(JSON.parse(store.kvGet("plugins_enabled") ?? "[]") as string[]);
  const root = join(dataDir, "plugins");
  let entries: string[] = [];
  try { entries = readdirSync(root); } catch { return []; }
  const out: PluginInfo[] = [];
  for (const dir of entries.slice(0, 200)) {
    const file = join(root, dir, "burt-plugin.json");
    try {
      if (statSync(file).size > 64 * 1024) continue;
      const m = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
      if (typeof m.name !== "string") continue;
      out.push({ id: dir, name: m.name, version: String(m.version ?? ""), provides: Array.isArray(m.provides) ? m.provides.map(String) : [],
        permissions: (m.permissions as Record<string, unknown>) ?? {}, enabled: enabled.has(dir), path: file });
    } catch { /* not a plugin */ }
  }
  return out;
}

export function setPluginEnabled(store: PlatformStore, id: string, on: boolean): void {
  const enabled = new Set<string>(JSON.parse(store.kvGet("plugins_enabled") ?? "[]") as string[]);
  if (on) enabled.add(id); else enabled.delete(id);
  store.kvSet("plugins_enabled", JSON.stringify([...enabled]));
}

// ------------------------------------------------------------------ memory

export function addMemory(store: PlatformStore, cwd: string, m: { scope: MemoryScope; scopeId?: string; text: string; source: string; status: Memory["status"] }): Memory {
  const text = m.text.trim().slice(0, 1000);
  if (!text) throw new Error("Memory text is empty");
  const mem = store.saveMemory({ id: randomUUID(), scope: m.scope, scopeId: m.scopeId ?? "", text, source: m.source.slice(0, 120), status: m.status, createdAt: Date.now() });
  syncProjectMemoryFile(store, cwd);
  return mem;
}

/** Approved project memories are mirrored to .burt/memory/project.md so they are versioned with the code. */
export function syncProjectMemoryFile(store: PlatformStore, cwd: string): void {
  const items = store.listMemories().filter((m) => m.scope === "project" && m.status === "approved");
  const dir = join(resolve(cwd), ".burt", "memory");
  const file = join(dir, "project.md");
  if (!items.length && !existsSync(file)) return;
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, "# Project memory\n\nMaintained by Burt. Each line is one fact agents should keep in mind.\n\n" + items.map((m) => `- ${m.text.replace(/\n/g, " ")}`).join("\n") + "\n");
  } catch { /* read-only workspace: DB stays the source of truth */ }
}

export function memoryPrompt(store: PlatformStore, ctx: { agentId?: string; groupId?: string }): { text: string; count: number } {
  const items = store.listMemories().filter((m) => m.status === "approved" && (
    m.scope === "project" || m.scope === "user" ||
    (m.scope === "agent" && m.scopeId === ctx.agentId) || (m.scope === "group" && m.scopeId === ctx.groupId)));
  if (!items.length) return { text: "", count: 0 };
  return { text: "\n\n## Memory\nFacts confirmed by the user:\n" + items.map((m) => `- ${m.text}`).join("\n"), count: items.length };
}

export function rememberTool(store: PlatformStore, cwd: string, agentName: string, ctx: {
  agentId?: string; groupId?: string;
  writeObsidian?: (text: string, personal: boolean) => Promise<string>;
}): Tool {
  return buildTool({
    name: "remember",
    description: "Suggest a fact to remember long-term (the user confirms it)",
    inputSchema: z.object({
      text: z.string().describe("One short, durable fact worth remembering"),
      scope: z.enum(["project", "user", "agent", "group"]).optional().describe("project (default), user preference, this agent only, or this group"),
    }),
    prompt: () => "Suggest one durable fact to remember across sessions (conventions, decisions, user preferences). It is saved only after the user confirms it. When the user explicitly asks to remember something, use this tool and report its result accurately. Do not store secrets.",
    isReadOnly: () => true,
    async call(input) {
      const scope = (input.scope ?? "project") as MemoryScope;
      if (ctx.writeObsidian && (scope === "project" || scope === "user")) return { data: await ctx.writeObsidian(input.text, scope === "user") };
      const scopeId = scope === "agent" ? ctx.agentId ?? "" : scope === "group" ? ctx.groupId ?? "" : "";
      if (/(api[_-]?key|password|secret|token)\s*[:=]/i.test(input.text)) return { data: "Not saved: memories must not contain secrets." };
      addMemory(store, cwd, { scope, scopeId, text: input.text, source: `${agentName} 建议`, status: "pending" });
      return { data: "Suggestion recorded; the user will confirm it." };
    },
    formatResult: (out) => String(out),
  }) as unknown as Tool;
}
