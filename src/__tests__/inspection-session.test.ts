import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { inspectPage } from "../web/platform/inspect.js";

const mock = vi.hoisted(() => {
  const events = new Set<(message: any) => void>(), failures = new Set<(error: Error) => void>();
  const browser = {
    executable: "/approved/chrome", pid: 101, healthy: true, send: vi.fn(), close: vi.fn(async () => {}),
    onEvent: (listener: (message: any) => void) => { events.add(listener); return () => events.delete(listener); },
    onFailure: (listener: (error: Error) => void) => { failures.add(listener); return () => failures.delete(listener); },
  };
  const pool = { acquire: vi.fn(async () => browser), release: vi.fn(), discard: vi.fn(async () => {}) };
  return { events, failures, browser, pool };
});
vi.mock("node:fs", () => ({ existsSync: () => true }));
vi.mock("../web/platform/inspection-browser.js", () => ({ inspectionBrowserPool: mock.pool }));

beforeEach(() => {
  vi.useFakeTimers(); vi.clearAllMocks(); mock.events.clear(); mock.failures.clear();
  let context = 0, target = 0;
  mock.browser.send.mockImplementation(async (method: string, params: Record<string, any> = {}, sessionId?: string) => {
    if (method === "Target.createBrowserContext") return { browserContextId: `context-${++context}` };
    if (method === "Target.createTarget") return { targetId: `target-${++target}` };
    if (method === "Target.attachToTarget") return { sessionId: `session-${params.targetId}` };
    if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "frame-1" } } };
    if (method === "Page.navigate") {
      for (const listener of mock.events) listener({ sessionId, method: "Page.loadEventFired", params: {} });
      return {};
    }
    if (method === "Page.captureScreenshot") return { data: Buffer.from("fixture-png").toString("base64") };
    if (method === "Runtime.evaluate") {
      const expression = String(params.expression);
      return { result: { value: expression === "document.title" ? "Fixture" : expression.includes("horizontalOverflow") ? { scrollWidth: 320, viewportWidth: 320, horizontalOverflow: false } : true } };
    }
    return {};
  });
});
afterEach(() => vi.useRealTimers());

describe("inspection job boundaries", () => {
  it("disposes each actual context before the next FIFO job creates another", async () => {
    const first = inspectPage("http://fixture.test/first", 320, 200);
    const second = inspectPage("http://fixture.test/second", 320, 200);
    await vi.advanceTimersByTimeAsync(2000);
    const results = await Promise.all([first, second]);
    expect(results.map(item => item.title)).toEqual(["Fixture", "Fixture"]);
    const contexts = mock.browser.send.mock.calls.filter(args => ["Target.createBrowserContext", "Target.disposeBrowserContext"].includes(args[0]));
    expect(contexts.map(args => args[0])).toEqual(["Target.createBrowserContext", "Target.disposeBrowserContext", "Target.createBrowserContext", "Target.disposeBrowserContext"]);
    expect(contexts[1][1]).toEqual({ browserContextId: "context-1" });
    expect(contexts[3][1]).toEqual({ browserContextId: "context-2" });
    expect(mock.pool.release).toHaveBeenCalledTimes(2); expect(mock.pool.discard).not.toHaveBeenCalled();
    expect(mock.events.size).toBe(0); expect(mock.failures.size).toBe(0); expect(vi.getTimerCount()).toBe(0);
    expect(results[0].layout).toEqual({ scrollWidth: 320, viewportWidth: 320, horizontalOverflow: false });
  });

  it("isolates actual and reference in distinct contexts and disposes both", async () => {
    const inspection = inspectPage("http://fixture.test/actual", 320, 200, [], 30000, {
      reference: { url: "http://burt-design.invalid/reference.html", load: () => null },
    });
    await vi.advanceTimersByTimeAsync(2000); await inspection;
    const creates = mock.browser.send.mock.calls.filter(args => args[0] === "Target.createTarget");
    expect(creates.map(args => args[1].browserContextId)).toEqual(["context-1", "context-2"]);
    const disposals = mock.browser.send.mock.calls.filter(args => args[0] === "Target.disposeBrowserContext");
    expect(disposals.map(args => args[1].browserContextId)).toEqual(["context-1", "context-2"]);
    expect(mock.pool.release).toHaveBeenCalledTimes(1); expect(mock.events.size).toBe(0);
  });

  it("cancels an active navigation by discarding the process before later work", async () => {
    const controller = new AbortController();
    const implementation = mock.browser.send.getMockImplementation()!;
    mock.browser.send.mockImplementation(async (...args: any[]) => {
      if (args[0] === "Page.navigate" && String(args[1].url).includes("/hang")) return {};
      return implementation(...args);
    });
    const first = inspectPage("http://fixture.test/hang", 320, 200, [], 30000, { signal: controller.signal });
    const canceled = expect(first).rejects.toMatchObject({ code: "INSPECTION_ABORTED" });
    await vi.advanceTimersByTimeAsync(1);
    const next = inspectPage("http://fixture.test/recovered", 320, 200);
    controller.abort(); await canceled;
    expect(mock.pool.discard).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000); await next;
    expect(mock.pool.release).toHaveBeenCalledTimes(1); expect(mock.events.size).toBe(0);
  });

  it("rejects blocked initial URLs before opening the shared browser", async () => {
    await expect(inspectPage("file:///private/blocked.html", 320, 200, [], 30000, { actualRequestAllowed: () => false })).rejects.toMatchObject({ code: "INSPECTION_REQUEST_BLOCKED" });
    expect(mock.pool.acquire).not.toHaveBeenCalled();
  });

  it("checks redirected requests independently and closes newly attached popup targets", async () => {
    const allowed = vi.fn((url: string, method: string) => url.startsWith("http://fixture.test/") && method === "GET");
    const inspection = inspectPage("http://fixture.test/actual", 320, 200, [], 30000, { actualRequestAllowed: allowed });
    await vi.advanceTimersByTimeAsync(1);
    const emit = (message: any) => { for (const listener of mock.events) listener(message); };
    emit({ sessionId: "session-target-1", method: "Fetch.requestPaused", params: { requestId: "allowed", request: { url: "http://fixture.test/image.png", method: "GET" } } });
    emit({ sessionId: "session-target-1", method: "Fetch.requestPaused", params: { requestId: "redirect", redirectedRequestId: "allowed", request: { url: "https://blocked.test/sink", method: "GET" } } });
    emit({ sessionId: "session-target-1", method: "Fetch.requestPaused", params: { requestId: "write", request: { url: "http://fixture.test/mutate", method: "POST" } } });
    emit({ method: "Target.attachedToTarget", params: { sessionId: "popup-session", waitingForDebugger: true, targetInfo: { targetId: "popup", browserContextId: "context-1", type: "page", url: "https://blocked.test/popup" } } });
    await vi.advanceTimersByTimeAsync(1000); const result = await inspection;
    expect(mock.browser.send).toHaveBeenCalledWith("Fetch.continueRequest", { requestId: "allowed" }, "session-target-1", expect.any(Number), expect.any(AbortSignal));
    for (const requestId of ["redirect", "write"]) expect(mock.browser.send).toHaveBeenCalledWith("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }, "session-target-1", expect.any(Number), expect.any(AbortSignal));
    expect(mock.browser.send).toHaveBeenCalledWith("Target.closeTarget", { targetId: "popup" }, undefined, expect.any(Number), expect.any(AbortSignal));
    expect(result.failed.some(item => item.url === "https://blocked.test/popup")).toBe(true);
    expect(mock.browser.send.mock.calls.some(args => args[0] === "Runtime.runIfWaitingForDebugger" && args[2] === "popup-session")).toBe(false);
    expect(mock.browser.send).toHaveBeenCalledWith("Target.setAutoAttach", { autoAttach: false, waitForDebuggerOnStart: false, flatten: true }, undefined, 5000);
  });

  it("resumes the exact auto-attached actual and reference sessions after their policies are ready", async () => {
    const implementation = mock.browser.send.getMockImplementation()!;
    const paused = new Set<string>();
    const emit = (message: any) => { for (const listener of mock.events) listener(message); };
    const attach = (targetId: string, browserContextId: string) => {
      const sessionId = `auto-${targetId}`;
      paused.add(sessionId);
      emit({ method: "Target.attachedToTarget", params: { sessionId, waitingForDebugger: true, targetInfo: { targetId, browserContextId, type: "page", url: "about:blank" } } });
    };
    let autoAttach = false;
    mock.browser.send.mockImplementation(async (...args: any[]) => {
      const [method, params = {}, sessionId] = args;
      if (method === "Target.setAutoAttach" && !sessionId && params.autoAttach) {
        autoAttach = true; attach("target-1", "context-1");
      }
      if (method === "Runtime.runIfWaitingForDebugger") paused.delete(sessionId);
      if (method === "Page.navigate" && paused.has(`auto-${String(sessionId).replace("session-", "")}`)) throw new Error("Unresumed auto-attached session blocks navigation");
      const value = await implementation(...args);
      // The event can arrive before Target.createTarget returns its target id.
      if (method === "Target.createTarget" && autoAttach) attach(value.targetId, params.browserContextId);
      return value;
    });
    const inspection = inspectPage("http://fixture.test/actual", 320, 200, [], 30000, {
      actualRequestAllowed: () => true,
      reference: { url: "http://burt-design.invalid/reference.html", load: () => null },
    });
    await vi.advanceTimersByTimeAsync(2000);
    await expect(inspection).resolves.toMatchObject({ title: "Fixture" });
    expect(paused.size).toBe(0);
    const calls = mock.browser.send.mock.calls;
    for (const target of ["target-1", "target-2"]) {
      const policyIndex = calls.findIndex(args => args[0] === "Fetch.enable" && args[2] === `session-${target}`);
      const resumeIndex = calls.findIndex(args => args[0] === "Runtime.runIfWaitingForDebugger" && args[2] === `auto-${target}`);
      const navigationIndex = calls.findIndex(args => args[0] === "Page.navigate" && args[2] === `session-${target}`);
      expect(policyIndex).toBeGreaterThanOrEqual(0);
      expect(resumeIndex).toBeGreaterThan(policyIndex);
      expect(navigationIndex).toBeGreaterThan(resumeIndex);
    }
    expect(mock.pool.discard).not.toHaveBeenCalled();
  });

  it.each(["actual", "design reference"] as const)("labels %s navigation failures without including the private URL", async label => {
    const implementation = mock.browser.send.getMockImplementation()!;
    const targetURL = "http://fixture.test/actual?nonce=private-nonce";
    const designURL = "http://burt-design.invalid/reference.html?nonce=private-design-nonce";
    mock.browser.send.mockImplementation(async (...args: any[]) => {
      if (args[0] === "Page.navigate" && args[1].url === (label === "actual" ? targetURL : designURL)) {
        throw new Error(`DevTools command timed out: Page.navigate ${args[1].url}`);
      }
      return implementation(...args);
    });
    const inspection = inspectPage(targetURL, 320, 200, [], 30000, {
      actualRequestAllowed: () => true,
      reference: { url: designURL, load: () => null },
    });
    const rejected = inspection.catch(error => error as Error);
    await vi.advanceTimersByTimeAsync(2000);
    const error = await rejected;
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain(`${label} navigation failed: DevTools command timed out: Page.navigate`);
    expect((error as Error).message).not.toContain("nonce=");
    expect(mock.pool.discard).toHaveBeenCalledTimes(1);
  });
});
