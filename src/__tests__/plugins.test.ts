import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { setPluginEnabled } from "../web/platform/knowledge.js";
import { pluginTools } from "../web/platform/plugins.js";
import { PlatformStore } from "../web/platform/store.js";

const COUNT = `let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const i=JSON.parse(s);process.stdout.write(String((i.text||"").split(/\\s+/).filter(Boolean).length)+" words, env:"+(process.env.LLM_API_KEY?"leaked":"clean"))});`;
const MCP = `const rl=require("readline").createInterface({input:process.stdin});
const send=o=>process.stdout.write(JSON.stringify(o)+"\\n");
rl.on("line",l=>{const m=JSON.parse(l);if(m.id===undefined)return;
if(m.method==="initialize")send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:"2025-06-18",capabilities:{tools:{}},serverInfo:{name:"t",version:"1"}}});
else if(m.method==="tools/list")send({jsonrpc:"2.0",id:m.id,result:{tools:[{name:"reverse",description:"Reverse text",inputSchema:{type:"object",properties:{text:{type:"string"}}}}]}});
else if(m.method==="tools/call")send({jsonrpc:"2.0",id:m.id,result:{content:[{type:"text",text:String(m.params.arguments.text).split("").reverse().join("")}]}});
else send({jsonrpc:"2.0",id:m.id,error:{code:-32601,message:"nope"}});});`;

describe("plugin runtime", () => {
  let dir = "";
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

  it("runs command tools and MCP tools only for enabled plugins", async () => {
    dir = mkdtempSync(join(tmpdir(), "burt-plug-"));
    const p = join(dir, "plugins", "demo");
    mkdirSync(p, { recursive: true });
    writeFileSync(join(p, "count.js"), COUNT);
    writeFileSync(join(p, "mcp.js"), MCP);
    writeFileSync(join(p, "burt-plugin.json"), JSON.stringify({
      name: "Demo", version: "1.0.0",
      tools: [{ name: "word_count", description: "Count words", command: [process.execPath, "count.js"], input_schema: { type: "object", properties: { text: { type: "string" } } } }],
      mcpServers: [{ name: "text", command: [process.execPath, "mcp.js"] }],
    }));
    const store = await PlatformStore.open(dir);
    expect(await pluginTools(dir, store, dir)).toHaveLength(0);

    setPluginEnabled(store, "demo", true);
    process.env.LLM_API_KEY = "secret-not-for-plugins";
    const tools = await pluginTools(dir, store, dir);
    delete process.env.LLM_API_KEY;
    expect(tools.map((t) => t.name).sort()).toEqual(["mcp__text__reverse", "plugin__word_count"]);
    const ctx = { cwd: dir, abortSignal: new AbortController().signal, getTools: () => tools, getMessages: () => [], sessionData: new Map() };
    const wc = tools.find((t) => t.name === "plugin__word_count")!;
    expect((await wc.call({ text: "one two three" }, ctx)).data).toBe("3 words, env:clean");
    expect(wc.toAPISchema().input_schema).toMatchObject({ properties: { text: { type: "string" } } });
    const rev = tools.find((t) => t.name === "mcp__text__reverse")!;
    expect((await rev.call({ text: "abc" }, ctx)).data).toBe("cba");

    setPluginEnabled(store, "demo", false);
    expect(await pluginTools(dir, store, dir)).toHaveLength(0); // also stops the MCP server
  }, 20_000);
});
