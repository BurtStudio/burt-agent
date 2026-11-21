import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import type { PlatformStore, RunEvent } from './store.js';
import { discoverPlugins } from './knowledge.js';
import { packageSnapshot, PackageError, type PackageSnapshot } from './package-files.js';
export const PANEL_APIS = ['workspace.selection', 'run.events'] as const;
export interface Panel { id: string; title: string; icon: string; entry: string; location: 'workspace' | 'page'; apis: string[] }
export interface PanelReview { pluginId: string; name: string; digest: string; enabled: boolean; approved: boolean; panels: Panel[]; executables: { tools: number; mcpServers: number; hooks: number } }
const ID = /^[a-zA-Z0-9_-]{1,64}$/;
export function parsePanels(snapshot: PackageSnapshot): { name: string; panels: Panel[]; executables: PanelReview['executables'] } {
  try {
    const bytes = snapshot.files.get('burt-plugin.json'); if (!bytes || bytes.length > 65536) throw new Error();
    const m = JSON.parse(bytes.toString('utf8')) as Record<string, unknown>;
    if (typeof m.name !== 'string' || m.name.length > 100) throw new Error();
    if (m.panels !== undefined && (!Array.isArray(m.panels) || m.panels.length > 12)) throw new Error();
    const seen = new Set<string>();
    const panels = ((m.panels ?? []) as Record<string, unknown>[]).map((p): Panel => {
      if (!p || typeof p !== 'object' || typeof p.id !== 'string' || !ID.test(p.id) || seen.has(p.id)) throw new Error(); seen.add(p.id);
      if (typeof p.title !== 'string' || !p.title.trim() || p.title.length > 80 || typeof p.entry !== 'string' || !/^[^\\\x00-\x1f]+\.html$/.test(p.entry) || p.entry.split('/').some(s => !s || s === '.' || s === '..' || s.startsWith('.')) || !snapshot.files.has(p.entry)) throw new Error();
      if (p.location !== 'workspace' && p.location !== 'page') throw new Error();
      if (!Array.isArray(p.apis) || p.apis.length > 2 || p.apis.some(a => typeof a !== 'string' || !(PANEL_APIS as readonly string[]).includes(a)) || new Set(p.apis).size !== p.apis.length) throw new Error();
      return { id: p.id, title: p.title, entry: p.entry, location: p.location, icon: typeof p.icon === 'string' ? p.icon.slice(0, 16) : '', apis: p.apis as string[] };
    });
    return { name: m.name, panels, executables: { tools: Array.isArray(m.tools) ? m.tools.length : 0, mcpServers: Array.isArray(m.mcpServers) ? m.mcpServers.length : 0, hooks: Array.isArray(m.hooks) ? m.hooks.length : 0 } };
  } catch { throw new PackageError('Invalid panel manifest'); }
}
function grants(store: PlatformStore): Record<string, string> { try { const value = JSON.parse(store.kvGet('panel_grants') ?? '{}'); return value && typeof value === 'object' && !Array.isArray(value) ? value : {}; } catch { return {}; } }
export function panelReview(dataDir: string, store: PlatformStore, pluginId: string): PanelReview {
  if (!ID.test(pluginId)) throw new PackageError('Unknown panel plugin');
  const plugin = discoverPlugins(dataDir, store).find(p => p.id === pluginId); if (!plugin) throw new PackageError('Unknown panel plugin');
  const snapshot = packageSnapshot(join(dataDir, 'plugins', pluginId)), parsed = parsePanels(snapshot);
  return { pluginId, name: parsed.name, digest: snapshot.digest, enabled: plugin.enabled, approved: plugin.enabled && grants(store)[pluginId] === snapshot.digest, panels: parsed.panels, executables: parsed.executables };
}
export function approvePanels(dataDir: string, store: PlatformStore, pluginId: string, digest?: string): void {
  // Existing command/MCP/hook plugins keep their original enable flow.
  const plugin = discoverPlugins(dataDir, store).find(p => p.id === pluginId);
  if (!plugin) throw new PackageError('Unknown panel plugin');
  let manifest;
  try { manifest = JSON.parse(readFileSync(plugin.path, 'utf8')); } catch { throw new PackageError('Invalid panel manifest'); }
  if (manifest.panels === undefined) { revokePanels(store, pluginId); return; }
  const review = panelReview(dataDir, store, pluginId), approved = grants(store);
  if (review.panels.length && review.digest !== digest) throw new PackageError('Panel package changed; review its APIs again');
  if (review.panels.length) approved[pluginId] = review.digest; else delete approved[pluginId];
  store.kvSet('panel_grants', JSON.stringify(approved));
}
export function revokePanels(store: PlatformStore, pluginId: string): void { const approved = grants(store); delete approved[pluginId]; store.kvSet('panel_grants', JSON.stringify(approved)); }
export function availablePanels(dataDir: string, store: PlatformStore) {
  return discoverPlugins(dataDir, store).flatMap(plugin => {
    try { const r = panelReview(dataDir, store, plugin.id); return r.approved ? r.panels.map(p => ({ ...p, pluginId: plugin.id, digest: r.digest })) : []; } catch { return []; }
  });
}
export function approvedPanel(dataDir: string, store: PlatformStore, pluginId: string, panelId: string, digest: string) {
  const snapshot = packageSnapshot(join(dataDir, 'plugins', ID.test(pluginId) ? pluginId : '__invalid__'));
  if (!discoverPlugins(dataDir, store).some(p => p.id === pluginId && p.enabled) || grants(store)[pluginId] !== snapshot.digest || digest !== snapshot.digest) throw new PackageError('Panel permission is no longer valid');
  const panel = parsePanels(snapshot).panels.find(p => p.id === panelId); if (!panel) throw new PackageError('Unknown panel');
  return { panel, html: snapshot.files.get(panel.entry)!.toString('utf8') };
}
export function panelContext(store: PlatformStore, api: string, runId: string) {
  if (api === 'workspace.selection') return { allowed: true };
  if (api !== 'run.events') throw new PackageError('Panel API is not declared');
  const run = runId ? store.getRun(runId) : null;
  if (!run) return { run: null, events: [] };
  const safe = (e: RunEvent) => ({ seq: e.seq, at: e.at, type: ['usage','agent_start','agent_end','tool','checkpoint','permission_request','permission_resolved','error','message'].includes(e.type) ? e.type : 'other', agentId: e.agentId,
    ...(e.type === 'usage' ? { usage: { input: Number(e.data.input) || 0, output: Number(e.data.output) || 0, cost: typeof e.data.cost === 'number' ? e.data.cost : null } } : {}) });
  return { run: { id: run.id, status: run.status, inputTokens: run.inputTokens, outputTokens: run.outputTokens, costUsd: run.costUsd }, events: store.recentEvents(run.id, 200).map(safe) };
}
export const PANEL_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; sandbox allow-scripts; frame-ancestors 'self'";
