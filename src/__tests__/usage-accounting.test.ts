import { describe, expect, it } from "vitest";
import { anthropicUsage, openAIUsage, totalInputTokens, usageData } from "../core/usage.js";
import { costOf, priceFor, validPrice } from "../web/platform/pricing.js";
import { PlatformStore } from "../web/platform/store.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("provider usage accounting", () => {
  it("keeps usage totals after removing the deleted chat's saved run content", async () => {
    const dir = mkdtempSync(join(tmpdir(), "burt-usage-deletion-"));
    const store = await PlatformStore.open(dir);
    try {
      const deleted = store.createRun("chat", "old prompt", "old");
      const kept = store.createRun("chat", "new prompt", "new");
      store.appendEvent(deleted.id, "burt", "message", "old reply");
      store.appendEvent(deleted.id, "burt", "usage", "", usageData("claude-sonnet-4-6", openAIUsage({ prompt_tokens: 100, completion_tokens: 15 })));
      const usage = store.usageSince(0);
      store.clearChatRuns("old");
      expect(store.listRuns().map(run => run.id)).toEqual([kept.id]);
      expect(store.getRun(deleted.id)).toBeNull();
      expect(store.listEvents(deleted.id).map(event => event.type)).toEqual(["usage"]);
      expect(store.usageSince(0)).toEqual(usage);
    } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
  });
  it("counts the cached subset of OpenAI-compatible input once", () => {
    const u = openAIUsage({ prompt_tokens: 2048, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 1024 } });
    expect(u).toEqual({ inputTokens: 1024, outputTokens: 30, cacheReadTokens: 1024 });
    expect(totalInputTokens(u)).toBe(2048);
    expect(costOf({ input: 2, output: 8, cacheRead: .2 }, usageData("q", u))).toBeCloseTo(.002492);
  });
  it("clamps malformed cached counts without negative input", () => {
    expect(openAIUsage({ prompt_tokens: 10, prompt_tokens_details: { cached_tokens: 50 } }).inputTokens).toBe(0);
    expect(openAIUsage({ prompt_tokens: 10, prompt_tokens_details: { cached_tokens: -2 } }).inputTokens).toBe(10);
    expect(openAIUsage({})).toEqual({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 });
  });
  it("splits compatible cache reads and writes without counting aliases or TTL copies twice", () => {
    const u = openAIUsage({ prompt_tokens: 100, completion_tokens: 9, prompt_tokens_details: {
      cached_tokens: 30, cache_write_tokens: 50, cache_creation_input_tokens: 50,
      cache_creation: { ephemeral_5m_input_tokens: 20, ephemeral_1h_input_tokens: 30 },
    } });
    expect(u).toEqual({ inputTokens: 20, outputTokens: 9, cacheReadTokens: 30, cacheWriteTokens: 50, cacheWrite1hTokens: 30 });
    expect(totalInputTokens(u)).toBe(100);
    expect(costOf({ input: 2, output: 4, cacheRead: 1, cacheWrite: 3, cacheWrite1h: 5 }, usageData("q", u))).toBeCloseTo(.000316);
  });
  it("prices disjoint Anthropic input, reads, 5m writes and 1h writes", () => {
    const u = anthropicUsage({ input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 500, cache_creation_input_tokens: 300, cache_creation: { ephemeral_5m_input_tokens: 200, ephemeral_1h_input_tokens: 100 } });
    expect(totalInputTokens(u)).toBe(900);
    const p = priceFor("claude-sonnet-4-6", {})!;
    expect(costOf(p, usageData("claude-sonnet-4-6", u))).toBeCloseTo((100*3 + 20*15 + 500*.3 + 200*3.75 + 100*6)/1e6);
  });
  it("uses the default five-minute write rate when the API omits TTL details", () => {
    const u=anthropicUsage({ input_tokens: 0, cache_creation_input_tokens: 100 });
    expect(costOf(priceFor("claude-sonnet-4-6", {}), usageData("m",u))).toBeCloseTo(.000375);
  });
  it("keeps unknown write prices unpriced and accepts explicit zero", () => {
    const p = { input: 1, output: 2, cacheRead: .1 };
    expect(costOf(p,{ cacheWrite: 10 })).toBeNull();
    expect(costOf({ ...p, cacheWrite: 0 }, { cacheWrite: 10 })).toBe(0);
    expect(validPrice({ ...p, cacheWrite: -1 })).toBeNull();
    expect(validPrice({ ...p, cacheWrite: 1.25, cacheWrite1h: 2 })).toEqual({ ...p, cacheWrite: 1.25, cacheWrite1h: 2 });
  });
  it("persists write counters, per-run cost and session token totals consistently", async () => {
    const dir=mkdtempSync(join(tmpdir(),"burt-usage-")), store=await PlatformStore.open(dir);
    try {
      const run=store.createRun("chat","usage fixture","s");
      const u=anthropicUsage({ input_tokens:100,output_tokens:20,cache_read_input_tokens:500,cache_creation_input_tokens:300,cache_creation:{ephemeral_1h_input_tokens:100,ephemeral_5m_input_tokens:200} });
      store.updateRun(run.id,{addInput:totalInputTokens(u),addOutput:u.outputTokens});
      const ev=store.appendEvent(run.id,"burt","usage","",usageData("claude-sonnet-4-6",u));
      expect(store.getRun(run.id)?.costUsd).toBeCloseTo(Number(ev.data.cost));
      expect(store.sessionCost("s")).toEqual({usd:ev.data.cost,tokens:920,input:900,output:20});
      expect(store.usageSince(0)[0]).toMatchObject({input:100,output:20,cacheRead:500,cacheWrite:300,priced:true});
      expect(store.usageSince(0)[0].cacheSavings).toBeCloseTo(.0009);
      expect(store.usageSince(0)[0].savingsKnown).toBe(true);
      expect(store.costKnownSince(0)).toBe(true);
      store.appendEvent(run.id,"burt","usage","",usageData("unknown-coding-plan",openAIUsage({prompt_tokens:10})));
      expect(store.costKnownSince(0)).toBe(false);
    } finally { store.close();rmSync(dir,{recursive:true,force:true}); }
  });
});
