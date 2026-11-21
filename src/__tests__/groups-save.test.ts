import { expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

it("saving a new desktop group updates the route and preserves text entered during the save", async () => {
  const source = readFileSync(new URL("../../web/public/js/groups.js", import.meta.url), "utf8").replace(/^import .*$/gm, "");
  let finish!: (value: unknown) => void;
  const input = { value: "Before save", dataset: { groupKey: "new" } };
  const location = { hash: "#groups/old" };
  const view = runInNewContext(source + `
    active = true; routeId = "old"; selectedId = null;
    draft = {id:"",name:"New",mode:"pipeline",leaderId:"planner",members:[],rules:{}};
    drafts.set("new", draft); groups = [{id:"old",name:"Old"}];
    render=()=>{}; renderChat=()=>{}; requestRefresh=()=>{};
    ({save, state:()=>({routeId,selectedId,prompt:prompts.get(selectedId),oldPrompt:prompts.get("new")})});`, {
    window: { matchMedia: () => ({ matches: false, addEventListener() {} }) },
    document: { addEventListener() {}, getElementById: (id: string) => id === "group-prompt" ? input : null },
    registerView() {}, location, clearTimeout, structuredClone,
    sendJson: () => new Promise(resolve => { finish = resolve; }),
    tr: (_zh: string, en: string) => en,
  });
  const saving = view.save(); input.value = "Newer unsent text";
  finish({ group: { id: "new-id", name: "New", mode: "pipeline", leaderId: "planner", members: [], rules: {} } });
  await saving;
  expect(location.hash).toBe("#groups/new-id");
  expect(view.state()).toEqual({ routeId: "new-id", selectedId: "new-id", prompt: "Newer unsent text", oldPrompt: undefined });
  expect(input.dataset.groupKey).toBe("new-id");
});
