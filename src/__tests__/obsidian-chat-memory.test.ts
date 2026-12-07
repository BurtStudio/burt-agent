import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PermissionBroker } from "../web/permission-broker.js";
import { asksToRemember, explicitMemoryFact, obsidianChatMemory } from "../web/obsidian-chat-memory.js";

const dirs: string[] = [];
function fixture() {
  const home = mkdtempSync(join(realpathSync(tmpdir()), "burt-chat-note-"));
  dirs.push(home);
  const vault = join(home, "notes");
  mkdirSync(join(vault, "projects"), { recursive: true });
  writeFileSync(join(home, "obsidian-memory.json"), JSON.stringify({ folder: vault }));
  return { home, vault, memory: obsidianChatMemory(home, "/code/sub-lens") };
}
afterEach(() => { for (const path of dirs.splice(0)) rmSync(path, { recursive: true, force: true }); });

describe("Obsidian chat memory", () => {
  it("recognizes explicit facts and leaves contextual requests to the model", () => {
    expect(explicitMemoryFact("请记住：发布备注一直用中文。")).toBe("发布备注一直用中文。");
    expect(explicitMemoryFact("Remember that we use short tags.")).toBe("we use short tags.");
    expect(explicitMemoryFact("记住刚才的决定。")).toBeUndefined();
    expect(asksToRemember("请把刚才的发布决定记住")).toBe(true);
    expect(asksToRemember("Burt 能自动记住发布决定吗？")).toBe(false);
  });

  it("retrieves small matching passages from the project and shared material", () => {
    const { vault, memory } = fixture();
    writeFileSync(join(vault, "projects/sublens.md"), "地图瓦片上线使用分阶段发布，先核对地理数据版本。\n\n地图瓦片 API_KEY=fixture-credential；分阶段发布。");
    writeFileSync(join(vault, "projects/other.md"), "地图瓦片分阶段发布必须写入另一个项目。");
    writeFileSync(join(vault, "preferences.md"), "共享发布约定：分阶段发布完成后记录最终验证结果。");
    const refs = memory.references("地图瓦片应该怎样分阶段发布？");
    expect(refs.map(ref => ref.path)).toEqual(["projects/sublens.md", "preferences.md"]);
    expect(JSON.stringify(refs)).not.toContain("fixture-credential");
    expect(memory.references("你好")).toEqual([]);
  });

  it("writes only after review, preserves prior Markdown, and rejects a stale note", () => {
    const { vault, memory } = fixture();
    const note = join(vault, "projects/sublens.md");
    const original = "---\r\ntags: [project]\r\n---\r\n# SubLens\r\n";
    writeFileSync(note, original);
    const draft = memory.propose("发布备注用中文。");
    expect(draft.path).toBe("projects/sublens.md");
    expect(readFileSync(note, "utf8")).toBe(original);
    draft.write();
    expect(readFileSync(note, "utf8")).toBe(original + "\r\n- 发布备注用中文。\r\n");
    const stale = memory.propose("更新规则");
    writeFileSync(note, "Edited in Obsidian");
    expect(() => stale.write()).toThrow("OBSIDIAN_CHANGED");
    expect(readFileSync(note, "utf8")).toBe("Edited in Obsidian");
    expect(() => memory.propose("API_KEY: placeholder-value")).toThrow("OBSIDIAN_MEMORY_SECRET");
  });

  it("creates a project note exclusively and limits a write approval to this request", async () => {
    const { vault, memory } = fixture();
    const draft = memory.propose("新项目使用简短的发布说明");
    expect(draft.createsFile).toBe(true);
    const broker = new PermissionBroker();
    const { info, reply } = broker.request("chat", "obsidian_memory", draft.text, { oneTime: true });
    expect(broker.resolve(info.id, { decision: "allow", scope: "session" })).toBe(false);
    expect(broker.resolve(info.id, { decision: "allow", scope: "once" })).toBe(true);
    expect(await reply).toEqual({ decision: "allow", scope: "once" });
    draft.write();
    expect(readFileSync(join(vault, draft.path), "utf8")).toContain("新项目使用简短的发布说明");
    expect(() => draft.write()).toThrow("OBSIDIAN_CHANGED");
  });

  it("keeps the selected destination when the connected folder is temporarily unavailable", () => {
    const { vault, memory } = fixture();
    rmSync(vault, { recursive: true });
    expect(memory.configured()).toBe(true);
    expect(memory.references("project rule")).toEqual([]);
    expect(() => memory.propose("Keep this proposed rule.")).toThrow();
  });
});
