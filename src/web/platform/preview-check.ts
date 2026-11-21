/** Agent-facing multi-size inspection. Images stay in run artifacts, never model messages. */
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { z } from "zod";
import { buildTool, type Tool } from "../../core/tool.js";
import type { PlatformStore, RunEvent } from "./store.js";
import { inspectPreview } from "./preview.js";
import { hostAllowed } from "./sandbox.js";
import { savePreviewPNG, servePreview } from "./preview-files.js";
import { webFingerprint } from "./auto-preview.js";
import { DEFAULT_PREVIEW_SIZES, type PreviewCheckSummary } from "./preview-check-types.js";

export interface PreviewSizeResult {
  name: string; width: number; height: number; mismatch: number | null; differences: number;
  consoleErrors: number; failedRequests: number; horizontalOverflow?: boolean;
  shot?: string; designShot?: string; diff?: string; error?: string;
  regions?: unknown[]; styles?: unknown[]; console?: unknown[]; failed?: unknown[];
}
export interface PreviewCheckResult extends PreviewCheckSummary { sizes: PreviewSizeResult[] }
export interface PreviewCheckParams {
  store: PlatformStore; runId: string; agentId: string; emit: (event: RunEvent) => void;
  workspace: string; onResult?: (summary: PreviewCheckSummary) => void | Promise<void>;
}
const sizeSchema = z.object({ width: z.number().int().min(200).max(2560), height: z.number().int().min(200).max(2560) });
const schema = z.object({
  url: z.string().max(2000).optional(), path: z.string().max(300).optional(), design: z.string().max(300).optional(),
  sizes: z.array(sizeSchema).min(1).max(6).optional(),
}).refine(input => !(input.url && input.path), "Choose a URL or a workspace HTML path, not both");

function safeURL(value: string): string {
  try { const url = new URL(value); return `${url.origin}${url.pathname}${url.hash}`; } catch { return value.slice(0, 300); }
}
const clipped = (text: string, limit = 350) => text.slice(0, limit);

export function previewCheckTool(params: PreviewCheckParams): Tool {
  const { store, runId, agentId, workspace, emit, onResult } = params;
  return buildTool({
    name: "preview_check", description: "Inspect the current task frontend at desktop, tablet and phone sizes",
    inputSchema: schema,
    prompt: () => "Read-only UI self-check. Use path for an HTML entry inside this task's current worktree; this static preview cannot build frameworks or run an app backend. Or inspect an explicit HTTP(S) url; URL results cannot prove that task worktree changes were tested. Optional design is a workspace HTML/PNG/JPG/WebP path. Default sizes are 1440x900, 768x1024, 390x844. Returns brief pixel/style differences, console errors and failed requests; screenshots are saved in the run, not in model context. Fix serious issues then call again after the final change. Network requests obey the sandbox policy.",
    isReadOnly: () => true, isConcurrencySafe: () => true,
    async call(input, context) {
      if (context.abortSignal.aborted) throw new Error("Run stopped");
      if (!store.getRun(runId) || !store.getAgent(agentId) || realpathSync(context.cwd) !== realpathSync(workspace)) throw new Error("Unknown preview source");
      const id = randomUUID(), source = input.path ? "path" : "url";
      const target = input.path || input.url || store.kvGet("preview_url") || "";
      const result: PreviewCheckResult = { id, source, target: source === "url" ? safeURL(target) : target, design: input.design ?? "", ...(input.path ? { path: input.path } : {}), sizes: [], serious: false, blocked: false, summary: "" };
      let local: Awaited<ReturnType<typeof servePreview>> | undefined;
      let before: string | undefined;
      try {
        before = await webFingerprint(workspace);
        let url = target;
        if (source === "path") { local = await servePreview(workspace, target); url = local.url; }
        else {
          const parsed = new URL(target);
          if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) throw new Error("Preview URL must be HTTP(S) without credentials");
          if (!hostAllowed(target, store.sandbox())) throw new Error("Preview URL is blocked by the sandbox network policy");
        }
        const policy = store.sandbox();
        const allowed = (requestURL: string, method: string) => {
          if (!["GET", "HEAD", "OPTIONS"].includes(method)) return false;
          if (/^(data:|blob:|about:)/.test(requestURL)) return true;
          try { return (local && new URL(requestURL).origin === local.origin) || hostAllowed(requestURL, policy); } catch { return false; }
        };
        const sizes = input.sizes ?? DEFAULT_PREVIEW_SIZES;
        for (let i = 0; i < sizes.length; i++) {
          if (context.abortSignal.aborted) throw new Error("Run stopped");
          const { width, height } = sizes[i];
          const names = ["desktop", "tablet", "phone"];
          const name = input.sizes ? `size${i + 1}` : names[i];
          const size: PreviewSizeResult = { name, width, height, mismatch: null, differences: 0, consoleErrors: 0, failedRequests: 0 };
          result.sizes.push(size);
          try {
            const inspected = await inspectPreview(url, workspace, width, height, [], input.design ?? "", "pixels", { signal: context.abortSignal, actualRequestAllowed: allowed });
            size.shot = savePreviewPNG(store.dataDir, runId, id, `${name}.png`, inspected.shot);
            if (inspected.compare?.designShot) size.designShot = savePreviewPNG(store.dataDir, runId, id, `${name}-design.png`, inspected.compare.designShot);
            if (inspected.compare?.diff) size.diff = savePreviewPNG(store.dataDir, runId, id, `${name}-diff.png`, inspected.compare.diff);
            size.mismatch = inspected.compare?.mismatch ?? null;
            size.differences = inspected.compare?.regions.length ?? 0;
            size.consoleErrors = inspected.counts.error; size.failedRequests = inspected.failed.length;
            size.horizontalOverflow = inspected.layout?.horizontalOverflow ?? false;
            size.regions = (inspected.compare?.regions ?? []).slice(0, 5).map(region => ({ x: region.x, y: region.y, w: region.w, h: region.h, ratio: region.ratio, selector: region.element?.selector, designSelector: region.designElement?.selector, differences: region.styleDifferences }));
            size.styles = (inspected.compare?.styles?.differences ?? []).slice(0, 5).map(row => ({ x: row.x, y: row.y, actual: row.actualElement.selector, design: row.designElement.selector, differences: row.differences }));
            size.console = inspected.console.filter(item => item.level === "error").slice(0, 5).map(item => ({ text: clipped(item.text) }));
            size.failed = inspected.failed.slice(0, 5).map(item => ({ url: safeURL(item.url), status: clipped(String(item.status)) }));
            if (inspected.designError) { size.error = inspected.designError; result.blocked = true; }
            if (size.consoleErrors || size.failedRequests || size.horizontalOverflow || (size.mismatch ?? 0) > 0.005) result.serious = true;
          } catch (error) {
            size.error = error instanceof Error ? error.message : String(error); result.blocked = true; result.serious = true;
            if (context.abortSignal.aborted) break;
          }
        }
        const after = await webFingerprint(workspace);
        if (before !== after) { result.blocked = true; result.summary = "Frontend files changed during inspection; check again after edits finish. "; }
        else result.fingerprint = after;
      } catch (error) {
        result.blocked = true; result.serious = true;
        result.summary = `${error instanceof Error ? error.message : String(error)}. `;
      } finally { await local?.close(); }
      result.summary += `${result.blocked ? "BLOCKED" : result.serious ? "ISSUES" : "CHECKED"}: ${result.target}. ` + result.sizes.map(size => `${size.width}x${size.height}: ${size.error ? clipped(size.error) : `${size.differences} regions, ${size.mismatch === null ? "no design comparison" : (size.mismatch * 100).toFixed(2) + "% pixel mismatch"}, ${size.consoleErrors} errors, ${size.failedRequests} failed requests${size.horizontalOverflow ? ", horizontal overflow" : ""}`}`).join("; ");
      result.summary += " Serious means blocked/unavailable inspection, console/request errors, horizontal overflow, or pixel mismatch above 0.5%.";
      if (source === "url") result.summary += " URL inspection is not proof of the current task worktree.";
      emit(store.appendEvent(runId, agentId, "preview_check", result.summary, result as unknown as Record<string, unknown>));
      await onResult?.(result);
      return { data: result };
    },
    formatResult: value => JSON.stringify({ ...value, sizes: value.sizes.map(({ shot: _shot, designShot: _design, diff: _diff, ...size }) => size) }),
  }) as unknown as Tool;
}
