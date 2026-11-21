import { inspectPage, type Pt, type InspectOptions } from "./inspect.js";
import { loadDesign, type DesignSource } from "./design.js";
import { compareElementStylesDetailed, diffImages } from "./compare.js";
import { decodePng, encodePng } from "./png.js";

export async function inspectPreview(target: string, workspace: string, width: number, height: number, points: Pt[] = [], designPath = "", comparison: "pixels" | "styles" = "pixels", options: Pick<InspectOptions, "signal" | "actualRequestAllowed"> = {}) {
  let source: DesignSource | undefined, designError: string | null = null;
  if (designPath) {
    try { source = loadDesign(workspace, designPath); }
    catch (error) { designError = error instanceof Error ? error.message : String(error); }
  }
  if (comparison === "styles" && source?.kind !== "html") throw new Error("Style comparison requires an HTML design");
  let pixelDiff: ReturnType<typeof diffImages> | null = null;
  const shot = await inspectPage(target, width, height, points, 45_000, {
    ...options,
    reference: source?.reference,
    allElements: comparison === "styles",
    referencePoints: (actual, design) => {
      if (comparison === "styles") return [];
      pixelDiff = diffImages(decodePng(actual), decodePng(design));
      return pixelDiff.regions.map(region => ({ x: Math.min(width - 1, Math.round(region.x + region.w / 2)), y: Math.min(height - 1, Math.round(region.y + region.h / 2)) }));
    },
  });
  const counts = { error: 0, warning: 0, log: 0 };
  for (const item of shot.console) counts[item.level === "error" ? "error" : item.level === "warning" ? "warning" : "log"]++;
  const pixel = pixelDiff as ReturnType<typeof diffImages> | null;
  const at = (elements: typeof shot.elements, x: number, y: number) => elements.find(element => element.x === x && element.y === y) ?? null;
  const styles = source?.kind === "html" && shot.reference ? compareElementStylesDetailed(shot.elements, shot.reference.elements, width, height) : null;
  const referenceImage = shot.reference ? decodePng(shot.reference.png) : null;
  const compare = source && shot.reference && referenceImage ? {
    design: designPath, designKind: source.kind, comparison,
    designSize: { width: referenceImage.width, height: referenceImage.height },
    designShot: `data:image/png;base64,${shot.reference.png.toString("base64")}`,
    designConsole: shot.reference.console, designFailed: shot.reference.failed,
    mismatch: pixel?.mismatch ?? null, styles,
    regions: (pixel?.regions ?? []).map(region => {
      const x = Math.min(width - 1, Math.round(region.x + region.w / 2)), y = Math.min(height - 1, Math.round(region.y + region.h / 2));
      return { ...region, element: at(shot.elements, x, y), designElement: at(shot.reference!.elements, x, y),
        styleDifferences: source.kind === "html" ? compareElementStylesDetailed(shot.elements.filter(el => el.x === x && el.y === y), shot.reference!.elements.filter(el => el.x === x && el.y === y), width, height).differences[0]?.differences ?? [] : [] };
    }),
    diff: pixel ? `data:image/png;base64,${encodePng(pixel.image).toString("base64")}` : null,
  } : null;
  return {
    url: target, width, height, title: shot.title, ms: shot.ms, shot: `data:image/png;base64,${shot.png.toString("base64")}`,
    console: shot.console, counts, failed: shot.failed,
    elements: shot.elements.filter(element => points.some(point => point.x === element.x && point.y === element.y)),
    compare, designError, sampling: shot.sampling, layout: shot.layout,
  };
}
