import { describe, expect, it } from "vitest";
import { diffImages, fitCover } from "../web/platform/compare.js";
import { decodePng, encodePng } from "../web/platform/png.js";
import type { Rgba } from "../web/platform/png.js";

function solid(w: number, h: number, rgb: [number, number, number]): Rgba {
  const data = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) data.set([...rgb, 255], i * 4);
  return { width: w, height: h, data };
}
function paint(img: Rgba, x: number, y: number, w: number, h: number, rgb: [number, number, number]) {
  for (let yy = y; yy < y + h; yy++) for (let xx = x; xx < x + w; xx++) img.data.set([...rgb, 255], (yy * img.width + xx) * 4);
}

describe("png codec", () => {
  it("round-trips RGBA", () => {
    const img = solid(37, 21, [10, 20, 30]); paint(img, 3, 4, 5, 6, [200, 100, 50]);
    const back = decodePng(encodePng(img));
    expect(back.width).toBe(37); expect(back.height).toBe(21);
    expect(Buffer.from(back.data).equals(Buffer.from(img.data))).toBe(true);
  });
  it("rejects non-PNG data", () => { expect(() => decodePng(Buffer.from("hello world"))).toThrow(/Not a PNG/); });
});

describe("design comparison", () => {
  it("composites transparent and translucent designs consistently at equal or scaled sizes", () => {
    for (const alpha of [0, 128]) {
      const design = solid(32, 32, [0, 0, 0]);
      for (let i = 3; i < design.data.length; i += 4) design.data[i] = alpha;
      const shade = 255 - alpha;
      for (const size of [32, 16]) {
        const result = diffImages(solid(size, size, [shade, shade, shade]), design);
        expect(result.mismatch).toBe(0); expect(result.regions).toEqual([]);
      }
    }
  });
  it("does not let invisible RGB bleed through when averaging transparent design pixels", () => {
    const design = { width: 2, height: 2, data: new Uint8Array([255,0,0,255, 0,0,255,0, 255,0,0,255, 0,0,255,0]) };
    expect([...fitCover(design, 1, 1).data]).toEqual([255, 128, 128, 255]);
  });
  it("finds the changed region and reports both colours", () => {
    const design = solid(320, 200, [255, 255, 255]); paint(design, 40, 40, 80, 32, [28, 25, 23]);
    const actual = solid(320, 200, [255, 255, 255]); paint(actual, 40, 40, 80, 32, [37, 99, 235]); paint(actual, 240, 150, 30, 20, [0, 0, 0]);
    const r = diffImages(actual, design);
    expect(r.regions).toHaveLength(2);
    expect(r.regions[0]).toMatchObject({ x: 32, y: 32, actual: "#2563EB", expected: "#1C1917" });
    expect(r.regions[0].w).toBeGreaterThanOrEqual(80);
    expect(r.mismatch).toBeGreaterThan(0.04);
    expect(diffImages(design, design).regions).toHaveLength(0);
  });
  it("fits a larger design the way the preview shows it (cover, top)", () => {
    const big = solid(640, 800, [255, 255, 255]); paint(big, 0, 0, 640, 100, [0, 0, 0]);
    const fit = fitCover(big, 320, 200);
    expect(fit.width).toBe(320); expect(fit.height).toBe(200);
    expect(fit.data[(10 * 320 + 10) * 4]).toBe(0);      // header band kept at the top
    expect(fit.data[(150 * 320 + 10) * 4]).toBe(255);
  });
});
