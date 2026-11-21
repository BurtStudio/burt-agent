/**
 * Model prices (USD per million tokens) and cost calculation.
 *
 * Built-in entries cover Anthropic's first-party API rates (cached from the Claude API
 * reference, 2026-10-06). Other providers change prices often and differ by account, so
 * they are not guessed: users add or override entries in Settings → Models.
 * A key matches a model id exactly, or as a prefix when it ends with "*".
 */
export interface Price { input: number; output: number; cacheRead: number; cacheWrite?: number; cacheWrite1h?: number }
export interface PriceEntry extends Price { match: string; source: "builtin" | "user" }

const BASE_PRICES: Record<string, Price> = {
  "claude-fable-5-1": { input: 10, output: 50, cacheRead: 0.25 },
  "claude-fable-5": { input: 10, output: 50, cacheRead: 1 },
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2 },
  "claude-opus-5": { input: 5, output: 25, cacheRead: 0.5 },
  "claude-opus-4-8": { input: 5, output: 25, cacheRead: 0.5 },
  "claude-opus-4-7": { input: 5, output: 25, cacheRead: 0.5 },
  "claude-opus-4-6": { input: 5, output: 25, cacheRead: 0.5 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.2 },
  "claude-sonnet-5": { input: 2, output: 10, cacheRead: 0.2 },
  "claude-sonnet-4-6": { input: 3, output: 15, cacheRead: 0.3 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheRead: 0.01 },
  "claude-haiku-4-5": { input: 1, output: 5, cacheRead: 0.1 },
};

// First-party standard API: 5m writes = 1.25x input; 1h writes = 2x input.
// https://platform.claude.com/docs/en/build-with-claude/prompt-caching
export const BUILTIN_PRICES: Record<string, Price> = Object.fromEntries(Object.entries(BASE_PRICES).map(([id, p]) => [id, { ...p, cacheWrite: p.input * 1.25, cacheWrite1h: p.input * 2 }]));

export function priceTable(user: Record<string, Price>): PriceEntry[] {
  const out = new Map<string, PriceEntry>();
  for (const [match, p] of Object.entries(BUILTIN_PRICES)) out.set(match, { match, ...p, source: "builtin" });
  for (const [match, p] of Object.entries(user)) out.set(match, { match, ...p, source: "user" });
  return [...out.values()].sort((a, b) => a.match.localeCompare(b.match));
}

/** Exact match first, then the longest "prefix*" entry. Model ids may carry a vendor prefix ("anthropic/…"). */
export function priceFor(model: string, user: Record<string, Price>): Price | null {
  if (!model) return null;
  const ids = [model, model.includes("/") ? model.slice(model.lastIndexOf("/") + 1) : ""].filter(Boolean);
  const table: Record<string, Price> = { ...BUILTIN_PRICES, ...user };
  for (const id of ids) if (table[id]) return table[id];
  let best: [number, Price] | null = null;
  for (const [k, p] of Object.entries(table)) {
    if (!k.endsWith("*")) continue;
    const pre = k.slice(0, -1);
    if (ids.some((id) => id.startsWith(pre)) && (!best || pre.length > best[0])) best = [pre.length, p];
  }
  return best?.[1] ?? null;
}

/** Cost in USD. `input` is uncached input tokens; `cacheRead` tokens are billed at the cache rate. */
export function costOf(p: Price | null, u: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cacheWrite1h?: number }): number | null {
  if (!p) return null;
  const oneHour = Math.min(u.cacheWrite ?? 0, u.cacheWrite1h ?? 0), fiveMinute = (u.cacheWrite ?? 0) - oneHour;
  if ((fiveMinute && p.cacheWrite === undefined) || (oneHour && p.cacheWrite1h === undefined)) return null;
  return ((u.input ?? 0) * p.input + (u.output ?? 0) * p.output + (u.cacheRead ?? 0) * p.cacheRead + fiveMinute * (p.cacheWrite ?? 0) + oneHour * (p.cacheWrite1h ?? 0)) / 1_000_000;
}

export function validPrice(v: unknown): Price | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const n = (x: unknown) => (typeof x === "number" && Number.isFinite(x) && x >= 0 && x < 100_000 ? x : NaN);
  const p = { input: n(o.input), output: n(o.output), cacheRead: o.cacheRead === undefined ? 0 : n(o.cacheRead) };
  if (Number.isNaN(p.input) || Number.isNaN(p.output) || Number.isNaN(p.cacheRead)) return null;
  for (const k of ["cacheWrite", "cacheWrite1h"] as const) if (o[k] !== undefined) {
    const value = n(o[k]); if (Number.isNaN(value)) return null;
    Object.assign(p, { [k]: value });
  }
  return p;
}
