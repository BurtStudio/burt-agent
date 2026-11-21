import { describe, expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({ requests: [] as Record<string, any>[] }));
vi.mock("@anthropic-ai/sdk", () => ({ default: class {
  beta = { messages: { stream: (request: Record<string, any>) => {
    state.requests.push(request);
    return { async *[Symbol.asyncIterator]() {}, async finalMessage() {
      return { usage: { input_tokens: 100, output_tokens: 20, cache_creation_input_tokens: 300, cache_read_input_tokens: 500,
        cache_creation: { ephemeral_5m_input_tokens: 200, ephemeral_1h_input_tokens: 100 } } };
    } };
  } } };
} }));
import { createAnthropicProvider } from "../providers/anthropic.js";

describe("Anthropic cache requests", () => {
  it("marks stable system and tool prefixes and retains TTL usage without mutating tools", async () => {
    const provider=createAnthropicProvider({apiKey:"non-secret-test-fixture"});
    const tools=[{ name:"file_read",description:"read",input_schema:{type:"object"} },{name:"glob",description:"glob",input_schema:{type:"object"}}];
    const events=[];
    for await(const e of provider.createMessage({model:"fixture",maxTokens:100,systemPrompt:"Stable system",messages:[{role:"user",content:"Hello"}],tools}))events.push(e);
    const request=state.requests.at(-1)!;
    expect(request.system).toEqual([{type:"text",text:"Stable system",cache_control:{type:"ephemeral"}}]);
    expect(request.tools[0]).not.toHaveProperty("cache_control");
    expect(request.tools[1].cache_control).toEqual({type:"ephemeral"});
    expect(tools[1]).not.toHaveProperty("cache_control");
    expect(events).toContainEqual({type:"message_complete",cost:{inputTokens:100,outputTokens:20,cacheReadTokens:500,cacheWriteTokens:300,cacheWrite1hTokens:100}});
  });
});
