import { afterEach, beforeEach, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { discoverDesigns, loadDesign } from "../web/platform/design.js";
import { encodePng } from "../web/platform/png.js";

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "burt-design-")); mkdirSync(join(root, "design/fonts"), { recursive: true }); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

it("keeps validated PNG bytes and the existing size limit instead of applying new canvas limits", () => {
  const bytes = encodePng({ width: 8200, height: 1, data: new Uint8Array(8200 * 4) });
  writeFileSync(join(root, "design/wide.png"), bytes);
  expect(loadDesign(root, "design/wide.png").reference.originalPng).toEqual(bytes);
  writeFileSync(join(root, "design/bad.png"), "not an image");
  expect(() => loadDesign(root, "design/bad.png")).toThrow(/PNG/);
});

it("exposes the selected design and local static assets only, with a unique virtual origin path", () => {
  writeFileSync(join(root, "design/page.html"), '<link href="fonts/type.woff2"><script>throw 1</script>');
  writeFileSync(join(root, "design/fonts/type.woff2"), "font");
  writeFileSync(join(root, "design/other.html"), "private page");
  writeFileSync(join(root, "design/secret.js"), "private script");
  const source = loadDesign(root, "design/page.html"), ref = source.reference;
  expect(source.kind).toBe("html"); expect(ref.load(ref.url)?.mime).toContain("text/html");
  expect(ref.load(new URL("fonts/type.woff2", ref.url).href)?.body.toString()).toBe("font");
  for (const path of ["other.html", "secret.js", ".env", "../.git/config", "%2e%2e/%2e%2e/outside.png"]) expect(ref.load(new URL(path, ref.url).href)).toBeNull();
  expect(ref.load("https://example.invalid/font.woff2")).toBeNull();
  expect(loadDesign(root, "design/page.html").reference.url).not.toBe(ref.url);
});

it("rejects traversal, secrets, non-files, large files and symlink escapes", () => {
  writeFileSync(join(root, "design/page.html"), "<p>safe</p>");
  symlinkSync("/etc/hosts", join(root, "design/escape.html"));
  writeFileSync(join(root, "design/large.png"), Buffer.alloc(20 * 1024 * 1024 + 1));
  mkdirSync(join(root, "design/folder.html"));
  for (const path of ["/etc/hosts", "../outside.html", "design/../page.html", "design/escape.html", "design/large.png", "design/folder.html", ".git/config.html", "C:\\outside.html"]) expect(() => loadDesign(root, path)).toThrow();
  symlinkSync("/etc/hosts", join(root, "design/escape.css"));
  const ref = loadDesign(root, "design/page.html").reference;
  expect(ref.load(new URL("escape.css", ref.url).href)).toBeNull();
});

it("discovers HTML and images but skips hidden, dependency, build and symlink trees", () => {
  for (const name of ["page.html", "screen.png", "photo.jpg", "screen.webp"]) writeFileSync(join(root, "design", name), "fixture");
  for (const dir of [".git", "node_modules", "dist"]) { mkdirSync(join(root, dir)); writeFileSync(join(root, dir, "hidden.html"), "fixture"); }
  symlinkSync(join(root, "design"), join(root, "linked"));
  expect(discoverDesigns(root)).toEqual(["design/page.html", "design/photo.jpg", "design/screen.png", "design/screen.webp"]);
  expect(discoverDesigns(root, 2)).toHaveLength(2);
  const image = loadDesign(root, "design/photo.jpg");
  expect(image.reference.raster).toBe(true);
  expect(image.reference.load(image.reference.url)?.body.toString()).toContain('id="design-image"');
});
