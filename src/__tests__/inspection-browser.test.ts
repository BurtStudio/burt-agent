import { afterEach, describe, expect, it, vi } from "vitest";
import { InspectionBrowserPool, type InspectionBrowser } from "../web/platform/inspection-browser.js";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(yes => { resolve = yes; });
  return { promise, resolve };
}
function fakeBrowser(executable = "/approved/chrome", pid = 101): InspectionBrowser {
  let healthy = true;
  return {
    executable, pid, get healthy() { return healthy; },
    send: vi.fn(async () => ({})), onEvent: () => () => {}, onFailure: () => () => {},
    close: vi.fn(async () => { healthy = false; }),
  };
}
const signal = () => new AbortController().signal;
afterEach(() => vi.useRealTimers());

describe("shared Chrome process lifecycle", () => {
  it("reuses exactly one browser process and clears idle disposal when another job arrives", async () => {
    vi.useFakeTimers();
    const browser = fakeBrowser(), factory = vi.fn(async () => browser), pool = new InspectionBrowserPool(factory);
    const first = await pool.acquire(browser.executable, signal()); pool.release(first);
    await vi.advanceTimersByTimeAsync(29999);
    const second = await pool.acquire(browser.executable, signal());
    expect(second).toBe(first); expect(factory).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30001);
    expect(browser.close).not.toHaveBeenCalled();
    pool.release(second);
    await vi.advanceTimersByTimeAsync(29999); expect(browser.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1); expect(browser.close).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("awaits cancellation cleanup before launching the replacement process", async () => {
    const first = fakeBrowser(), second = fakeBrowser("/approved/chrome", 102), cleanup = deferred();
    first.close = vi.fn(async () => { await cleanup.promise; });
    const factory = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    const pool = new InspectionBrowserPool(factory);
    await pool.acquire(first.executable, signal());
    const stopping = pool.discard(first), next = pool.acquire(first.executable, signal());
    await Promise.resolve(); expect(factory).toHaveBeenCalledTimes(1);
    cleanup.resolve(); await stopping;
    await expect(next).resolves.toBe(second); expect(factory).toHaveBeenCalledTimes(2);
    await pool.close();
  });

  it("rebuilds after a crashed connection only after the old process/profile cleanup", async () => {
    const first = fakeBrowser(), second = fakeBrowser("/approved/chrome", 102);
    const factory = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    const pool = new InspectionBrowserPool(factory);
    await pool.acquire(first.executable, signal());
    Object.defineProperty(first, "healthy", { get: () => false });
    await expect(pool.acquire(first.executable, signal())).resolves.toBe(second);
    expect(first.close).toHaveBeenCalledTimes(1); expect(factory).toHaveBeenCalledTimes(2);
    await pool.close();
  });

  it("does not reuse a process when the requested Chrome executable changes", async () => {
    const first = fakeBrowser(), second = fakeBrowser("/approved/chromium", 102);
    const factory = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    const pool = new InspectionBrowserPool(factory);
    await pool.acquire(first.executable, signal());
    await expect(pool.acquire(second.executable, signal())).resolves.toBe(second);
    expect(first.close).toHaveBeenCalledTimes(1);
    expect(factory.mock.calls.map(args => args[0])).toEqual([first.executable, second.executable]);
    await pool.close();
  });

  it("does not start a replacement when process termination failed", async () => {
    const first = fakeBrowser(), factory = vi.fn(async () => first), pool = new InspectionBrowserPool(factory);
    first.close = vi.fn(async () => { throw new Error("process still running"); });
    await pool.acquire(first.executable, signal());
    await expect(pool.discard(first)).rejects.toThrow("process still running");
    await expect(pool.acquire(first.executable, signal())).rejects.toThrow("process still running");
    expect(factory).toHaveBeenCalledTimes(1);
  });

  it("retains a failed startup-cleanup state instead of overlapping an orphan process", async () => {
    const failure = Object.assign(new Error("startup cleanup failed"), { code: "INSPECTION_CLEANUP_FAILED" });
    const factory = vi.fn(async () => { throw failure; }), pool = new InspectionBrowserPool(factory);
    await expect(pool.acquire("/approved/chrome", signal())).rejects.toBe(failure);
    await expect(pool.acquire("/approved/chrome", signal())).rejects.toBe(failure);
    expect(factory).toHaveBeenCalledTimes(1);
  });

  it("can retry a failed launch whose cleanup completed", async () => {
    const browser = fakeBrowser();
    const factory = vi.fn().mockRejectedValueOnce(new Error("bad startup")).mockResolvedValueOnce(browser);
    const pool = new InspectionBrowserPool(factory);
    await expect(pool.acquire(browser.executable, signal())).rejects.toThrow("bad startup");
    await expect(pool.acquire(browser.executable, signal())).resolves.toBe(browser);
    await pool.close();
  });

  it("does not launch for a caller canceled while idle cleanup is finishing", async () => {
    const browser = fakeBrowser(), cleanup = deferred();
    browser.close = vi.fn(async () => { await cleanup.promise; });
    const factory = vi.fn(async () => browser), pool = new InspectionBrowserPool(factory);
    await pool.acquire(browser.executable, signal());
    const stopping = pool.discard(browser), controller = new AbortController();
    const next = pool.acquire(browser.executable, controller.signal);
    const result = expect(next).rejects.toMatchObject({ name: "AbortError" });
    controller.abort(); cleanup.resolve(); await stopping; await result;
    expect(factory).toHaveBeenCalledTimes(1);
  });
});
