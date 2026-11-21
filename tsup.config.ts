import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "tsup";

const rootDir = dirname(fileURLToPath(import.meta.url));
const pkgPath = join(rootDir, "package.json");
const { dependencies } = JSON.parse(readFileSync(pkgPath, "utf-8")) as {
  dependencies: Record<string, string>;
};

/**
 * Keep all package.json dependencies external. Inlining them into one ESM file
 * breaks many CJS packages (dynamic require of node builtins, etc.). Node
 * resolves imports from the project root node_modules after `npm install`.
 */
const external = Object.keys(dependencies);

export default defineConfig({
  entry: {
    cli: "src/main.ts",
    index: "src/index.ts",
  },
  format: ["esm"],
  target: "node24",
  platform: "node",
  splitting: true,
  sourcemap: true,
  // tsup 8.5.1 bundles rollup-plugin-dts, which relies on a TypeScript API
  // removed in TypeScript 7. Emit declarations with TS 7 itself after tsup.
  dts: false,
  clean: true,
  treeshake: true,
  external,
  banner: {
    js: '#!/usr/bin/env node\n',
  },
});
