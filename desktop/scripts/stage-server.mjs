// Stage the Burt server for the desktop app: built dist, bundled UI, plugin catalog,
// production dependencies and the pinned Node binary that runs it.
// Run with the Node version declared in the root package.json.
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const desktop = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repo = resolve(desktop, "..");
const out = join(desktop, "build", "server");
const pkg = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
const fail = (message) => { console.error(`stage-server: ${message}`); process.exit(1); };

if (process.platform !== "darwin" || process.arch !== "arm64") fail("only macOS arm64 is supported");
if (`v${pkg.engines.node}` !== process.version) fail(`run with the approved Node ${pkg.engines.node} (got ${process.version})`);
if (!existsSync(join(repo, "dist", "cli.js"))) fail("dist/cli.js is missing; run the root build first");

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
const copy = (from, to = from, filter) => cpSync(join(repo, from), join(out, to), { recursive: true, filter });
copy("dist", "dist", (src) => !src.endsWith(".d.ts") && !src.endsWith(".d.ts.map"));
copy("web/public");
copy("docs/plugins");
copy("security");
for (const file of ["package.json", "package-lock.json", "LICENSE"]) copyFileSync(join(repo, file), join(out, file));

// Production dependencies only, from the committed lock; no install scripts.
execFileSync("npm", ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: out, stdio: "inherit" });
execFileSync(process.execPath, [join(out, "security", "patch-braces.cjs"), out], { stdio: "inherit" });

const node = realpathSync(process.execPath);
mkdirSync(join(out, "node", "bin"), { recursive: true });
const nodeBin = join(out, "node", "bin", "node");
copyFileSync(node, nodeBin);
chmodSync(nodeBin, 0o755);
// The upstream Node binary carries a linker-signed ad-hoc signature (no sealed
// resources). When the outer .app is later signed by electron-builder and the
// bundle is quarantined on another Mac, the nested linker-signed binary conflicts
// with the outer signature — macOS kills or hangs the sidecar. Re-sign with a
// proper ad-hoc signature that includes sealed resources so it validates cleanly.
execFileSync("codesign", ["--force", "--sign", "-", nodeBin], { stdio: "inherit" });
const nodeLicense = join(dirname(node), "..", "LICENSE");
if (existsSync(nodeLicense)) copyFileSync(nodeLicense, join(out, "node", "LICENSE"));

const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
writeFileSync(join(out, "STAGE.json"), JSON.stringify({ commit, node: process.version, version: pkg.version, stagedAt: new Date().toISOString() }, null, 2) + "\n");
console.log(`stage-server: staged ${commit.slice(0, 7)} with Node ${process.version} -> ${out}`);
