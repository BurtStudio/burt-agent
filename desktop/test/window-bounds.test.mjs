import assert from "node:assert/strict";
import test from "node:test";
import { fillsWindowArea, fitWindowBounds, initialWindowBounds, isWindowBounds, minimumWindowSize, preferredMacDisplay, receiptWindowBounds, sameWindowBounds } from "../window-bounds.mjs";

const portrait = { x: 1920, y: 0, width: 1080, height: 1920 };
const landscape = { x: 0, y: 30, width: 1920, height: 962 };

test("opens a fresh window at the portrait display's full available size", () => {
  assert.deepEqual(initialWindowBounds(portrait), portrait);
});

test("centers the default window in the landscape work area", () => {
  assert.deepEqual(initialWindowBounds(landscape), { x: 240, y: 31, width: 1440, height: 960 });
});

test("fits a wider window within a portrait display at a negative origin", () => {
  const area = { x: -1080, y: -300, width: 1080, height: 1880 };
  assert.deepEqual(fitWindowBounds({ x: -900, y: -500, width: 1440, height: 960 }, area), {
    x: -1080, y: -300, width: 1080, height: 960,
  });
});

test("keeps an intentionally smaller window inside the display", () => {
  const bounds = { x: 2100, y: 75, width: 850, height: 1000 };
  assert.deepEqual(initialWindowBounds(portrait, { bounds, filled: false }), bounds);
  assert.deepEqual(fitWindowBounds({ ...bounds, x: 2980, y: 1800 }, portrait), {
    ...bounds, x: 2150, y: 920,
  });
  assert.equal(sameWindowBounds(bounds, { ...bounds }), true);
  assert.equal(sameWindowBounds(bounds, { ...bounds, x: 1920 }), false);
});

test("widens a saved phone-sized window when reopening on a desktop display", () => {
  const bounds = { x: 2124, y: 317, width: 390, height: 778 };
  assert.deepEqual(initialWindowBounds(portrait, { bounds }), { ...bounds, width: 800 });
  assert.deepEqual(minimumWindowSize(portrait), { minWidth: 800, minHeight: 480 });
});

test("fills the secondary work area's width without expanding a saved window vertically", () => {
  const area = { x: -1040, y: -320, width: 1040, height: 1840 };
  const saved = { bounds: { x: -880, y: 75, width: 800, height: 778 }, filled: false };
  assert.deepEqual(initialWindowBounds(area, saved, { fillWidth: true }), { x: -1040, y: 75, width: 1040, height: 778 });
  assert.deepEqual(initialWindowBounds(area, { ...saved, filled: true }, { fillWidth: true }), area);
  assert.deepEqual(initialWindowBounds({ ...landscape, width: 1920 }, undefined, { fillWidth: true }), { x: 0, y: 31, width: 1920, height: 960 });
});

test("prefers an available secondary display and keeps a saved secondary display among several", () => {
  const primary = { id: 1, workArea: landscape };
  const secondary = { id: 2, workArea: portrait };
  const third = { id: 3, workArea: { ...portrait, x: -1080 } };
  assert.equal(preferredMacDisplay([primary, secondary], primary.id, primary), secondary);
  assert.equal(preferredMacDisplay([primary, secondary, third], primary.id, third), third);
  assert.equal(preferredMacDisplay([primary], primary.id, primary), primary);
});

test("fills the new work area when restoring a previously filled window", () => {
  assert.deepEqual(initialWindowBounds(portrait, { bounds: landscape, filled: true }), portrait);
});

test("recognizes a filled macOS window with a system-reserved top inset", () => {
  const bounds = { ...portrait, y: 30, height: 1890 };
  assert.equal(fillsWindowArea(bounds, portrait, 30), true);
  assert.equal(fillsWindowArea({ ...bounds, width: 900 }, portrait, 30), false);
  assert.equal(fillsWindowArea({ ...bounds, height: 1889 }, portrait, 30), false);
});

test("does not impose a minimum larger than the work area", () => {
  const area = { x: 1920, y: 24, width: 360, height: 450 };
  assert.deepEqual(minimumWindowSize(area), { minWidth: 360, minHeight: 450 });
  assert.deepEqual(fitWindowBounds({ ...area, width: 200, height: 600 }, area), area);
});

test("ignores invalid saved window bounds", () => {
  for (const bounds of [null, {}, { ...portrait, width: 0 }, { ...portrait, x: 1.5 }]) {
    assert.equal(Boolean(isWindowBounds(bounds)), false);
    assert.deepEqual(initialWindowBounds(portrait, { bounds }), portrait);
  }
});

test("places a receipt inside the non-primary monitor, including negative work-area coordinates", () => {
  const primary = { id: 1, workArea: landscape };
  const external = { id: 2, workArea: { x: -1080, y: -300, width: 1080, height: 1880 } };
  assert.equal(receiptWindowBounds([primary], 1), null);
  assert.deepEqual(receiptWindowBounds([external, primary], 1), { x: -754, y: 370, width: 428, height: 540 });
  const small = { x: -300, y: 0, width: 300, height: 420 };
  assert.deepEqual(receiptWindowBounds([primary, { id: 2, workArea: small }], 1), small);
});
