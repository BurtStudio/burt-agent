/** Headless Chrome inspection and isolated, static design rendering over CDP. */
import { existsSync } from "node:fs";
import { inspectionQueue, type InspectionQueueOptions } from "./inspection-queue.js";
import { inspectionBrowserPool, type InspectionBrowser } from "./inspection-browser.js";
import { delimiter, join } from "node:path";

export interface ConsoleEntry { level: "error" | "warning" | "log" | "info" | "debug"; text: string; source?: string }
export interface ElementInfo { x: number; y: number; tag: string; selector: string; text: string; rect: { x: number; y: number; w: number; h: number }; styles: Record<string, string> }
export interface DesignResource { body: Buffer; mime: string }
export interface DesignPage { url: string; load: (url: string) => DesignResource | null; raster?: boolean; originalPng?: Buffer }
export type Pt = { x: number; y: number };
type FailedRequest = { url: string; status: number | string };
export interface PageInspection {
  png: Buffer; console: ConsoleEntry[]; failed: FailedRequest[]; elements: ElementInfo[]; title: string; ms: number;
  reference?: { png: Buffer; elements: ElementInfo[]; console: ConsoleEntry[]; failed: FailedRequest[] };
  /** Explicitly reports bounded sampling; missing elements are joined by x/y, never index. */
  sampling?: { points: Pt[]; limit: number; elementLimit?: number; truncated: boolean };
  layout?: { scrollWidth: number; viewportWidth: number; horizontalOverflow: boolean };
}
export interface InspectOptions extends InspectionQueueOptions {
  reference?: DesignPage;
  referencePoints?: (actual: Buffer, design: Buffer) => Pt[];
  allElements?: boolean;
  /** Optional tool policy; each actual-page request (including redirects) is checked. */
  actualRequestAllowed?: (url: string, method: string) => boolean;
}

const CANDIDATES = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
];
const PATH_NAMES = ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge"];
export function findChrome(): string | null {
  const env = process.env.BURT_CHROME;
  if (env) return existsSync(env) ? env : null;
  for (const candidate of CANDIDATES) if (existsSync(candidate)) return candidate;
  for (const dir of (process.env.PATH ?? "").split(delimiter)) for (const name of PATH_NAMES) if (dir && existsSync(join(dir, name))) return join(dir, name);
  return null;
}

const STYLE_KEYS = ["font-family", "font-size", "font-weight", "line-height", "color", "background-color", "padding", "margin", "border-radius", "border", "gap", "width", "height"];
const MAX_POINTS = 1000;
const MAX_ELEMENT_POINTS = 500;
const MAX_RESOURCE_BYTES = 20 * 1024 * 1024;
const DESIGN_CSP = "default-src 'none'; script-src 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'none'; frame-src 'none'; child-src 'none'; object-src 'none'; media-src 'none'; form-action 'none'; base-uri 'none'; sandbox allow-same-origin";

const ELEMENTS_JS = (points: Pt[]) => `(() => {
  const keys = ${JSON.stringify(STYLE_KEYS)};
  const sel = (el) => { const parts = []; for (let e = el; e && e.nodeType === 1 && parts.length < 4; e = e.parentElement) {
    let s = e.tagName.toLowerCase(); if (e.id) { parts.unshift(s + "#" + CSS.escape(e.id)); break; }
    const cls = [...e.classList].slice(0, 2); if (cls.length) s += "." + cls.map(x => CSS.escape(x)).join("."); parts.unshift(s); } return parts.join(" > "); };
  return ${JSON.stringify(points)}.map((p) => { const el = document.elementFromPoint(p.x, p.y); if (!el) return null;
    const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); const styles = {};
    for (const key of keys) styles[key] = cs.getPropertyValue(key);
    return { x: p.x, y: p.y, tag: el.tagName.toLowerCase(), selector: sel(el), text: (el.innerText || el.getAttribute("aria-label") || "").trim().slice(0, 80),
      rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }, styles }; }).filter(Boolean);
})()`;

// Points come from visible, viewport-clipped boxes. The topmost element at each
// point must belong to that box, so completely occluded boxes add no samples.
const VISIBLE_POINTS_JS = `(() => {
  const points = [], seen = new Set(); let truncated = false, scanned = 0;
  for (const el of document.querySelectorAll("body *")) {
    if (++scanned > 20000) { truncated = true; break; }
    if (["SCRIPT", "STYLE", "LINK", "META", "TEMPLATE", "NOSCRIPT"].includes(el.tagName)) continue;
    const r = el.getBoundingClientRect(), cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility !== "visible" || Number(cs.opacity) === 0 || !r.width || !r.height) continue;
    const left = Math.max(0, r.left), top = Math.max(0, r.top), right = Math.min(innerWidth, r.right), bottom = Math.min(innerHeight, r.bottom);
    if (right <= left || bottom <= top) continue;
    const x = Math.max(0, Math.min(innerWidth - 1, Math.round((left + right) / 2)));
    const y = Math.max(0, Math.min(innerHeight - 1, Math.round((top + bottom) / 2)));
    const hit = document.elementFromPoint(x, y); if (!hit || !el.contains(hit)) continue;
    const key = x + "," + y; if (seen.has(key)) continue; seen.add(key);
    if (points.length < ${MAX_ELEMENT_POINTS}) points.push({x, y}); else truncated = true;
  }
  return { points, truncated };
})()`;

// Runtime.evaluate is controlled inspector code. The reference document itself
// is served with script-src 'none'; it never supplies executable code here.
const READY_JS = `(async () => {
  if (!document.fonts) return true;
  let timer;
  try { await Promise.race([document.fonts.ready, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Timed out waiting for page fonts")), 5000); })]); }
  finally { clearTimeout(timer); }
  return true;
})()`;

const RASTER_JS = `(async () => {
  const image = document.getElementById("design-image");
  if (!(image instanceof HTMLImageElement)) throw new Error("The design image wrapper is missing #design-image");
  if (!image.complete) {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { cleanup(); reject(new Error("The design image did not load in time")); }, 5000);
      const cleanup = () => { clearTimeout(timer); image.removeEventListener("load", done); image.removeEventListener("error", fail); };
      const done = () => { cleanup(); resolve(); }, fail = () => { cleanup(); reject(new Error("The design image could not be decoded")); };
      image.addEventListener("load", done); image.addEventListener("error", fail);
    });
  }
  const width = image.naturalWidth, height = image.naturalHeight;
  if (!width || !height) throw new Error("The design image could not be decoded");
  if (width > 8192 || height > 8192 || width * height > 16000000) throw new Error("The design image exceeds 8192 pixels per edge or 16 million pixels");
  const canvas = document.createElement("canvas"); canvas.width = width; canvas.height = height;
  const context = canvas.getContext("2d"); if (!context) throw new Error("Canvas image conversion is unavailable");
  context.drawImage(image, 0, 0);
  return { png: canvas.toDataURL("image/png").slice("data:image/png;base64,".length), width, height };
})()`;

export const inspectorBusy = () => inspectionQueue.running;
type Cdp = (method: string, params?: Record<string, unknown>) => Promise<any>;
interface Target { send: Cdp; targetId: string; sessionId: string; loaded: Promise<void>; console: ConsoleEntry[]; failed: FailedRequest[]; frameId: string }

function normalizedPoints(points: Pt[], width: number, height: number, limit: number): { points: Pt[]; truncated: boolean } {
  const result: Pt[] = [], seen = new Set<string>();
  let truncated = false;
  for (const point of points) {
    if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) continue;
    const x = Math.max(0, Math.min(width - 1, Math.round(point.x))), y = Math.max(0, Math.min(height - 1, Math.round(point.y)));
    const key = `${x},${y}`; if (seen.has(key)) continue; seen.add(key);
    if (result.length < limit) result.push({ x, y }); else truncated = true;
  }
  return { points: result, truncated };
}

/** Existing arguments stay unchanged; options adds static design comparison. */
export async function inspectPage(url: string, width: number, height: number, points: Pt[] | ((png: Buffer) => Pt[]) = [], timeoutMs = 30_000, options: InspectOptions = {}): Promise<PageInspection> {
  if (options.actualRequestAllowed) {
    let permitted = false;
    try { permitted = options.actualRequestAllowed(url, "GET") === true; } catch { /* fail closed */ }
    if (!permitted) throw Object.assign(new Error("Inspection target is blocked by the request policy"), { code: "INSPECTION_REQUEST_BLOCKED" });
  }
  const chrome = findChrome();
  if (!chrome) throw Object.assign(new Error("No Chrome or Chromium found on this machine. Install one, or set BURT_CHROME to its path."), { code: "NO_CHROME" });
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > 8192 || height > 8192 || width * height > 16000000) throw new Error("Invalid inspection dimensions");
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1000 || timeoutMs > 300_000) throw new Error("Invalid inspection timeout");
  if (options.reference) {
    const referenceUrl = new URL(options.reference.url);
    if (!["http:", "https:"].includes(referenceUrl.protocol) || referenceUrl.username || referenceUrl.password || referenceUrl.hash) throw new Error("The design URL must be an HTTP(S) resource URL without credentials or a fragment");
  }
  // Both manual API requests and agent tools enter this same FIFO. The chosen
  // binary is fixed at admission; execution timeout deliberately excludes wait.
  return inspectionQueue.enqueue(signal => inspectQueued(chrome, url, width, height, points, timeoutMs, { ...options, signal }), options);
}

async function inspectQueued(chrome: string, url: string, width: number, height: number, points: Pt[] | ((png: Buffer) => Pt[]), timeoutMs: number, options: InspectOptions): Promise<PageInspection> {
  const started = Date.now(), expires = started + timeoutMs;
  const lifetime = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, lifetime.signal]) : lifetime.signal;
  const contexts: string[] = [];
  let browser: InspectionBrowser | undefined;
  let removeEvents = () => {}, removeFailure = () => {};
  let successful = false, guardedTargets = false;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let fatal: Error | null = null;
  let abortInspection: (error: Error) => void = () => {};
  const aborted = new Promise<never>((_, reject) => { abortInspection = reject; });
  void aborted.catch(() => {});
  const rejectAll = (error: Error) => {
    if (!fatal) { fatal = error; abortInspection(error); }
  };
  const remaining = () => Math.max(1, expires - Date.now());
  const within = <T>(promise: Promise<T>, label: string, budget = remaining()) => new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(label)), Math.min(remaining(), budget));
    Promise.race([promise, aborted]).then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
  });
  const onAbort = () => rejectAll(signal.reason instanceof Error ? signal.reason : Object.assign(new Error("Inspection was canceled"), { code: "INSPECTION_ABORTED" }));
  signal.addEventListener("abort", onAbort, { once: true });
  if (signal.aborted) onAbort();
  deadline = setTimeout(() => lifetime.abort(Object.assign(new Error("Inspection timed out"), { code: "INSPECTION_TIMEOUT" })), timeoutMs);
  try {
    signal.throwIfAborted();
    browser = await inspectionBrowserPool.acquire(chrome, signal);
    signal.throwIfAborted();
    removeFailure = browser.onFailure(rejectAll);
    const listeners: ((message: any) => void)[] = [];
    removeEvents = browser.onEvent(message => { for (const listener of listeners) listener(message); });
    const send = (method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<any> => {
      if (fatal || Date.now() >= expires) return Promise.reject(fatal ?? Object.assign(new Error("Inspection timed out"), { code: "INSPECTION_TIMEOUT" }));
      return browser!.send(method, params, sessionId, Math.min(remaining(), 12000), signal);
    };
    // Browser-level auto-attachment can pause a target through a different
    // session than our manual attachment. Resume every explicit root session
    // only after that root's request interception is configured.
    const rootTargetIds = new Set<string>(), readyRootTargets = new Set<string>();
    const attachedRootSessions = new Map<string, Set<string>>();
    async function resumeRootSessions(targetId: string): Promise<void> {
      const sessions = attachedRootSessions.get(targetId);
      attachedRootSessions.delete(targetId);
      if (sessions) await Promise.all([...sessions].map(sessionId => send("Runtime.runIfWaitingForDebugger", {}, sessionId)));
    }
    async function context(): Promise<string> {
      const { browserContextId } = await send("Target.createBrowserContext", { disposeOnDetach: true });
      contexts.push(browserContextId);
      return browserContextId;
    }
    async function target(browserContextId?: string): Promise<Target> {
      const { targetId } = await send("Target.createTarget", { url: "about:blank", ...(browserContextId ? { browserContextId } : {}) });
      rootTargetIds.add(targetId);
      const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
      const s: Cdp = (method, params = {}) => send(method, params, sessionId);
      const consoleOut: ConsoleEntry[] = [], failed: FailedRequest[] = [], requestUrls = new Map<string, string>();
      let onLoaded: () => void = () => {};
      const loaded = new Promise<void>(resolve => { onLoaded = resolve; });
      const push = (entry: ConsoleEntry) => { if (consoleOut.length < 200) consoleOut.push({ ...entry, text: entry.text.slice(0, 1000) }); };
      listeners.push(message => {
        if (message.sessionId !== sessionId) return;
        const p = message.params;
        if (message.method === "Page.loadEventFired") onLoaded();
        else if (message.method === "Runtime.consoleAPICalled") {
          const level = p.type === "error" || p.type === "assert" ? "error" : p.type === "warning" ? "warning" : p.type === "debug" ? "debug" : p.type === "info" ? "info" : "log";
          const text = p.args.map((arg: any) => arg.value !== undefined ? typeof arg.value === "string" ? arg.value : JSON.stringify(arg.value) : arg.description ?? arg.type).join(" ");
          const frame = p.stackTrace?.callFrames?.[0];
          push({ level, text, source: frame ? `${frame.url}:${frame.lineNumber + 1}` : undefined });
        } else if (message.method === "Runtime.exceptionThrown") {
          const details = p.exceptionDetails;
          push({ level: "error", text: details.exception?.description ?? details.text, source: details.url ? `${details.url}:${details.lineNumber + 1}` : undefined });
        } else if (message.method === "Log.entryAdded" && p.entry.source !== "console-api") {
          const entry = p.entry;
          push({ level: entry.level === "verbose" ? "debug" : entry.level, text: entry.text, source: entry.url });
        } else if (message.method === "Network.requestWillBeSent") requestUrls.set(p.requestId, p.request.url);
        else if (message.method === "Network.responseReceived" && p.response.status >= 400 && failed.length < 50) failed.push({ url: p.response.url, status: p.response.status });
        else if (message.method === "Network.loadingFailed" && !p.canceled && failed.length < 50) failed.push({ url: requestUrls.get(p.requestId) ?? "", status: p.errorText });
      });
      await Promise.all([s("Page.enable"), s("Runtime.enable"), s("Log.enable"), s("Network.enable")]);
      // Compare CSS coordinates one-to-one even when a design declares a fixed
      // mobile viewport width. Width-based media queries still use this viewport.
      await s("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
      const { frameTree } = await s("Page.getFrameTree");
      return { send: s, targetId, sessionId, loaded, console: consoleOut, failed, frameId: frameTree.frame.id };
    }
    async function evaluate(page: Target, expression: string): Promise<any> {
      const response = await page.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
      if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description ?? response.exceptionDetails.text ?? "Page inspection failed");
      return response.result?.value;
    }
    async function navigate(page: Target, destination: string, label: "actual" | "design reference"): Promise<void> {
      try {
        if (options.actualRequestAllowed) {
          readyRootTargets.add(page.targetId);
          await resumeRootSessions(page.targetId);
          // Also covers the manual session when it did not emit an attachment
          // event through the browser-level listener.
          await page.send("Runtime.runIfWaitingForDebugger");
        }
        const navigation = await page.send("Page.navigate", { url: destination });
        if (navigation.errorText) throw new Error(`Could not open the inspection page: ${navigation.errorText}`);
        await within(page.loaded, "The inspection page did not finish loading");
        await within(new Promise(resolve => setTimeout(resolve, 600)), "The inspection page did not settle");
        await evaluate(page, READY_JS);
      } catch (error) {
        const detail = error instanceof Error ? error.message.replaceAll(destination, "[inspection URL]") : "Unknown navigation error";
        const code = (error as { code?: unknown })?.code;
        throw Object.assign(new Error(`${label} navigation failed: ${detail}`), typeof code === "string" ? { code } : {});
      }
    }
    async function screenshot(page: Target): Promise<Buffer> {
      const response = await page.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
      return Buffer.from(response.data, "base64");
    }
    const actualContext = await context();
    const actual = await target(actualContext);
    const actualHandlers = new Set<Promise<void>>();
    if (options.actualRequestAllowed) {
      const allowed = options.actualRequestAllowed;
      const track = (work: Promise<void>) => {
        const handled = work.catch(error => rejectAll(error instanceof Error ? error : new Error(String(error))));
        actualHandlers.add(handled); void handled.finally(() => actualHandlers.delete(handled));
      };
      listeners.push(message => {
        if (message.sessionId === actual.sessionId && message.method === "Fetch.requestPaused") {
          const p = message.params;
          track((async () => {
            const requestUrl = String(p.request?.url ?? ""), method = String(p.request?.method ?? "GET");
            let permitted = false;
            try { permitted = allowed(requestUrl, method) === true; } catch { /* policy failures deny the request */ }
            if (!permitted && actual.failed.length < 50) actual.failed.push({ url: requestUrl, status: `Blocked by inspection request policy (${method})` });
            await actual.send(permitted ? "Fetch.continueRequest" : "Fetch.failRequest", {
              requestId: p.requestId, ...(permitted ? {} : { errorReason: "BlockedByClient" }),
            });
          })());
        }
        if (message.method === "Target.attachedToTarget") {
          const info = message.params.targetInfo, attachedSessionId = message.params.sessionId;
          if (rootTargetIds.has(info.targetId) || contexts.includes(info.browserContextId)) {
            let sessions = attachedRootSessions.get(info.targetId);
            if (!sessions) attachedRootSessions.set(info.targetId, sessions = new Set());
            sessions.add(attachedSessionId);
          }
          if (rootTargetIds.has(info.targetId)) {
            if (readyRootTargets.has(info.targetId)) track(resumeRootSessions(info.targetId));
            return;
          }
          // A restricted static inspection cannot create another browsing or
          // worker execution surface. Auto-attachment pauses child targets;
          // close them instead of resuming unguarded network-capable code.
          if (info.browserContextId === actualContext || message.sessionId === actual.sessionId) {
            attachedRootSessions.delete(info.targetId);
            if (actual.failed.length < 50) actual.failed.push({ url: String(info.url ?? ""), status: `Blocked inspection child target (${info.type})` });
            track(send("Target.closeTarget", { targetId: info.targetId }).then(() => {}));
          }
        }
      });
      await actual.send("Network.setCacheDisabled", { cacheDisabled: true });
      await actual.send("Network.setBypassServiceWorker", { bypass: true });
      await actual.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] });
      await actual.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
      // Browser-level page attachment covers popups as well as same-page child
      // targets; reference targets in the other context are resumed by target().
      await send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true, filter: [{ type: "page" }, { exclude: true }] });
      guardedTargets = true;
    }
    await navigate(actual, url, "actual");
    await Promise.all([...actualHandlers]);
    const title = String(await evaluate(actual, "document.title") ?? "").slice(0, 200);
    let reference: Target | undefined, referencePng: Buffer | undefined;
    if (options.reference) {
      const design = options.reference;
      reference = await target(await context());
      const ref = reference;
      await ref.send("Network.setCacheDisabled", { cacheDisabled: true });
      await ref.send("Network.setBypassServiceWorker", { bypass: true });
      let firstDocument = true;
      const handlers = new Set<Promise<void>>();
      const handleRequest = async (params: any): Promise<void> => {
        const deny = () => ref.send("Fetch.failRequest", { requestId: params.requestId, errorReason: "BlockedByClient" });
        const requestUrl = params.request?.url ?? "";
        if (params.request?.method !== "GET" || params.resourceType === "Script") { await deny(); return; }
        if (params.resourceType === "Document") {
          if (!firstDocument || requestUrl !== design.url || params.frameId !== ref.frameId) { await deny(); return; }
          firstDocument = false;
        } else if (!["Stylesheet", "Image", "Font", "Other"].includes(params.resourceType)) { await deny(); return; }
        // No request is ever continued to the network. The callback is the sole
        // resource authority and must enforce its realpath/allowlist boundary.
        const resource = design.load(requestUrl);
        if (resource && Buffer.isBuffer(resource.body) && resource.body.length > MAX_RESOURCE_BYTES) throw new Error("The design resource is larger than 20 MB");
        if (!resource || !Buffer.isBuffer(resource.body) || /[\r\n]/.test(resource.mime)) { await deny(); return; }
        const mime = resource.mime.split(";", 1)[0].trim().toLowerCase();
        const permitted = params.resourceType === "Document" ? mime === "text/html"
          : params.resourceType === "Stylesheet" ? mime === "text/css"
          : params.resourceType === "Font" ? /^(font\/(woff2?|ttf|otf)|application\/(font-woff|vnd\.ms-fontobject|x-font-ttf|x-font-opentype))$/.test(mime)
          : /^image\/(png|jpeg|webp|gif|svg\+xml|x-icon|vnd\.microsoft\.icon)$/.test(mime);
        if (!permitted) { await deny(); return; }
        await ref.send("Fetch.fulfillRequest", {
          requestId: params.requestId, responseCode: 200,
          responseHeaders: [
            { name: "Content-Type", value: resource.mime }, { name: "Cache-Control", value: "no-store" },
            { name: "X-Content-Type-Options", value: "nosniff" }, { name: "Referrer-Policy", value: "no-referrer" },
            { name: "Content-Security-Policy", value: DESIGN_CSP },
          ], body: resource.body.toString("base64"),
        });
      };
      listeners.push(message => {
        if (message.sessionId !== ref.sessionId || message.method !== "Fetch.requestPaused") return;
        const promise = handleRequest(message.params).catch(error => {
          rejectAll(error instanceof Error ? error : new Error(String(error)));
          void ref.send("Fetch.failRequest", { requestId: message.params.requestId, errorReason: "BlockedByClient" }).catch(() => {});
        });
        handlers.add(promise); void promise.finally(() => handlers.delete(promise));
      });
      await ref.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] });
      await navigate(ref, design.url, "design reference");
      await Promise.all([...handlers]);
      if (design.raster) {
        if (design.originalPng) referencePng = design.originalPng;
        else {
          const decoded = await evaluate(ref, RASTER_JS);
          if (!decoded || typeof decoded.png !== "string" || decoded.width > 8192 || decoded.height > 8192 || decoded.width * decoded.height > 16000000) throw new Error("The design image could not be converted safely");
          referencePng = Buffer.from(decoded.png, "base64");
        }
      }
    }
    // Capture both HTML pages only after both have finished loading, minimizing
    // the interval between pixels and the corresponding computed-style reads.
    const [actualPng, capturedReference] = await Promise.all([screenshot(actual), reference && !options.reference?.raster ? screenshot(reference) : Promise.resolve(referencePng)]);
    referencePng = capturedReference;
    const requested = typeof points === "function" ? points(actualPng) : points;
    if (!Array.isArray(requested)) throw new Error("Inspection points must be an array");
    const extra = referencePng && options.referencePoints ? options.referencePoints(actualPng, referencePng) : [];
    if (!Array.isArray(extra)) throw new Error("Reference points must be an array");
    let visible: Pt[] = [], truncated = false;
    if (options.allElements) {
      const a = await evaluate(actual, VISIBLE_POINTS_JS);
      const b = reference ? await evaluate(reference, VISIBLE_POINTS_JS) : { points: [], truncated: false };
      const interleaved: Pt[] = [];
      for (let index = 0; index < Math.max(a.points.length, b.points.length); index++) {
        if (a.points[index]) interleaved.push(a.points[index]);
        if (b.points[index]) interleaved.push(b.points[index]);
      }
      const samples = normalizedPoints(interleaved, width, height, MAX_ELEMENT_POINTS);
      visible = samples.points; truncated = !!a.truncated || !!b.truncated || samples.truncated;
    }
    const samples = normalizedPoints([...requested, ...extra, ...visible], width, height, MAX_POINTS);
    truncated ||= samples.truncated;
    const elements: ElementInfo[] = samples.points.length ? await evaluate(actual, ELEMENTS_JS(samples.points)) : [];
    const referenceElements: ElementInfo[] = reference && samples.points.length ? await evaluate(reference, ELEMENTS_JS(samples.points)) : [];
    await Promise.all([...actualHandlers]);
    const layout = await evaluate(actual, `(() => { const viewportWidth = innerWidth, scrollWidth = Math.max(document.documentElement.scrollWidth, document.body?.scrollWidth || 0); return { scrollWidth, viewportWidth, horizontalOverflow: scrollWidth > viewportWidth + 1 }; })()`);
    if (fatal) throw fatal;
    signal.throwIfAborted();
    successful = true;
    return {
      png: actualPng, console: actual.console, failed: actual.failed, elements, title, ms: Date.now() - started, layout,
      ...(reference && referencePng ? { reference: { png: referencePng, elements: referenceElements, console: reference.console, failed: reference.failed } } : {}),
      sampling: { points: samples.points, limit: MAX_POINTS, ...(options.allElements ? { elementLimit: MAX_ELEMENT_POINTS } : {}), truncated },
    };
  } finally {
    if (deadline) clearTimeout(deadline);
    signal.removeEventListener("abort", onAbort);
    removeEvents(); removeFailure();
    // Dispose every per-job actual/reference context before releasing the FIFO.
    // On any unsuccessful job, stop the process as well; unfinished CDP work
    // cannot leak into the next inspection even if a command ignored abort.
    lifetime.abort(new Error("Inspection finished"));
    rejectAll(new Error("Inspection finished"));
    if (browser) {
      let cleanupError: unknown;
      if (successful && browser.healthy) {
        try {
          for (const browserContextId of contexts) await browser.send("Target.disposeBrowserContext", { browserContextId }, undefined, 5000);
          if (guardedTargets) await browser.send("Target.setAutoAttach", { autoAttach: false, waitForDebuggerOnStart: false, flatten: true }, undefined, 5000);
        } catch (error) { cleanupError = error; }
      }
      if (!successful || !browser.healthy || options.signal?.aborted || cleanupError) {
        await inspectionBrowserPool.discard(browser);
        if (cleanupError) throw cleanupError;
      } else inspectionBrowserPool.release(browser);
    }
  }
}
