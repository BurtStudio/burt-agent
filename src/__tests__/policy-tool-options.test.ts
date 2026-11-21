import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";

const source = readFileSync(new URL("../../web/public/js/policies.js", import.meta.url), "utf8");
const block = source.slice(source.indexOf("const BASE_TOOLS"), source.indexOf("let TOOLS"));
const tools = runInNewContext(block.replace(/^export /gm, "") + "\nruleTools;", {}) as (rules: { tool: string }[], plugins?: string[]) => string[];

it("keeps review and preview rules attached to their exact tool instead of showing a wildcard", () => {
  const options = tools([{ tool: "review_comment" }, { tool: "preview_check" }]);
  expect(options).toContain("review_comment");
  expect(options).toContain("preview_check");
  expect(options.filter(t => t === "*")).toHaveLength(1);
});

it("preserves unavailable plugin tools and exact custom rule names", () => {
  const options = tools([{ tool: "mcp__disabled__search" }, { tool: "custom_tool" }], ["plugin__enabled", "plugin__enabled", "ignored*"]);
  expect(options).toContain("mcp__disabled__search");
  expect(options).toContain("custom_tool");
  expect(options.filter(t => t === "plugin__enabled")).toHaveLength(1);
  expect(options).not.toContain("ignored*");
});
