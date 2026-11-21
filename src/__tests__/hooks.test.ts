import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildTool } from "../core/tool.js";
import type { Tool, ToolUseContext } from "../core/tool.js";
import { z } from "zod";
import { setPluginEnabled } from "../web/platform/knowledge.js";
import { pluginHooks, withHooks } from "../web/platform/plugins.js";
import { PlatformStore } from "../web/platform/store.js";

// Pre hook: deny any bash command containing "rm -rf"; post hook: report the result length.
const PRE = `let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const i=JSON.parse(s);if(String(i.input.command||"").includes("rm -rf"))process.stdout.write(JSON.stringify({decision:"deny",reason:"no recursive deletes"}));});`;
const POST = `let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const i=JSON.parse(s);process.stdout.write(JSON.stringify({message:"saw "+i.result.length+" chars"}));});`;
const FAIL = `process.exit(3)`;

function fakeTool(name: string, calls: string[]): Tool {
  return buildTool({
    name, description: name, inputSchema: z.object({ command: z.string() }),
    prompt: () => name, isReadOnly: () => false,
    async call(input) { calls.push(input.command); return { data: `ran ${input.command}` }; },
    formatResult: (o) => String(o),
  }) as unknown as Tool;
}

const ctx = (cwd: string) => ({ cwd, abortSignal: new AbortController().signal, sessionData: new Map() }) as unknown as ToolUseContext;

describe("plugin hooks", () => {
  let dir = "";
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

  it("blocks, annotates and fails closed only for matching tools of enabled plugins", async () => {
    dir = mkdtempSync(join(tmpdir(), "burt-hook-"));
    const p = join(dir, "plugins", "guard");
    mkdirSync(p, { recursive: true });
    writeFileSync(join(p, "pre.cjs"), PRE);
    writeFileSync(join(p, "post.cjs"), POST);
    writeFileSync(join(p, "fail.cjs"), FAIL);
    writeFileSync(join(p, "burt-plugin.json"), JSON.stringify({ name: "Guard", hooks: [
      { event: "preToolUse", tools: ["bash"], command: [process.execPath, "pre.cjs"] },
      { event: "postToolUse", tools: ["bash"], command: [process.execPath, "post.cjs"] },
      { event: "preToolUse", tools: ["file_*"], command: [process.execPath, "fail.cjs"] },
      { event: "sometimes", command: [process.execPath, "pre.cjs"] },
    ] }));
    const store = await PlatformStore.open(dir);
    expect(pluginHooks(dir, store)).toHaveLength(0);
    setPluginEnabled(store, "guard", true);
    const hooks = pluginHooks(dir, store);
    expect(hooks.map((x) => x.event)).toEqual(["preToolUse", "postToolUse", "preToolUse"]);

    const calls: string[] = [];
    const [bash, write, grep] = withHooks([fakeTool("bash", calls), fakeTool("file_write", calls), fakeTool("grep", calls)], hooks, dir);

    await expect(bash.call({ command: "rm -rf /" }, ctx(dir))).rejects.toThrow(/Guard.*no recursive deletes/);
    const ok = await bash.call({ command: "ls" }, ctx(dir));
    expect(bash.formatResult(ok.data, "x")).toBe("ran ls\n\n[Guard] saw 6 chars");
    await expect(write.call({ command: "x" }, ctx(dir))).rejects.toThrow(/hook failed, so file_write did not run/);
    const g = await grep.call({ command: "y" }, ctx(dir));
    expect(grep.formatResult(g.data, "x")).toBe("ran y");
    expect(calls).toEqual(["ls", "y"]);
  }, 20_000);
});
