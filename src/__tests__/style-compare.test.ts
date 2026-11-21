import { describe, expect, it } from "vitest";
import { compareElementStyles, compareElementStylesDetailed, STYLE_PROPERTIES } from "../web/platform/compare.js";
import type { ElementInfo } from "../web/platform/inspect.js";

const defaultStyles: Record<string, string> = {
  "font-size": "14px", "font-weight": "400", "line-height": "20px", color: "rgb(0, 0, 0)",
  "background-color": "rgb(255, 255, 255)", "border-radius": "8px", padding: "12px", gap: "8px", width: "40px", height: "30px",
};
function element(x: number, y: number, selector: string, styles: Record<string, string> = {}, rect = { x: 0, y: 0, w: 40, h: 30 }): ElementInfo {
  return { x, y, tag: "button", selector, text: "Save", rect: { ...rect }, styles: { ...defaultStyles, ...styles } };
}

describe("computed design styles", () => {
  it("reports style differences independently of rendered pixels", () => {
    // A fixed-height element can have identical pixels with a different line-height.
    const result = compareElementStyles([element(10, 10, ".actual", { "line-height": "24px" })], [element(10, 10, ".design")], 100, 100);
    expect(result).toHaveLength(1);
    expect(result[0].differences).toEqual([{ property: "line-height", expected: "20px", actual: "24px" }]);
    expect(result[0]).toMatchObject({ x: 10, y: 10, area: 1200 });
  });

  it("compares all ten requested properties in a stable order, retaining exact displayed values", () => {
    const changed = Object.fromEntries(STYLE_PROPERTIES.map(property => [property, "changed-" + property]));
    const actual = element(10, 10, "button.actual", changed), design = element(10, 10, "button.design");
    const result = compareElementStyles([actual], [design], 100, 100);
    expect(result[0].differences.map(d => d.property)).toEqual([
      "font-size", "font-weight", "line-height", "color", "background-color", "border-radius", "padding", "gap", "width", "height",
    ]);
    for (const row of result[0].differences) {
      expect(row.expected).toBe(defaultStyles[row.property]);
      expect(row.actual).toBe(changed[row.property]);
    }
  });

  it("pairs exact coordinates even after missing hits and input reordering", () => {
    const actual = [element(10, 10, ".a", { color: "red" }), element(20, 20, ".b", { padding: "4px" })];
    const design = [element(20, 20, ".b-design"), element(30, 20, ".design-only")];
    const result = compareElementStylesDetailed(actual, design, 100, 100);
    expect(result.differences).toHaveLength(1);
    expect(result.differences[0].actualElement.selector).toBe(".b");
    expect(result.differences[0].designElement.selector).toBe(".b-design");
    expect(result).toMatchObject({ matchedPoints: 1, comparedPairs: 1, unmatched: { actual: 1, design: 1 } });
    expect(compareElementStylesDetailed([...actual].reverse(), [...design].reverse(), 100, 100)).toEqual(result);
    expect(compareElementStyles([element(10, 10, ".a", { color: "red" })], [element(10.01, 10, ".a")], 100, 100)).toEqual([]);
  });

  it("normalizes whitespace without hiding small numeric differences or missing property values", () => {
    const actual = element(5, 5, ".a", { padding: " 12px\n  8px ", width: "40.01px" });
    const design = element(5, 5, ".a", { padding: "12px 8px" });
    delete actual.styles.gap;
    expect(compareElementStyles([actual], [design], 100, 100)[0].differences).toEqual([
      { property: "gap", expected: "8px", actual: "" }, { property: "width", expected: "40px", actual: "40.01px" },
    ]);
    const identical = element(5, 5, ".same");
    expect(compareElementStyles([identical], [structuredClone(identical)], 100, 100)).toEqual([]);
  });

  it("sorts by the viewport-clipped union area, not huge offscreen rectangles", () => {
    const actual = [
      element(95, 95, ".offscreen", { color: "red" }, { x: 90, y: 90, w: 1000, h: 1000 }),
      element(25, 25, ".large", { color: "red" }, { x: -20, y: -20, w: 60, h: 60 }),
    ];
    const design = [
      element(25, 25, ".large-design", {}, { x: 20, y: 20, w: 50, h: 40 }),
      element(95, 95, ".offscreen-design", {}, { x: 90, y: 90, w: 1000, h: 1000 }),
    ];
    const rows = compareElementStyles(actual, design, 100, 100);
    expect(rows.map(r => [r.actualElement.selector, r.area])).toEqual([[".large", 3200], [".offscreen", 100]]);
  });

  it("deduplicates repeated pair samples but preserves a reused selector at a different rectangle", () => {
    const a = element(20, 20, ".button", { color: "red" });
    const d = element(20, 20, ".design-button");
    const actual = [a, { ...a, x: 5, y: 5 }, element(65, 5, ".button", { color: "red" }, { x: 60, y: 0, w: 40, h: 30 })];
    const design = [d, { ...d, x: 5, y: 5 }, element(65, 5, ".design-button", {}, { x: 60, y: 0, w: 40, h: 30 })];
    const before = structuredClone({ actual, design });
    const result = compareElementStylesDetailed(actual, design, 120, 100);
    expect(result).toMatchObject({ total: 2, comparedPairs: 2, matchedPoints: 3 });
    expect(result.differences.map(r => [r.x, r.y, r.area])).toEqual([[5, 5, 1200], [65, 5, 1200]]);
    expect({ actual, design }).toEqual(before);
  });

  it("does not guess between contradictory duplicate hits at one coordinate", () => {
    const duplicate = element(5, 5, ".one", { color: "red" });
    const actual = [duplicate, structuredClone(duplicate), element(5, 5, ".different")];
    const result = compareElementStylesDetailed(actual, [element(5, 5, ".design")], 100, 100);
    expect(result.differences).toEqual([]);
    expect(result).toMatchObject({ ambiguousPoints: 1, matchedPoints: 0, unmatched: { actual: 1, design: 1 } });
  });

  it("ignores invalid or nonvisible samples and rejects invalid viewport dimensions", () => {
    const invalid = [element(-1, 2, ".negative"), element(100, 2, ".outside"), element(Number.NaN, 2, ".nan"),
      element(5, 5, ".zero", {}, { x: 0, y: 0, w: 0, h: 2 }), element(5, 5, ".hidden", {}, { x: 200, y: 0, w: 40, h: 30 })];
    const result = compareElementStylesDetailed(invalid, [], 100, 100);
    expect(result).toMatchObject({ differences: [], ignoredSamples: { actual: 5, design: 0 }, unmatched: { actual: 0, design: 0 } });
    expect(() => compareElementStyles([], [], 0, 100)).toThrow(RangeError);
    expect(() => compareElementStyles([], [], 100, Infinity)).toThrow(RangeError);
  });

  it("caps display rows at 100 while retaining total and truncation metadata in deterministic order", () => {
    const actual = Array.from({ length: 102 }, (_, i) => element(i % 20 + 1, Math.floor(i / 20) + 1, ".a-" + i, { color: "red" }, { x: i % 20 + 1, y: Math.floor(i / 20) + 1, w: 1, h: 1 }));
    const design = actual.map((a, i) => element(a.x, a.y, ".d-" + i, {}, a.rect));
    const result = compareElementStylesDetailed([...actual].reverse(), [...design].reverse(), 100, 100);
    expect(result).toMatchObject({ total: 102, truncated: true, comparedPairs: 102, matchedPoints: 102 });
    expect(result.differences).toHaveLength(100);
    expect(result.differences.map(r => r.actualElement.selector)).toEqual(actual.slice(0, 100).map(a => a.selector));
    expect(compareElementStylesDetailed(actual.slice(0, 100), design.slice(0, 100), 100, 100).truncated).toBe(false);
  });
});
