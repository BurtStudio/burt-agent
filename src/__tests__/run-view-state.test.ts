import { expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

it("keeps the active tab linked to its panel when the live timeline clock refreshes", () => {
  const source = readFileSync(new URL("../../web/public/js/runs.js", import.meta.url), "utf8")
    .replace(/^import [\s\S]*?from "[^"]+";$/gm, "");
  const attributes: Record<string, string> = {};
  const next = { id: "", setAttribute: (key: string, value: string) => { attributes[key] = value; } };
  let replacement: unknown;
  const card = { contains: () => false, replaceWith: (value: unknown) => { replacement = value; } };
  const host = { hidden: false, querySelectorAll: () => [], querySelector: () => card };
  runInNewContext(source + `
    active = true; tab = "timeline";
    detail = {run:{id:"r", status:"running", live:true},events:[]};
    timelineCard = () => next;
    updateClock();`, {
    next, document: { hidden: false, activeElement: null, getElementById: () => host, addEventListener() {} },
    window: { addEventListener() {} }, registerView() {},
  });
  expect(replacement).toBe(next);
  expect(next.id).toBe("run-view-panel");
  expect(attributes).toEqual({ role: "tabpanel", "aria-labelledby": "run-view-panel-tab-timeline" });
});
