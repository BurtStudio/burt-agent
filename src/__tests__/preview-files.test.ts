import { afterEach, beforeEach, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { readPreviewFile, readPreviewPNG, savePreviewPNG, servePreview } from "../web/platform/preview-files.js";
import { encodePng } from "../web/platform/png.js";

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "burt-preview-files-")); mkdirSync(join(root, "web")); writeFileSync(join(root, "web/index.html"), '<link href="/web/style.css"><button>Check me</button>'); writeFileSync(join(root, "web/style.css"), "button{color:red}"); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

it("serves current worktree bytes behind a temporary cookie and denies writes and hidden files", async () => {
  writeFileSync(join(root, ".env"), "fixture-private-value");
  const server = await servePreview(root, "web/index.html");
  try {
    expect((await fetch(server.origin + "/web/index.html")).status).toBe(403);
    const entry = await fetch(server.url), cookie = entry.headers.get("set-cookie")!.split(";")[0];
    expect(await entry.text()).toContain("Check me");
    const headers = { Cookie: cookie };
    expect(await (await fetch(server.origin + "/web/style.css", { headers })).text()).toContain("red");
    writeFileSync(join(root, "web/style.css"), "button{color:blue}");
    expect(await (await fetch(server.origin + "/web/style.css", { headers })).text()).toContain("blue");
    expect((await fetch(server.origin + "/.env", { headers })).status).toBe(404);
    expect((await fetch(server.origin + "/web/style.css", { headers, method: "POST", body: "overwrite" })).status).toBe(403);
    expect(readPreviewFile(root, "web/style.css").body.toString()).toContain("blue");
    expect(entry.headers.get("content-security-policy")).toContain("connect-src 'none'");
  } finally { await server.close(); }
});

it("rejects hidden components, unsupported files and symlink escapes", () => {
  for (const path of ["../outside.html", "/tmp/outside.html", "web/../index.html", "web\\index.html", ".git/config", "node_modules/app.js", "settings.json"]) expect(() => readPreviewFile(root, path)).toThrow();
  symlinkSync(tmpdir(), join(root, "outside"));
  expect(() => readPreviewFile(root, "outside/index.html")).toThrow();
});

it("stores PNGs outside the worktree and scopes retrieval by run/check/name", () => {
  const run = randomUUID(), check = randomUUID();
  const bytes = encodePng({ width: 1, height: 1, data: new Uint8Array([255, 255, 255, 255]) });
  const url = savePreviewPNG(root, run, check, "desktop.png", `data:image/png;base64,${bytes.toString("base64")}`);
  expect(url).toBe(`/api/runs/${run}/preview/${check}/desktop.png`);
  expect(readPreviewPNG(root, run, check, "desktop.png")).toEqual(bytes);
  expect(() => readPreviewPNG(root, randomUUID(), check, "desktop.png")).toThrow();
  expect(() => readPreviewPNG(root, run, check, "../desktop.png")).toThrow();
  expect(() => savePreviewPNG(root, run, check, "desktop.png", `data:image/png;base64,${bytes.toString("base64")}`)).toThrow();
  expect(() => savePreviewPNG(root, run, check, "phone.png", "data:image/png;base64,bm90IHBuZw==")).toThrow();
});
