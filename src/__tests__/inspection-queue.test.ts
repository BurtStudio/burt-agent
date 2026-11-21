import { afterEach, describe, expect, it, vi } from "vitest";
import { InspectionQueue } from "../web/platform/inspection-queue.js";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const tick = async () => { await Promise.resolve(); await Promise.resolve(); };

afterEach(() => vi.useRealTimers());

describe("shared inspection FIFO", () => {
  it("serializes concurrent API/agent jobs in FIFO order without BUSY errors", async () => {
    const queue = new InspectionQueue(), release = deferred();
    const started: string[] = [];
    let active = 0, peak = 0;
    const work = (name: string, wait?: Promise<void>) => queue.enqueue(async () => {
      started.push(name); peak = Math.max(peak, ++active);
      try { if (wait) await wait; return name; } finally { active--; }
    });
    const first = work("api", release.promise), second = work("agent"), third = work("api-next");
    expect(started).toEqual(["api"]);
    expect(queue.running).toBe(true); expect(queue.queued).toBe(2);
    release.resolve();
    await expect(Promise.all([first, second, third])).resolves.toEqual(["api", "agent", "api-next"]);
    expect(started).toEqual(["api", "agent", "api-next"]); expect(peak).toBe(1);
    expect(queue.running).toBe(false); expect(queue.queued).toBe(0);
  });

  it("removes a canceled queued job without starting work and preserves remaining order", async () => {
    const queue = new InspectionQueue(), release = deferred(), abort = new AbortController();
    const first = queue.enqueue(async () => { await release.promise; });
    const skipped = vi.fn(async () => "must not run");
    const second = queue.enqueue(skipped, { signal: abort.signal });
    const secondResult = expect(second).rejects.toMatchObject({ name: "AbortError", code: "INSPECTION_ABORTED" });
    const third = queue.enqueue(async () => "third");
    abort.abort(); await secondResult;
    expect(queue.queued).toBe(1); expect(skipped).not.toHaveBeenCalled();
    release.resolve(); await first; await expect(third).resolves.toBe("third");
  });

  it("does not admit an already canceled caller", async () => {
    const queue = new InspectionQueue(), abort = new AbortController(), work = vi.fn(async () => 1);
    abort.abort();
    await expect(queue.enqueue(work, { signal: abort.signal })).rejects.toMatchObject({ code: "INSPECTION_ABORTED" });
    expect(work).not.toHaveBeenCalled(); expect(queue.running).toBe(false); expect(queue.queued).toBe(0);
  });

  it("keeps the active slot through cancellation cleanup before starting the next job", async () => {
    const queue = new InspectionQueue(), abort = new AbortController(), cleaning = deferred(), cleanupDone = deferred();
    const first = queue.enqueue(async signal => {
      try {
        await new Promise<void>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
      } finally { cleaning.resolve(); await cleanupDone.promise; }
    }, { signal: abort.signal });
    const firstResult = expect(first).rejects.toMatchObject({ code: "INSPECTION_ABORTED" });
    const next = vi.fn(async () => "next"), second = queue.enqueue(next);
    abort.abort(); await cleaning.promise; await tick();
    expect(queue.running).toBe(true); expect(queue.queued).toBe(1); expect(next).not.toHaveBeenCalled();
    cleanupDone.resolve(); await firstResult; await expect(second).resolves.toBe("next");
  });

  it("does not report success when a worker ignores cancellation until it returns", async () => {
    const queue = new InspectionQueue(), abort = new AbortController(), release = deferred();
    const first = queue.enqueue(async () => { await release.promise; return "stale"; }, { signal: abort.signal });
    const result = expect(first).rejects.toMatchObject({ code: "INSPECTION_ABORTED" });
    abort.abort(); expect(queue.running).toBe(true); release.resolve(); await result;
    expect(queue.running).toBe(false);
  });

  it("bounds queued wait without canceling the active job or poisoning later work", async () => {
    vi.useFakeTimers();
    const queue = new InspectionQueue(), release = deferred();
    const first = queue.enqueue(async () => { await release.promise; return "first"; });
    const skipped = vi.fn(async () => "late");
    const second = queue.enqueue(skipped, { queueTimeoutMs: 500 });
    const result = expect(second).rejects.toMatchObject({ code: "INSPECTION_QUEUE_TIMEOUT" });
    const third = queue.enqueue(async () => "third", { queueTimeoutMs: 2000 });
    await vi.advanceTimersByTimeAsync(500); await result;
    expect(skipped).not.toHaveBeenCalled(); expect(queue.running).toBe(true); expect(queue.queued).toBe(1);
    release.resolve(); await expect(first).resolves.toBe("first"); await expect(third).resolves.toBe("third");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears wait timers at admission so execution uses the worker's own budget", async () => {
    vi.useFakeTimers();
    const queue = new InspectionQueue(), release = deferred();
    const first = queue.enqueue(async () => { await release.promise; return "done"; }, { queueTimeoutMs: 10 });
    await vi.advanceTimersByTimeAsync(100);
    expect(queue.running).toBe(true); expect(vi.getTimerCount()).toBe(0);
    release.resolve(); await expect(first).resolves.toBe("done");
  });

  it("releases the worker after failure and removes the caller's abort listener", async () => {
    const queue = new InspectionQueue(), controller = new AbortController();
    const remove = vi.spyOn(controller.signal, "removeEventListener");
    const first = queue.enqueue(async () => { throw new Error("Chrome failed"); }, { signal: controller.signal });
    const result = expect(first).rejects.toThrow("Chrome failed");
    const second = queue.enqueue(async () => "recovered");
    await result; await expect(second).resolves.toBe("recovered");
    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
    controller.abort(); expect(queue.running).toBe(false); expect(queue.queued).toBe(0);
  });

  it.each([-1, NaN, Infinity, 300001])("rejects an invalid queue budget %s before accepting work", async waitMs => {
    const queue = new InspectionQueue(), work = vi.fn(async () => "unused");
    await expect(queue.enqueue(work, { queueTimeoutMs: waitMs })).rejects.toThrow(RangeError);
    expect(work).not.toHaveBeenCalled(); expect(queue.queued).toBe(0);
  });
});
