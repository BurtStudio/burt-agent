import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { listProjectFolders, projectDirectory, projectHome, resolveProjectInput } from "../web/projects.js";

it("only registers existing folders inside the configured project root and canonicalizes aliases", () => {
  const fixture = realpathSync(mkdtempSync(join(tmpdir(), "burt-projects-")));
  try {
    const root = join(fixture, "projects");
    const inner = join(root, "widget");
    const sibling = join(fixture, "other");
    mkdirSync(inner, { recursive: true });
    mkdirSync(sibling);
    writeFileSync(join(root, "readme.txt"), "fixture");
    symlinkSync(inner, join(root, "alias"), "junction");
    symlinkSync(sibling, join(root, "other"), "junction");
    expect(projectDirectory(root, inner)).toBe(inner);
    expect(projectDirectory(root, join(root, "alias"))).toBe(inner);
    for (const path of [root, sibling, "widget", join(root, "readme.txt"), join(root, "missing"), join(root, "other")]) {
      expect(() => projectDirectory(root, path)).toThrow();
    }
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

it("resolves a sibling project by name and browses only directories under the configured root", async () => {
  const fixture = realpathSync(mkdtempSync(join(tmpdir(), "burt-project-picker-")));
  try {
    const root = join(fixture, "projects");
    const workspace = join(root, "team", "current");
    const project = join(root, "team", "hermes-agent");
    const outside = join(fixture, "other");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(project);
    mkdirSync(outside);
    mkdirSync(join(root, "team", ".metadata"));
    writeFileSync(join(root, "team", "notes.md"), "fixture");
    symlinkSync(outside, join(root, "team", "escape"), "junction");
    const home = projectHome(root, workspace);
    expect(home).toBe(join(root, "team"));
    expect(projectHome(root, outside)).toBe(root);
    expect(resolveProjectInput(root, home, "hermes-agent")).toBe(project);
    expect(resolveProjectInput(root, home, project)).toBe(project);
    expect(() => resolveProjectInput(root, home, "missing")).toThrow("That folder name was not found.");
    expect(() => resolveProjectInput(root, home, "../other")).toThrow();
    const list = await listProjectFolders(root, home);
    expect(list).toEqual({ directory: home, parent: root, selectable: true, folders: [
      { name: "current", directory: workspace }, { name: "hermes-agent", directory: project },
    ] });
    expect((await listProjectFolders(root, root)).parent).toBeNull();
    await expect(listProjectFolders(root, join(home, "escape"))).rejects.toThrow();
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});
