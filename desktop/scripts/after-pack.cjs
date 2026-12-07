// Fail the build if the staged server lost files on the way into the app bundle
// (electron-builder drops node_modules from extraResources unless told otherwise).
const { readdirSync, existsSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");

function count(dir) {
  let n = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) n += entry.isDirectory() ? count(join(dir, entry.name)) : 1;
  return n;
}

exports.default = async function afterPack(context) {
  const app = join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  const resources = join(app, "Contents", "Resources");
  const packed = join(resources, "server");
  const staged = join(context.packager.projectDir, "build", "server");
  for (const file of ["dist/cli.js", "node/bin/node", "node_modules/commander/package.json", "web/public/index.html", "docs/plugins/catalog.json"]) {
    if (!existsSync(join(packed, file))) throw new Error(`after-pack: ${file} is missing from the app bundle`);
  }
  const [a, b] = [count(staged), count(packed)];
  if (a !== b) throw new Error(`after-pack: staged server has ${a} files but the app has ${b}`);
  writeFileSync(join(resources, "desktop-build.json"), JSON.stringify({ builtAt: new Date().toISOString() }) + "\n");
  console.log(`  • after-pack: server bundle complete (${b} files)`);
};
