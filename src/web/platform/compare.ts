/**
 * Pixel comparison of a page screenshot against a design image, for the UI preview.
 * The design is fitted the way the preview shows it (cover, anchored top), differing pixels
 * are grouped into 16-px cells, and touching cells become regions, largest first.
 */
import type { Rgba } from "./png.js";
import type { ElementInfo } from "./inspect.js";

export interface DiffRegion { x: number; y: number; w: number; h: number; ratio: number; actual: string; expected: string }
export interface DiffResult { width: number; height: number; mismatch: number; regions: DiffRegion[]; image: Rgba }

const CELL = 16;
const CELL_HIT = 0.12;
const MAX_REGIONS = 12;

/** Scale `src` to cover w×h (anchored top, centred horizontally) with box averaging. */
export function fitCover(src: Rgba, w: number, h: number): Rgba {
  const scale = Math.max(w / src.width, h / src.height);
  const ox = (src.width * scale - w) / 2;
  const out = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    const sy0 = Math.floor(y / scale), sy1 = Math.max(sy0 + 1, Math.min(src.height, Math.floor((y + 1) / scale)));
    for (let x = 0; x < w; x++) {
      const sx0 = Math.floor((x + ox) / scale), sx1 = Math.max(sx0 + 1, Math.min(src.width, Math.floor((x + 1 + ox) / scale)));
      let r = 0, g = 0, b = 0, n = 0;
      for (let sy = sy0; sy < sy1 && sy < src.height; sy++) for (let sx = sx0; sx < sx1 && sx < src.width; sx++) {
        const i = (sy * src.width + sx) * 4, alpha = src.data[i + 3] / 255;
        // Composite each pixel before averaging; invisible RGB must not bleed
        // into adjacent opaque pixels when a transparent image is downsampled.
        r += src.data[i] * alpha + 255 * (1 - alpha);
        g += src.data[i + 1] * alpha + 255 * (1 - alpha);
        b += src.data[i + 2] * alpha + 255 * (1 - alpha); n++;
      }
      const o = (y * w + x) * 4;
      if (!n) { out[o] = out[o + 1] = out[o + 2] = out[o + 3] = 255; continue; }
      // Transparent design pixels are composited on white, like the preview's frame.
      out[o] = Math.round(r / n); out[o + 1] = Math.round(g / n); out[o + 2] = Math.round(b / n); out[o + 3] = 255;
    }
  }
  return { width: w, height: h, data: out };
}

const hex = (r: number, g: number, b: number) => "#" + [r, g, b].map((v) => Math.round(v).toString(16).padStart(2, "0")).join("").toUpperCase();

export function diffImages(actual: Rgba, design: Rgba): DiffResult {
  const { width: w, height: h } = actual;
  const exp = fitCover(design, w, h);
  const cw = Math.ceil(w / CELL), ch = Math.ceil(h / CELL);
  const cellHits = new Uint32Array(cw * ch);
  const diff = new Uint8Array(w * h);
  const img = new Uint8Array(w * h * 4);
  let total = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (y * w + x) * 4;
    const dr = actual.data[i] - exp.data[i], dg = actual.data[i + 1] - exp.data[i + 1], db = actual.data[i + 2] - exp.data[i + 2];
    const d = Math.sqrt(0.299 * dr * dr + 0.587 * dg * dg + 0.114 * db * db);
    const gray = 0.299 * actual.data[i] + 0.587 * actual.data[i + 1] + 0.114 * actual.data[i + 2];
    const faded = 255 - (255 - gray) * 0.25;
    if (d > 28) {
      diff[y * w + x] = 1; total++; cellHits[Math.floor(y / CELL) * cw + Math.floor(x / CELL)]++;
      img[i] = 220; img[i + 1] = 38; img[i + 2] = 38; img[i + 3] = 255;
    } else { img[i] = img[i + 1] = img[i + 2] = faded; img[i + 3] = 255; }
  }
  // Mark cells, then group touching cells (8-neighbour) into regions.
  const marked = new Uint8Array(cw * ch);
  for (let cy = 0; cy < ch; cy++) for (let cx = 0; cx < cw; cx++) {
    const area = Math.min(CELL, w - cx * CELL) * Math.min(CELL, h - cy * CELL);
    if (cellHits[cy * cw + cx] / area >= CELL_HIT) marked[cy * cw + cx] = 1;
  }
  const seen = new Uint8Array(cw * ch);
  const boxes: { x0: number; y0: number; x1: number; y1: number }[] = [];
  for (let s = 0; s < marked.length; s++) {
    if (!marked[s] || seen[s]) continue;
    const stack = [s]; seen[s] = 1;
    const box = { x0: cw, y0: ch, x1: 0, y1: 0 };
    while (stack.length) {
      const c = stack.pop()!; const cx = c % cw, cy = (c - cx) / cw;
      box.x0 = Math.min(box.x0, cx); box.y0 = Math.min(box.y0, cy); box.x1 = Math.max(box.x1, cx); box.y1 = Math.max(box.y1, cy);
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const nx = cx + dx, ny = cy + dy;
        if (nx < 0 || ny < 0 || nx >= cw || ny >= ch) continue;
        const n = ny * cw + nx;
        if (marked[n] && !seen[n]) { seen[n] = 1; stack.push(n); }
      }
    }
    boxes.push(box);
  }
  const regions: DiffRegion[] = boxes.map((b) => {
    const x = b.x0 * CELL, y = b.y0 * CELL, rw = Math.min(w, (b.x1 + 1) * CELL) - x, rh = Math.min(h, (b.y1 + 1) * CELL) - y;
    let n = 0; const a = [0, 0, 0], e = [0, 0, 0];
    for (let yy = y; yy < y + rh; yy++) for (let xx = x; xx < x + rw; xx++) {
      if (!diff[yy * w + xx]) continue;
      const i = (yy * w + xx) * 4; n++;
      for (let k = 0; k < 3; k++) { a[k] += actual.data[i + k]; e[k] += exp.data[i + k]; }
    }
    return { x, y, w: rw, h: rh, ratio: n / (rw * rh), actual: hex(a[0] / n, a[1] / n, a[2] / n), expected: hex(e[0] / n, e[1] / n, e[2] / n) };
  }).sort((p, q) => q.w * q.h - p.w * p.h).slice(0, MAX_REGIONS);
  return { width: w, height: h, mismatch: total / (w * h), regions, image: { width: w, height: h, data: img } };
}
// Computed-style comparison is independent of pixel differences.

export const STYLE_PROPERTIES = [
  "font-size", "font-weight", "line-height", "color", "background-color",
  "border-radius", "padding", "gap", "width", "height",
] as const;
export type StyleProperty = typeof STYLE_PROPERTIES[number];
export interface StyleDifference {
  x: number;
  y: number;
  /** Union of the two element rectangles, clipped to the shared viewport. */
  area: number;
  actualElement: ElementInfo;
  designElement: ElementInfo;
  differences: { property: StyleProperty; expected: string; actual: string }[];
}
export interface StyleComparisonResult {
  differences: StyleDifference[];
  /** Number of differing element pairs before the 100-row display limit. */
  total: number;
  truncated: boolean;
  matchedPoints: number;
  comparedPairs: number;
  /** Valid sampled coordinates without an unambiguous hit on both pages. */
  unmatched: { actual: number; design: number };
  /** Coordinates with contradictory element descriptions on either page. */
  ambiguousPoints: number;
  ignoredSamples: { actual: number; design: number };
}
const MAX_STYLE_DIFFERENCES = 100;
type VisibleRect = { left: number; top: number; right: number; bottom: number };
type IndexedPoint = { element: ElementInfo; rect: VisibleRect; identity: string; signature: string; ambiguous: boolean };

const normalizedStyle = (value: string | undefined): string => (value ?? "").trim().replace(/\s+/g, " ");
const compareText = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
const elementIdentity = (element: ElementInfo): string => JSON.stringify([
  element.selector, element.tag, element.rect.x, element.rect.y, element.rect.w, element.rect.h,
]);
function visibleRect(element: ElementInfo, width: number, height: number): VisibleRect | null {
  const { x, y, w, h } = element.rect;
  if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) return null;
  const left = Math.max(0, x), top = Math.max(0, y);
  const right = Math.min(width, x + w), bottom = Math.min(height, y + h);
  return right > left && bottom > top ? { left, top, right, bottom } : null;
}
const rectArea = (rect: VisibleRect): number => (rect.right - rect.left) * (rect.bottom - rect.top);
function unionArea(a: VisibleRect, b: VisibleRect): number {
  const overlap = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left))
    * Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
  return rectArea(a) + rectArea(b) - overlap;
}
function indexPoints(elements: ElementInfo[], width: number, height: number) {
  const points = new Map<string, IndexedPoint>();
  let ignored = 0;
  for (const element of elements) {
    const rect = visibleRect(element, width, height);
    if (!rect || !Number.isFinite(element.x) || !Number.isFinite(element.y)
      || element.x < 0 || element.y < 0 || element.x >= width || element.y >= height) { ignored++; continue; }
    const key = JSON.stringify([element.x, element.y]);
    const identity = elementIdentity(element);
    const signature = JSON.stringify([identity, STYLE_PROPERTIES.map(property => normalizedStyle(element.styles[property]))]);
    const previous = points.get(key);
    if (previous) {
      // elementFromPoint has one answer per coordinate in a snapshot. Do not
      // silently choose whichever conflicting duplicate happened to be last.
      if (previous.signature !== signature) previous.ambiguous = true;
    } else points.set(key, { element, rect, identity, signature, ambiguous: false });
  }
  return { points, ignored };
}

/**
 * Pair exact sampling coordinates, never array positions. Missing hits are not
 * guessed. Repeated samples of the same selector+rectangle pair collapse to one
 * row, represented by its topmost/leftmost sampling coordinate. Reused selectors
 * at different rectangles remain distinct. No pixel result gates this comparison.
 *
 * Only whitespace is normalized. We intentionally do not apply numeric tolerance
 * or equate CSS keywords/units, so a real small difference remains reportable.
 */
export function compareElementStylesDetailed(actual: ElementInfo[], design: ElementInfo[], width: number, height: number): StyleComparisonResult {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new RangeError("Comparison dimensions must be positive finite numbers");
  }
  const a = indexPoints(actual, width, height), d = indexPoints(design, width, height);
  const pairs = new Map<string, { actual: IndexedPoint; design: IndexedPoint; x: number; y: number }>();
  const unmatched = { actual: 0, design: 0 };
  let matchedPoints = 0, ambiguousPoints = 0;
  for (const key of new Set([...a.points.keys(), ...d.points.keys()])) {
    const av = a.points.get(key), dv = d.points.get(key);
    if (!av || !dv || av.ambiguous || dv.ambiguous) {
      if (av) unmatched.actual++;
      if (dv) unmatched.design++;
      if (av?.ambiguous || dv?.ambiguous) ambiguousPoints++;
      continue;
    }
    matchedPoints++;
    const pairKey = JSON.stringify([av.identity, dv.identity]);
    const previous = pairs.get(pairKey);
    if (!previous || av.element.y < previous.y || (av.element.y === previous.y && av.element.x < previous.x)) {
      pairs.set(pairKey, { actual: av, design: dv, x: av.element.x, y: av.element.y });
    }
  }
  const differences: StyleDifference[] = [];
  for (const pair of pairs.values()) {
    const actualElement = pair.actual.element, designElement = pair.design.element;
    const changes: StyleDifference["differences"] = [];
    for (const property of STYLE_PROPERTIES) {
      const actualValue = actualElement.styles[property] ?? "", expected = designElement.styles[property] ?? "";
      if (normalizedStyle(actualValue) !== normalizedStyle(expected)) changes.push({ property, expected, actual: actualValue });
    }
    if (changes.length) differences.push({ x: pair.x, y: pair.y, area: unionArea(pair.actual.rect, pair.design.rect), actualElement, designElement, differences: changes });
  }
  differences.sort((left, right) => right.area - left.area || left.y - right.y || left.x - right.x
    || compareText(elementIdentity(left.actualElement), elementIdentity(right.actualElement))
    || compareText(elementIdentity(left.designElement), elementIdentity(right.designElement)));
  return { differences: differences.slice(0, MAX_STYLE_DIFFERENCES), total: differences.length,
    truncated: differences.length > MAX_STYLE_DIFFERENCES, matchedPoints, comparedPairs: pairs.size,
    unmatched, ambiguousPoints, ignoredSamples: { actual: a.ignored, design: d.ignored } };
}

/** Array-only entry point for callers that do not need coverage/limit metadata. */
export function compareElementStyles(actual: ElementInfo[], design: ElementInfo[], width: number, height: number): StyleDifference[] {
  return compareElementStylesDetailed(actual, design, width, height).differences;
}
