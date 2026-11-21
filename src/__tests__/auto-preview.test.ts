import { describe, expect, it, vi } from "vitest";
import { createAutoPreviewController } from "../web/platform/auto-preview.js";
import { DEFAULT_PREVIEW_SIZES, type PreviewCheckSummary } from "../web/platform/preview-check-types.js";
import type { ToolUseContext } from "../core/tool.js";

const fp = (letter: string) => letter.repeat(64);
const context = (): ToolUseContext => ({ cwd: "/fixture", abortSignal: new AbortController().signal, getMessages: () => [], getTools: () => [], sessionData: new Map() });
const state = { turn: 2, maxTurns: 10, exhausted: false };
let id = 0;
const result = (fingerprint: string, patch: Partial<PreviewCheckSummary> = {}): PreviewCheckSummary => ({
  id: String(++id), target: "index.html", path: "index.html", source: "path", sizes: DEFAULT_PREVIEW_SIZES.map(size => ({ ...size })),
  serious: false, blocked: false, summary: "fixture result", fingerprint, ...patch,
});
async function fixture(options: { rounds?: number; design?: string } = {}) {
  let current = fp("a");
  const check = vi.fn(async () => result(current));
  const blocked = vi.fn(), failure = vi.fn();
  const controller = await createAutoPreviewController({ workspace: "/fixture", maxFixRounds: options.rounds, design: options.design,
    fingerprint: async () => current, findEntry: async () => "index.html", check, onBlocked: blocked, onFailure: failure });
  return { controller, check, blocked, failure, change: (letter: string) => { current = fp(letter); } };
}

describe("automatic preview completion", () => {
  it("skips an untouched tree, but zero repair rounds still checks changed sources", async () => {
    const f = await fixture({ rounds: 0 });
    expect(await f.controller.beforeComplete(context(), state)).toBeUndefined();
    expect(f.check).not.toHaveBeenCalled();
    f.change("b");
    expect(await f.controller.beforeComplete(context(), state)).toBeUndefined();
    expect(f.check).toHaveBeenCalledTimes(1);
  });

  it("fails a zero-round serious result without asking the model to repair", async () => {
    const f = await fixture({ rounds: 0 }); f.change("b");
    f.check.mockImplementation(async () => result(fp("b"), { serious: true }));
    expect(await f.controller.beforeComplete(context(), state)).toMatchObject({ error: expect.stringContaining("0 repair") });
    expect(f.failure).toHaveBeenCalledOnce();
  });

  it.each([
    ["URL", { source: "url", path: undefined }],
    ["different entry", { path: "other.html" }],
    ["incomplete sizes", { sizes: [{ width: 1440, height: 900 }] }],
    ["stale sources", { fingerprint: fp("a") }],
    ["missing configured design", { design: "" }],
  ] as [string, Partial<PreviewCheckSummary>][]) ("does not reuse %s as automatic proof", async (_label, patch) => {
    const f = await fixture({ design: "design.html" }); f.change("b");
    await f.controller.onResult(result(fp("b"), { design: "design.html", ...patch }));
    f.check.mockImplementation(async () => result(fp("b"), { design: "design.html" }));
    expect(await f.controller.beforeComplete(context(), state)).toBeUndefined();
    expect(f.check).toHaveBeenCalledWith(expect.anything(), { path: "index.html", design: "design.html" });
  });


  it("does not consume rounds for another default HTML entry or a stale result", async () => {
    const f = await fixture({ rounds: 0 }); f.change("b");
    await f.controller.onResult(result(fp("b"), { path: "web/public/index.html", serious: true }));
    await f.controller.onResult(result(fp("a"), { serious: true }));
    expect(f.failure).not.toHaveBeenCalled();
    expect(await f.controller.beforeComplete(context(), state)).toBeUndefined();
    expect(f.check).toHaveBeenCalledOnce();
  });

  it("reuses a current, matching all-size result but checks again after a final edit", async () => {
    const f = await fixture(); f.change("b");
    await f.controller.onResult(result(fp("b")));
    expect(await f.controller.beforeComplete(context(), state)).toBeUndefined();
    expect(f.check).not.toHaveBeenCalled();
    f.change("c");
    expect(await f.controller.beforeComplete(context(), state)).toBeUndefined();
    expect(f.check).toHaveBeenCalledOnce();
  });

  it("detects a post-tool hook mutating the checked tree", async () => {
    const f = await fixture(); f.change("b");
    f.check.mockImplementation(async () => { f.change("c"); return result(fp("b")); });
    expect(await f.controller.beforeComplete(context(), state)).toMatchObject({ error: expect.stringContaining("changed during") });
    expect(f.blocked).toHaveBeenCalledOnce();
  });

  it("shares repair rounds between model checks and completion continuations", async () => {
    const f = await fixture({ rounds: 2 }); f.change("b");
    await f.controller.onResult(result(fp("b"), { serious: true }));
    const first = await f.controller.beforeComplete(context(), state);
    expect(first).toMatchObject({ continueWith: expect.stringContaining("repair 1/2") });
    f.change("c"); await f.controller.onResult(result(fp("c"), { serious: true }));
    expect(f.failure).not.toHaveBeenCalled();
    // The model performs the second repair itself before returning to the hook.
    f.change("d"); await f.controller.onResult(result(fp("d"), { serious: true }));
    expect(f.failure).toHaveBeenCalledOnce();
    expect(await f.controller.beforeComplete(context(), state)).toMatchObject({ error: expect.stringContaining("2 repair") });
  });

  it("allows a successful last permitted repair and ignores repeat observations", async () => {
    const f = await fixture({ rounds: 1 }); f.change("b");
    const issue = result(fp("b"), { serious: true });
    await f.controller.onResult(issue); await f.controller.onResult(issue);
    await f.controller.beforeComplete(context(), state);
    f.change("c"); await f.controller.onResult(result(fp("c")));
    expect(await f.controller.beforeComplete(context(), state)).toBeUndefined();
    expect(f.failure).not.toHaveBeenCalled();
  });

  it("checks the last tool turn but cannot request repairs after maxTurns", async () => {
    const f = await fixture(); f.change("b");
    f.check.mockImplementation(async () => result(fp("b"), { serious: true }));
    expect(await f.controller.beforeComplete(context(), { turn: 1, maxTurns: 1, exhausted: true })).toMatchObject({ error: expect.stringContaining("turn limit") });
    expect(f.check).toHaveBeenCalledOnce();
  });

  it.each(["Git unavailable", ""]) ("never treats fingerprint failure %j as verified", async bad => {
    const check = vi.fn();
    const controller = await createAutoPreviewController({ workspace: "/fixture", check,
      fingerprint: async () => { if (bad) throw new Error(bad); return bad; } });
    expect(await controller.beforeComplete(context(), state)).toMatchObject({ error: expect.stringContaining("blocked") });
    expect(check).not.toHaveBeenCalled();
  });

  it("reports a missing entry and honors cancellation", async () => {
    let current = fp("a"); const check = vi.fn();
    const controller = await createAutoPreviewController({ workspace: "/fixture", check, fingerprint: async () => current, findEntry: async () => null });
    current = fp("b");
    expect(await controller.beforeComplete(context(), state)).toMatchObject({ error: expect.stringContaining("No HTML entry") });
    const abort = new AbortController(); abort.abort();
    expect(await controller.beforeComplete({ ...context(), abortSignal: abort.signal }, state)).toBeUndefined();
    expect(check).not.toHaveBeenCalled();
  });
});
