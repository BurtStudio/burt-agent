import { expect, it, vi } from "vitest";
import { createOpenAIProvider } from "../providers/openai.js";
import { createAnthropicProvider } from "../providers/anthropic.js";
import type { Provider } from "../providers/provider.js";

const args = '{"file_path":"example.txt"}';

vi.mock("openai", () => ({
  default: class {
    chat = { completions: { create: async function* ({ model }: { model: string }) {
      if (model.startsWith("usage-")) {
        yield { choices: [{ delta: { content: "Done" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 25, completion_tokens: 3 } };
        if (model === "usage-last") {
          yield { choices: [], usage: { prompt_tokens: 30, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 9 } } };
        }
        return;
      }
      yield { choices: [{ delta: { tool_calls: [{ index: 0, id: model, function: { name: "file_read" } }] } }] };
      yield { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"file_path":"example.txt"}' } }] } }] };
      yield { choices: [{ delta: {}, finish_reason: "tool_calls" }] };
    } } };
  },
}));

it.each([
  ["usage-inline", { inputTokens: 25, outputTokens: 3, cacheReadTokens: 0 }],
  ["usage-last", { inputTokens: 21, outputTokens: 10, cacheReadTokens: 9 }],
])("reads the actual %s counters once, even if choices share the frame", async (model, cost) => {
  const events = [];
  for await (const event of createOpenAIProvider({ apiKey: "fixture" }).createMessage({ model, messages: [], maxTokens: 10 })) events.push(event);
  expect(events.filter(event => event.type === "message_complete")).toEqual([{ type: "message_complete", cost }]);
  expect(events.some(event => event.type === "text_delta")).toBe(true);
});

vi.mock("@anthropic-ai/sdk", () => ({
  default: class {
    beta = { messages: { stream: ({ model }: { model: string }) => ({
      async *[Symbol.asyncIterator]() {
        yield { type: "content_block_start", content_block: { type: "tool_use", id: model, name: "file_read" } };
        yield { type: "content_block_delta", delta: { type: "input_json_delta", partial_json: '{"file_path":"example.txt"}' } };
        yield { type: "content_block_stop" };
      },
      async finalMessage() { return {}; },
    }) } };
  },
}));

const providers: Array<[string, () => Provider]> = [
  ["OpenAI-compatible", () => createOpenAIProvider({ apiKey: "fixture" })],
  ["Anthropic", () => createAnthropicProvider({ apiKey: "fixture" })],
];

it.each(providers)("keeps %s tool argument deltas and endings attached to their own stream", async (_name, makeProvider) => {
  const provider = makeProvider();
  const a = provider.createMessage({ model: "call-a", messages: [], maxTokens: 10 });
  const b = provider.createMessage({ model: "call-b", messages: [], maxTokens: 10 });
  try {
    // Advance by next() so observing the initial events does not close the stream.
    const first = async (stream: typeof a) => {
      let next = await stream.next();
      while (!next.done && next.value.type === "message_start") next = await stream.next();
      return next.value;
    };
    expect(await first(a)).toMatchObject({ type: "tool_use_start", id: "call-a" });
    expect(await first(b)).toMatchObject({ type: "tool_use_start", id: "call-b" });
    expect((await a.next()).value).toEqual({ type: "tool_input_delta", id: "call-a", partialJson: args });
    expect((await b.next()).value).toEqual({ type: "tool_input_delta", id: "call-b", partialJson: args });
    expect((await a.next()).value).toMatchObject({ type: "tool_use_end", id: "call-a" });
    expect((await b.next()).value).toMatchObject({ type: "tool_use_end", id: "call-b" });
  } finally {
    await a.return();
    await b.return();
  }
});
