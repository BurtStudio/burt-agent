import { mkdtemp, mkdir, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { listDir, readWorkspaceFile, writeWorkspaceFile } from "../web/workspace.js";

let fixture: string;
let workspace: string;

beforeEach(async () => {
  fixture = await mkdtemp(join(tmpdir(), "burt-workspace-write-"));
  workspace = join(fixture, "project");
  await mkdir(workspace);
});

afterEach(async () => { await rm(fixture, { recursive: true, force: true }); });

it("creates files in new nested directories and can replace existing content", async () => {
  const path = "new/deep/example.txt";
  await writeWorkspaceFile(workspace, path, "first version");
  expect(await readWorkspaceFile(workspace, path)).toEqual({ path, content: "first version" });
  await writeWorkspaceFile(workspace, path, "short");
  expect(await readFile(join(workspace, path), "utf8")).toBe("short");
});

it.skipIf(process.platform === "win32")("keeps editor paths relative when the workspace root is a symlink", async () => {
  const alias = join(fixture, "alias");
  await symlink(workspace, alias, "dir");
  await writeWorkspaceFile(alias, "new/example.txt", "fixture");
  expect(await readWorkspaceFile(alias, "new/example.txt")).toEqual({ path: "new/example.txt", content: "fixture" });
  expect(await listDir(alias, "new")).toMatchObject([{ path: "new/example.txt", kind: "file" }]);
});
