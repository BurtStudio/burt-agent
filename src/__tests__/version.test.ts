import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { VERSION } from "../version.js";

it("matches package.json so the UI shows the real release", () => {
  const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string };
  expect(VERSION).toBe(pkg.version);
});
