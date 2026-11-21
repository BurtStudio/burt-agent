/** Workspace design sources served only through the inspector's intercepted requests. */
import { constants, closeSync, fstatSync, openSync, readSync, readdirSync, realpathSync, statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { extname, isAbsolute, relative, resolve } from "node:path";
import type { DesignPage, DesignResource } from "./inspect.js";
import { decodePng } from "./png.js";

const MAX_BYTES = 20 * 1024 * 1024;
const DESIGNS = new Set([".html", ".htm", ".png", ".jpg", ".jpeg", ".webp"]);
const ASSETS: Record<string, string> = {
  ".css": "text/css", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp",
  ".gif": "image/gif", ".svg": "image/svg+xml", ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf", ".otf": "font/otf",
};
function confined(root: string, path: string): string {
  if (!path || path.includes("\0") || path.includes("\\") || isAbsolute(path) || /^[a-z]:/i.test(path)
    || path.split("/").some(part => part.startsWith(".") || part === "")) throw new Error("The design must be a relative path inside the workspace");
  const full = realpathSync(resolve(root, path));
  const rel = relative(root, full);
  if (!rel || isAbsolute(rel) || rel === ".." || rel.startsWith("../") || rel.split("/").some(part => part.startsWith("."))) throw new Error("The design must be inside the workspace");
  return full;
}
function readSource(root: string, path: string): Buffer {
  const full = confined(root, path);
  const fd = openSync(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd), now = statSync(full);
    if (!st.isFile() || st.size > MAX_BYTES || realpathSync(full) !== full || st.dev !== now.dev || st.ino !== now.ino) throw new Error("Design sources must be regular files no larger than 20 MB");
    const buffer = Buffer.alloc(st.size + 1);
    let size = 0, n = 0;
    while (size < buffer.length && (n = readSync(fd, buffer, size, buffer.length - size, null)) > 0) size += n;
    if (size !== st.size) throw new Error("The design changed while it was being read");
    return buffer.subarray(0, size);
  } finally { closeSync(fd); }
}

export interface DesignSource { kind: "html" | "image"; path: string; bytes: Buffer; reference: DesignPage }
export function loadDesign(workspace: string, path: string): DesignSource {
  const root = realpathSync(workspace), extension = extname(path).toLowerCase();
  if (!DESIGNS.has(extension)) throw new Error("Choose an HTML, PNG, JPG or WebP design");
  const bytes = readSource(root, path);
  // Existing PNG sources retain their original pixels and codec limits; only
  // newly supported JPEG/WebP images need the bounded browser canvas conversion.
  if (extension === ".png") decodePng(bytes);
  const html = extension === ".html" || extension === ".htm";
  const origin = "http://burt-design.invalid";
  const prefix = `/${randomUUID()}/`;
  const encode = (value: string) => value.split("/").map(encodeURIComponent).join("/");
  const assetURL = `${origin}${prefix}${encode(path)}`;
  const url = html ? assetURL : `${origin}${prefix}__image__.html`;
  const wrapper = Buffer.from(`<!doctype html><meta charset="utf-8"><title>Design image</title><img id="design-image" src="${assetURL}" alt="">`);
  const load = (requested: string): DesignResource | null => {
    try {
      const parsed = new URL(requested);
      if (parsed.origin !== origin || parsed.username || parsed.password || !parsed.pathname.startsWith(prefix)) return null;
      if (parsed.href === url) return { body: html ? bytes : wrapper, mime: "text/html; charset=utf-8" };
      const candidate = decodeURIComponent(parsed.pathname.slice(prefix.length));
      const mime = ASSETS[extname(candidate).toLowerCase()];
      if (!mime) return null;
      return { body: candidate === path ? bytes : readSource(root, candidate), mime };
    } catch { return null; }
  };
  return { kind: html ? "html" : "image", path, bytes, reference: { url, load, raster: !html, originalPng: extension === ".png" ? bytes : undefined } };
}

/** Bounded discovery; hidden/config/dependency trees are never design sources. */
export function discoverDesigns(workspace: string, limit = 200): string[] {
  const root = realpathSync(workspace), result: string[] = [];
  let visited = 0;
  const skip = new Set(["node_modules", "dist", "build", "vendor"]);
  function visit(dir: string, depth: number) {
    if (depth > 8 || visited >= 5000 || result.length >= limit) return;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); } catch { return; }
    for (const entry of entries) {
      if (++visited > 5000 || result.length >= limit) break;
      if (entry.name.startsWith(".") || skip.has(entry.name) || entry.isSymbolicLink()) continue;
      const full = resolve(dir, entry.name);
      if (entry.isDirectory()) visit(full, depth + 1);
      else if (entry.isFile() && DESIGNS.has(extname(entry.name).toLowerCase())) {
        try { if (statSync(full).size <= MAX_BYTES) result.push(relative(root, full).split("\\").join("/")); } catch { /* A concurrent rename is not a source. */ }
      }
    }
  }
  visit(root, 0);
  return result.sort((a, b) => a.localeCompare(b));
}
