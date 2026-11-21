import { expect, it, vi } from "vitest";
import { z } from "zod";
import { buildTool, type ToolUseContext } from "../core/tool.js";
import { MaximumTurnsError, queryLoop, type QueryParams } from "../core/query.js";
import { runTools, runToolUse } from "../core/tool-executor.js";
import { createPermissionContext } from "../permissions/permission.js";
import type { Provider, ProviderStreamEvent } from "../providers/provider.js";
import type { Message, QueryEvent } from "../core/types.js";

function provider(turns: ProviderStreamEvent[][]): Provider {
  let turn = 0;
  return { name: "fixture", defaultModel: "fixture", async *createMessage() { for (const event of turns[turn++] ?? []) yield event; },
    async listModels() { return []; }, async validateConfig() { return { valid: true }; } };
}
const done: ProviderStreamEvent[] = [{ type: "text_delta", text: "Done" }, { type: "message_complete", cost: { inputTokens: 3, outputTokens: 2 } }];
const call: ProviderStreamEvent[] = [
  { type: "tool_use_start", id: "write", name: "write" }, { type: "tool_input_delta", id: "write", partialJson: "{}" },
  { type: "tool_use_end", id: "write" }, { type: "message_complete", cost: { inputTokens: 4, outputTokens: 2 } },
];
const params = (turns: ProviderStreamEvent[][]): QueryParams => ({ provider: provider(turns), model: "fixture", messages: [], systemPrompt: "fixture", tools: [], maxTokens: 20, maxTurns: 3 });
const collect = async (value: QueryParams): Promise<QueryEvent[]> => { const events: QueryEvent[] = []; for await (const event of queryLoop(value)) events.push(event); return events; };

it("sends the configured model identity and records it with each completed reply", async () => {
  let prompt = "";
  const model = provider([done]);
  const original = model.createMessage.bind(model);
  model.createMessage = async function* (request) { prompt = request.systemPrompt || ""; yield* original(request); };
  const messages: Message[] = [];
  await collect({ ...params([]), provider: model, model: "qwen3.7-plus", systemPrompt: "You are Burt.", messages });
  expect(prompt).toContain('configured model ID for this request is "qwen3.7-plus"');
  expect(prompt).not.toContain("Claude 3.5");
  expect(messages[0]).toMatchObject({ role: "assistant", model: "qwen3.7-plus" });
});

it("retains visible interrupted text without storing or executing a partial tool call", async () => {
  const abort = new AbortController(), messages: Message[] = [], execute = vi.fn();
  const tool = buildTool({ name: "write", description: "fixture", inputSchema: z.object({}), prompt: () => "fixture", async call() { execute(); return { data: "written" }; }, formatResult: String });
  const stream = queryLoop({ ...params([[{ type: "text_delta", text: "A partial answer" }, ...call]]), messages, model: "qwen3.7-plus", abortSignal: abort.signal, tools: [tool] });
  for await (const event of stream) if (event.type === "text_delta") abort.abort();
  expect(messages).toEqual([{ role: "assistant", model: "qwen3.7-plus", content: [{ type: "text", text: "A partial answer" }] }]);
  expect(execute).not.toHaveBeenCalled();
});

it("treats provider error events as terminal and keeps history free of empty successful replies", async () => {
  const messages: Message[] = [];
  const events = await collect({ ...params([[{ type: "error", error: new Error("Synthetic upstream failure") }]]), messages });
  expect(events.at(-1)).toMatchObject({ type: "error", recoverable: false });
  expect(events.some(event => event.type === "turn_complete" || event.type === "message_complete")).toBe(false);
  expect(messages).toEqual([]);
});

it("passes cancellation to the provider so stopping aborts its actual stream", async () => {
  const abort = new AbortController(); let signal: AbortSignal | undefined;
  const model = provider([]);
  model.createMessage = async function* (request) { signal = request.abortSignal; yield { type: "text_delta", text: "Started" }; if (!request.abortSignal?.aborted) await new Promise<void>(resolve => request.abortSignal!.addEventListener("abort", () => resolve(), { once: true })); throw new Error("aborted"); };
  const stream = queryLoop({ ...params([]), provider: model, abortSignal: abort.signal });
  for await (const event of stream) if (event.type === "text_delta") { expect(signal).toBe(abort.signal); abort.abort(); }
  expect(signal?.aborted).toBe(true);
});

it("continues within one context and records real usage once per provider turn", async () => {
  const contexts: ToolUseContext[] = [], messages: Message[] = [];
  const events = await collect({ ...params([done, done]), messages, beforeComplete: async (context, state) => {
    contexts.push(context);
    if (state.turn === 1) { context.sessionData.set("shared", true); return { continueWith: "Repair the inspected issue" }; }
    expect(context.sessionData.get("shared")).toBe(true);
  } });
  expect(contexts[0]).toBe(contexts[1]);
  expect(messages.map(message => message.role)).toEqual(["assistant", "user", "assistant"]);
  expect(messages[1].content).toBe("Repair the inspected issue");
  expect(events.filter(event => event.type === "message_complete")).toHaveLength(2);
  expect(events.filter(event => event.type === "turn_complete")).toHaveLength(1);
});

it("rejects a completion failure instead of yielding successful turn completion", async () => {
  const events = await collect({ ...params([done]), beforeComplete: async () => ({ error: "Inspection blocked" }) });
  expect(events.at(-1)).toMatchObject({ type: "error", recoverable: false, error: new Error("Inspection blocked") });
  expect(events.some(event => event.type === "turn_complete")).toBe(false);
});

it("checks changes made by the last allowed tool turn without granting another model turn", async () => {
  let changed = false;
  const write = buildTool({ name: "write", description: "fixture", inputSchema: z.object({}), prompt: () => "fixture",
    async call() { changed = true; return { data: "written" }; }, formatResult: String });
  const hook = vi.fn(async (_context: ToolUseContext, state: { exhausted: boolean }) => { expect(changed).toBe(true); expect(state.exhausted).toBe(true); });
  const events = await collect({ ...params([call]), tools: [write], maxTurns: 1, beforeComplete: hook });
  expect(hook).toHaveBeenCalledOnce();
  expect(events.find(event => event.type === "error")).toMatchObject({ error: expect.any(MaximumTurnsError) });
});

it("does not execute tools or checks after the usage consumer aborts for budget", async () => {
  const abort = new AbortController(), check = vi.fn(), write = vi.fn();
  const tool = buildTool({ name: "write", description: "fixture", inputSchema: z.object({}), prompt: () => "fixture",
    async call() { write(); return { data: "written" }; }, formatResult: String });
  for await (const event of queryLoop({ ...params([call]), tools: [tool], abortSignal: abort.signal, beforeComplete: check })) {
    if (event.type === "message_complete") abort.abort();
  }
  expect(write).not.toHaveBeenCalled(); expect(check).not.toHaveBeenCalled();
});

it("completion checks retain executor permission denials", async () => {
  const checkCall = vi.fn();
  const tool = buildTool({ name: "preview_check", description: "fixture", inputSchema: z.object({}), prompt: () => "fixture",
    async call() { checkCall(); return { data: "checked" }; }, formatResult: String });
  const options = { permissionContext: createPermissionContext("normal", [{ tool: "preview_check", behavior: "deny" as const }]) };
  const events = await collect({ ...params([done]), tools: [tool], executorOptions: options, beforeComplete: async context => {
    const result = await runToolUse({ type: "tool_use", name: "preview_check", id: "automatic", input: {} }, [tool], context, options);
    return result.isError ? { error: String(result.content) } : undefined;
  } });
  expect(checkCall).not.toHaveBeenCalled();
  expect(events.at(-1)).toMatchObject({ type: "error", recoverable: false });
});

it("an agent-local stop prevents later tools in the same batch from writing", async () => {
  const abort = new AbortController(), writeCall = vi.fn();
  const stop = buildTool({ name: "stop", description: "fixture", inputSchema: z.object({}), prompt: () => "fixture", async call() { abort.abort(); return { data: "stopped" }; }, formatResult: String });
  const write = buildTool({ name: "write", description: "fixture", inputSchema: z.object({}), prompt: () => "fixture", async call() { writeCall(); return { data: "written" }; }, formatResult: String });
  const context: ToolUseContext = { cwd: "/fixture", abortSignal: abort.signal, getMessages: () => [], getTools: () => [stop, write], sessionData: new Map() };
  const results = await runTools([{ type: "tool_use", name: "stop", id: "stop", input: {} }, { type: "tool_use", name: "write", id: "write", input: {} }], [stop, write], context);
  expect(writeCall).not.toHaveBeenCalled(); expect(results[1].isError).toBe(true);
});

it("records a tool cancelled during execution as cancelled after its cleanup completes", async () => {
  const abort = new AbortController();
  const tool = buildTool({ name: "write", description: "fixture", inputSchema: z.object({}), prompt: () => "", async call() { abort.abort(); return { data: "finished during stop" }; }, formatResult: String });
  const context: ToolUseContext = { cwd: "/fixture", abortSignal: abort.signal, getMessages: () => [], getTools: () => [tool], sessionData: new Map() };
  const result = await runToolUse({ type: "tool_use", name: "write", id: "stopping", input: {} }, [tool], context);
  expect(result).toMatchObject({ isError: true, content: "Tool execution cancelled" });
});

it("does not open a permission prompt after cancellation during permission checks", async () => {
  const abort = new AbortController(), ask = vi.fn(), execute = vi.fn();
  const tool = buildTool({ name: "write", description: "fixture", inputSchema: z.object({}), prompt: () => "",
    async checkPermissions() { abort.abort(); return { behavior: "ask" }; },
    async call() { execute(); return { data: "written" }; }, formatResult: String });
  const context: ToolUseContext = { cwd: "/fixture", abortSignal: abort.signal, getMessages: () => [], getTools: () => [tool], sessionData: new Map() };
  expect(await runToolUse({ type: "tool_use", name: "write", id: "late-ask", input: {} }, [tool], context, { onPermissionAsk: ask })).toMatchObject({ isError: true, content: "Tool execution cancelled" });
  expect(ask).not.toHaveBeenCalled(); expect(execute).not.toHaveBeenCalled();
});

it('pairs every tool call cancelled at message_complete and can continue that history',async()=>{
 const abort=new AbortController(), messages:Message[]=[], write=vi.fn(), check=vi.fn();
 const tool=buildTool({name:'write',description:'fixture',inputSchema:z.object({}),prompt:()=>'',async call(){write();return{data:'side effect'};},formatResult:String});
 const parallel=[...call.slice(0,-1),{type:'tool_use_start',id:'second',name:'write'},{type:'tool_input_delta',id:'second',partialJson:'{}'},{type:'tool_use_end',id:'second'},call.at(-1)!] as ProviderStreamEvent[];
 const events:QueryEvent[]=[];
 for await(const event of queryLoop({...params([parallel]),messages,tools:[tool],abortSignal:abort.signal,beforeComplete:check})){events.push(event);if(event.type==='message_complete')abort.abort();}
 expect(write).not.toHaveBeenCalled();expect(check).not.toHaveBeenCalled();
 expect(messages.at(-1)).toEqual({role:'user',content:[{type:'tool_result',tool_use_id:'write',is_error:true,content:'Tool execution cancelled'},{type:'tool_result',tool_use_id:'second',is_error:true,content:'Tool execution cancelled'}]});
 expect(events.filter(e=>e.type==='tool_result')).toHaveLength(2);
 messages.push({role:'user',content:'Continue after stopping'});
 const next=provider([done]),create=next.createMessage.bind(next);
 next.createMessage=async function*(request){const pending=new Set<string>();for(const message of request.messages){if(typeof message.content==='string')continue;for(const block of message.content){if(block.type==='tool_use')pending.add(block.id);if(block.type==='tool_result')pending.delete(block.tool_use_id);}}expect(pending.size).toBe(0);yield*create(request);};
 const resumed=await collect({...params([]),provider:next,messages,tools:[tool]});expect(resumed.at(-1)?.type).toBe('turn_complete');
});
