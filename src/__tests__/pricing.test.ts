import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { costOf, priceFor, validPrice } from "../web/platform/pricing.js";
import { PlatformStore } from "../web/platform/store.js";

describe("pricing", () => {
  it("matches built-in Claude prices exactly and through a vendor prefix", () => {
    expect(priceFor("claude-opus-5-5", {})).toEqual({ input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5, cacheWrite1h: 8 });
    expect(priceFor("anthropic/claude-sonnet-5-5", {})?.input).toBe(2);
    expect(priceFor("gpt-unknown", {})).toBeNull();
  });

  it("prefers user entries and the longest prefix wildcard", () => {
    const user = { "deepseek-*": { input: 1, output: 2, cacheRead: 0 }, "deepseek-chat*": { input: 3, output: 4, cacheRead: 0 }, "claude-opus-5-5": { input: 9, output: 9, cacheRead: 0 } };
    expect(priceFor("deepseek-chat-v4", user)?.input).toBe(3);
    expect(priceFor("deepseek-coder", user)?.input).toBe(1);
    expect(priceFor("claude-opus-5-5", user)?.input).toBe(9);
  });

  it("computes cost per million tokens including cache reads", () => {
    expect(costOf({ input: 4, output: 20, cacheRead: 0.2 }, { input: 1_000_000, output: 500_000, cacheRead: 1_000_000 })).toBeCloseTo(4 + 10 + 0.2);
    expect(costOf(null, { input: 10 })).toBeNull();
  });

  it("rejects invalid prices", () => {
    expect(validPrice({ input: -1, output: 1 })).toBeNull();
    expect(validPrice({ input: "1", output: 1 })).toBeNull();
    expect(validPrice({ input: 1, output: 2 })).toEqual({ input: 1, output: 2, cacheRead: 0 });
  });
});

describe("run cost and budget", () => {
  let dir = "";
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

  it("adds usage cost to the run and reports the daily budget", async () => {
    dir = mkdtempSync(join(tmpdir(), "burt-price-"));
    const store = await PlatformStore.open(dir);
    expect(store.prices()).toEqual({});
    const run = store.createRun("chat", "t", "s");
    const ev = store.appendEvent(run.id, "burt", "usage", "", { model: "claude-opus-5-5", input: 1_000_000, output: 0, cacheRead: 0 });
    expect(ev.data.cost).toBeCloseTo(4);
    expect(store.getRun(run.id)?.costUsd).toBeCloseTo(4);
    expect(store.overBudget()).toBeNull();
    store.setBudget({ dailyUsd: 3, perTaskUsd: 0 });
    expect(store.overBudget()).toMatch(/Daily budget reached/);
    // Unknown models record tokens without a cost.
    const ev2 = store.appendEvent(run.id, "burt", "usage", "", { model: "mystery", input: 5 });
    expect(ev2.data.cost).toBeUndefined();
  });
});
