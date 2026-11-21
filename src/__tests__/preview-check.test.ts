import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolUseContext } from "../core/tool.js";
import { PlatformStore } from "../web/platform/store.js";
import { encodePng } from "../web/platform/png.js";
import { previewCheckTool } from "../web/platform/preview-check.js";
import { readPreviewPNG } from "../web/platform/preview-files.js";
import { inspectPreview } from "../web/platform/preview.js";
import { webFingerprint } from "../web/platform/auto-preview.js";

vi.mock("../web/platform/preview.js", () => ({ inspectPreview: vi.fn() }));
vi.mock("../web/platform/auto-preview.js", () => ({ webFingerprint: vi.fn() }));
let root: string, store: PlatformStore, runId: string, context: ToolUseContext;
const fingerprint = "a".repeat(64);
const png = encodePng({ width: 1, height: 1, data: new Uint8Array([255, 255, 255, 255]) });
const shot = `data:image/png;base64,${png.toString("base64")}`;
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "burt-preview-tool-")); store = await PlatformStore.open(join(root, "data"));
  runId = store.createRun("task", "Preview fixture", "test").id;
  writeFileSync(join(root, "index.html"), "<!doctype html><button>fixture</button>");
  context = { cwd: root, abortSignal: new AbortController().signal, getTools: () => [], getMessages: () => [], sessionData: new Map() };
  vi.mocked(webFingerprint).mockReset().mockResolvedValue(fingerprint);
  vi.mocked(inspectPreview).mockReset().mockResolvedValue({ shot, console: [], counts: { error: 0, warning: 0, log: 0 }, failed: [], compare: null, designError: null, layout: { horizontalOverflow: false, scrollWidth: 1440, viewportWidth: 1440 } } as any);
});
afterEach(() => { store.close(); rmSync(root, { recursive: true, force: true }); });

it("checks all default sizes, records PNG artifacts, and keeps images out of model context", async () => {
  const events: any[] = [], results: any[] = [];
  const tool = previewCheckTool({ store, runId, agentId: "burt", workspace: root, emit: event => events.push(event), onResult: result => { results.push(result); } });
  expect(tool.isReadOnly()).toBe(true);
  const { data } = await tool.call({ path: "index.html" }, context) as { data: any };
  expect(vi.mocked(inspectPreview).mock.calls.map(call => call.slice(2, 4))).toEqual([[1440, 900], [768, 1024], [390, 844]]);
  expect(events).toHaveLength(1); expect(events[0].type).toBe("preview_check");
  expect(data).toMatchObject({ source: "path", path: "index.html", fingerprint, serious: false, blocked: false });
  expect(data.sizes).toHaveLength(3); expect(data.summary).toContain("no design comparison");
  expect(readPreviewPNG(store.dataDir, runId, data.id, "desktop.png")).toEqual(png);
  expect(tool.formatResult(data, "test")).not.toContain("data:image");
  expect(tool.formatResult(data, "test")).not.toContain("/preview/");
  expect(results).toEqual([data]);
});

it("returns serious numeric differences and records failures without reporting an unavailable check as green", async () => {
  vi.mocked(inspectPreview).mockResolvedValueOnce({ shot, console: [{ level: "error", text: "fixture error" }], counts: { error: 1 }, failed: [], compare: { mismatch: 0.02, regions: [{ x: 1, y: 2, w: 3, h: 4, ratio: 1, element: { selector: "#button" }, styleDifferences: [{ property: "color", expected: "blue", actual: "red" }] }], styles: null, designShot: shot, diff: shot }, designError: null } as any)
    .mockRejectedValueOnce(new Error("Chrome unavailable"));
  const tool = previewCheckTool({ store, runId, agentId: "burt", workspace: root, emit() {} });
  const { data } = await tool.call({ path: "index.html", design: "design.html" }, context) as { data: any };
  expect(data).toMatchObject({ serious: true, blocked: true, design: "design.html" });
  expect(data.sizes[0].regions[0].differences[0]).toEqual({ property: "color", expected: "blue", actual: "red" });
  expect(data.sizes[1].error).toBe("Chrome unavailable");
  expect(data.sizes[2].shot).toMatch(/phone\.png$/);
});

it("blocks changed source fingerprints and sandbox-denied URL targets", async () => {
  vi.mocked(webFingerprint).mockResolvedValueOnce(fingerprint).mockResolvedValueOnce("b".repeat(64));
  const tool = previewCheckTool({ store, runId, agentId: "burt", workspace: root, emit() {} });
  const result = await tool.call({ path: "index.html" }, context) as { data: any };
  expect(result.data.blocked).toBe(true); expect(result.data.fingerprint).toBeUndefined();
  expect(result.data.summary).toContain("changed during inspection");
  vi.mocked(inspectPreview).mockClear();
  const denied = await tool.call({ url: "https://not-allowed.invalid/" }, context) as { data: any };
  expect(denied.data.blocked).toBe(true); expect(denied.data.summary).toContain("sandbox");
  expect(inspectPreview).not.toHaveBeenCalled();
});
