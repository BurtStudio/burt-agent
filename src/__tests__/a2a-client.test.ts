import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { A2AError, discoverA2A, redactKnownHeaders, runA2AText, type A2ACard } from "../web/platform/a2a-client.js";

const origin = "https://fixture.invalid";
const card: A2ACard = { name: "Fixture", description: "Local test", version: "test", protocolVersion: "1.0", rpcUrl: `${origin}/rpc`, origin, streaming: true, skills: [{ id: "review", name: "Review", description: "Sample" }] };
const wireCard = () => ({ name: "Fixture", description: "Local test", version: "test", supportedInterfaces: [{ protocolBinding: "JSONRPC", protocolVersion: "1.0", url: card.rpcUrl }], capabilities: { streaming: true }, skills: card.skills, defaultInputModes: ["text/plain"], defaultOutputModes: ["text/plain"] });
const task = (state = "WORKING", text?: string) => ({ id: "task-1", contextId: "ctx-1", status: { state: `TASK_STATE_${state}` }, ...(text === undefined ? {} : { artifacts: [{ artifactId: "report", parts: [{ text }] }] }) });
const question = (state: "INPUT_REQUIRED" | "AUTH_REQUIRED") => ({ ...task(state), status: { state: `TASK_STATE_${state}`, message: { messageId: "question-1", role: "ROLE_AGENT", parts: [{ text: "More information required." }] } } });
const json = (value: unknown, status = 200, headers = {}) => new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json", ...headers } });
const request = (init?: RequestInit) => JSON.parse(String(init?.body));
const envelope = (id: string, result: unknown) => ({ jsonrpc: "2.0", id, result });
function sse(text: string, chunkSize = 7): Response {
  const bytes = new TextEncoder().encode(text);
  return new Response(new ReadableStream({ start(controller) { for (let i = 0; i < bytes.length; i += chunkSize) controller.enqueue(bytes.slice(i, i + chunkSize)); controller.close(); } }), { headers: { "Content-Type": "text/event-stream" } });
}
const frame = (id: string, payload: unknown, eventId = "") => `${eventId ? `id: ${eventId}\n` : ""}data: ${JSON.stringify(envelope(id, payload))}\n\n`;
const statusUpdate = (state: string) => ({ statusUpdate: { taskId: "task-1", contextId: "ctx-1", status: { state: `TASK_STATE_${state}` } } });
const artifact = (text: string, append = false, artifactId = "report") => ({ artifactUpdate: { taskId: "task-1", contextId: "ctx-1", artifact: { artifactId, parts: [{ text }] }, append } });
let fetcher: ReturnType<typeof vi.fn>;
beforeEach(() => { fetcher = vi.fn(); vi.stubGlobal("fetch", fetcher); });
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

it("discovers only 1.0 JSONRPC through origin well-known or an explicit JSON card", async () => {
  fetcher.mockResolvedValueOnce(json(wireCard())).mockResolvedValueOnce(json(wireCard()));
  await expect(discoverA2A(`${origin}/nested/path`)).resolves.toEqual(card);
  await discoverA2A(`${origin}/private-card.json`);
  expect(fetcher.mock.calls.map(args => args[0])).toEqual([`${origin}/.well-known/agent-card.json`, `${origin}/private-card.json`]);
  expect(fetcher.mock.calls[0][1]).toMatchObject({ redirect: "manual", credentials: "omit", headers: { "A2A-Version": "1.0" } });
});

it.each(["file:///tmp/x", `${origin}/?`, `${origin}/#`, `https://fixture:fixture@example.invalid`, `${origin}/white space`])("rejects unsafe endpoint before fetch: %s", async endpoint => {
  await expect(discoverA2A(endpoint)).rejects.toMatchObject({ code: "A2A_INVALID_URL" }); expect(fetcher).not.toHaveBeenCalled();
});

it("rejects a foreign RPC URL and refuses redirects without a second request", async () => {
  const value = wireCard(); value.supportedInterfaces[0].url = "https://other.invalid/rpc";
  fetcher.mockResolvedValueOnce(json(value));
  await expect(discoverA2A(origin)).rejects.toMatchObject({ code: "A2A_INVALID_URL" });
  fetcher.mockResolvedValueOnce(new Response(null, { status: 302, headers: { Location: "https://other.invalid/card" } }));
  await expect(discoverA2A(origin)).rejects.toMatchObject({ code: "A2A_REDIRECT_BLOCKED" }); expect(fetcher).toHaveBeenCalledTimes(2);
});

it.each([{ Cookie: "invalid" }, { Host: "invalid" }, { "Proxy-Authorization": "invalid" }, { "X-Key": "bad\r\nvalue" }, Object.fromEntries(Array.from({ length: 9 }, (_, n) => [`x-${n}`, "v"]))])("shares the credential header constraints", async headers => {
  await expect(discoverA2A(origin, { headers })).rejects.toMatchObject({ code: "A2A_INVALID_HEADERS" }); expect(fetcher).not.toHaveBeenCalled();
});

it("rejects legacy version and unknown required extensions", async () => {
  const old = wireCard(); old.supportedInterfaces[0].protocolVersion = "0.3";
  fetcher.mockResolvedValueOnce(json(old));
  await expect(discoverA2A(origin)).rejects.toMatchObject({ code: "A2A_UNSUPPORTED_VERSION" });
  fetcher.mockResolvedValueOnce(json({ ...wireCard(), capabilities: { streaming: true, extensions: [{ uri: "https://extension.invalid", required: true }] } }));
  await expect(discoverA2A(origin)).rejects.toMatchObject({ code: "A2A_UNSUPPORTED_EXTENSION" });
});

it("redacts reflected auth values from cards, questions and output", async () => {
  const secret = ["fixture", "header", "example"].join("-"), authorization = `Bearer ${secret}`;
  fetcher.mockResolvedValueOnce(json({ ...wireCard(), name: authorization, description: secret, skills: [{ id: "review", name: secret, description: authorization }] }));
  const discovered = await discoverA2A(origin, { headers: { Authorization: authorization } });
  expect(JSON.stringify(discovered)).not.toContain(secret);
  fetcher.mockImplementation(async (_url: string, init: RequestInit) => json(envelope(request(init).id, { message: { messageId: "m", contextId: "ctx", role: "ROLE_AGENT", parts: [{ text: `${authorization} ${secret}` }] } })));
  const onText = vi.fn(); const result = await runA2AText({ ...card, streaming: false }, "sample", { headers: () => ({ Authorization: authorization }), onText });
  expect(result.text).not.toContain(secret); expect(onText.mock.calls.flat().join(" ")).not.toContain(secret);
  expect(redactKnownHeaders(secret, { Authorization: authorization })).toBe("[REDACTED]");
});

it("withholds a bare Bearer-secret prefix across slow SSE chunks before any live publication", async () => {
  vi.useFakeTimers();
  const secret = ["prefix", "fixture", "credential"].join("-"), first = secret.slice(0, 9);
  fetcher.mockImplementation(async (_url: string, init: RequestInit) => {
    const id = request(init).id, encoder = new TextEncoder();
    return new Response(new ReadableStream({ start(controller) {
      controller.enqueue(encoder.encode(frame(id, { task: task() }) + frame(id, artifact(first))));
      setTimeout(() => { controller.enqueue(encoder.encode(frame(id, artifact(secret.slice(first.length), true)) + frame(id, statusUpdate("COMPLETED")))); controller.close(); }, 600);
    } }), { headers: { "Content-Type": "text/event-stream" } });
  });
  const onText = vi.fn(), result = runA2AText(card, "sample", { headers: () => ({ Authorization: `Bearer ${secret}` }), onText });
  await vi.advanceTimersByTimeAsync(300);
  expect(onText.mock.calls.flat().join(" ")).not.toContain(first);
  await vi.advanceTimersByTimeAsync(301);
  await expect(result).resolves.toMatchObject({ text: "[REDACTED]" });
  expect(onText.mock.calls.flat().join(" ")).not.toContain(first);
});

it("redacts an unfinished credential prefix at terminal output rather than releasing the held suffix", async () => {
  const secret = ["prefix", "fixture", "credential"].join("-");
  fetcher.mockImplementation(async (_url: string, init: RequestInit) => json(envelope(request(init).id, { task: task("COMPLETED", `safe ${secret.slice(0, 9)}`) })));
  const onText = vi.fn();
  await expect(runA2AText({ ...card, streaming: false }, "sample", { headers: () => ({ Authorization: `Bearer ${secret}` }), onText })).resolves.toMatchObject({ text: "safe [REDACTED]" });
  expect(onText).toHaveBeenLastCalledWith("safe [REDACTED]");
});

it("uses exact 1.0 methods, roles, wrapper and tenant with a plain response", async () => {
  fetcher.mockImplementation(async (_url: string, init: RequestInit) => {
    const rpc = request(init);
    expect(rpc).toMatchObject({ method: "SendMessage", params: { tenant: "tenant-1", message: { role: "ROLE_USER", parts: [{ text: "sample" }] }, configuration: { returnImmediately: true } } });
    expect(rpc.params.message.kind).toBeUndefined(); expect(rpc.params.message.messageId).toBeTruthy();
    return json(envelope(rpc.id, { task: task("COMPLETED", "reply") }));
  });
  await expect(runA2AText({ ...card, streaming: false, tenant: "tenant-1" }, "sample")).resolves.toEqual({ text: "reply", taskId: "task-1" });
});

it("parses split UTF-8, CRLF/CR/LF, heartbeat and multiple data lines", async () => {
  fetcher.mockImplementation(async (_url: string, init: RequestInit) => {
    const id = request(init).id;
    const first = JSON.stringify(envelope(id, { task: task() }), null, 2).split("\n").map(line => `data: ${line}`).join("\r\n") + "\r\n\r\n";
    return sse(": heartbeat\r\r" + first + frame(id, artifact("你好、こんにちは"), "part-1").replaceAll("\n", "\r") + frame(id, statusUpdate("COMPLETED")), 1);
  });
  const onText = vi.fn();
  await expect(runA2AText(card, "sample", { onText })).resolves.toMatchObject({ text: "你好、こんにちは" });
  expect(onText).toHaveBeenLastCalledWith("你好、こんにちは");
});

it("deduplicates identified replay, keeps legitimate repeated append, and ignores file/data parts", async () => {
  fetcher.mockImplementation(async (_url: string, init: RequestInit) => {
    const id = request(init).id, repeated = frame(id, artifact("B", true), "append-1");
    const ignored = { artifactUpdate: { taskId: "task-1", contextId: "ctx-1", artifact: { artifactId: "nontext", parts: [{ url: "file:///must-not-read" }, { data: { tool: "must-not-run" } }] }, lastChunk: true } };
    return sse(frame(id, { task: task() }) + frame(id, artifact("A")) + repeated + repeated + frame(id, artifact("B", true)) + frame(id, ignored) + frame(id, statusUpdate("COMPLETED")));
  });
  await expect(runA2AText(card, "sample")).resolves.toMatchObject({ text: "ABB" }); expect(fetcher).toHaveBeenCalledTimes(1);
});

it("queries after EOF without resending the prompt; a full artifact snapshot replaces old chunks", async () => {
  fetcher.mockImplementation(async (_url: string, init: RequestInit) => {
    const rpc = request(init);
    if (rpc.method === "SendStreamingMessage") return sse(frame(rpc.id, { task: task("WORKING", "A") }) + frame(rpc.id, artifact("B", true)));
    expect(rpc).toMatchObject({ method: "GetTask", params: { id: "task-1" } });
    return json(envelope(rpc.id, task("COMPLETED", "AB"))); // GetTask returns the direct Task.
  });
  await expect(runA2AText(card, "original")).resolves.toMatchObject({ text: "AB" });
  expect(fetcher.mock.calls.map(args => request(args[1]).method)).toEqual(["SendStreamingMessage", "GetTask"]);
});

it("awaits genuine input on the same task and excludes human waiting from active timeout", async () => {
  vi.useFakeTimers();
  let answer!: (value: string) => void;
  const onInput = vi.fn(() => new Promise<string>(resolve => { answer = resolve; }));
  const sends: any[] = [];
  fetcher.mockImplementation(async (_url: string, init: RequestInit) => {
    const rpc = request(init); sends.push(rpc);
    return json(envelope(rpc.id, { task: sends.length === 1 ? question("INPUT_REQUIRED") : task("COMPLETED", "accepted") }));
  });
  const result = runA2AText({ ...card, streaming: false }, "start", { onInput });
  await vi.advanceTimersByTimeAsync(1); expect(onInput).toHaveBeenCalledWith("More information required.", "input"); expect(sends).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(360_000); expect(sends).toHaveLength(1);
  answer("sample.txt"); await vi.advanceTimersByTimeAsync(1);
  await expect(result).resolves.toMatchObject({ text: "accepted" });
  expect(sends[1].params.message).toMatchObject({ taskId: "task-1", contextId: "ctx-1", parts: [{ text: "sample.txt" }] });
  expect(sends[1].params.message.messageId).not.toBe(sends[0].params.message.messageId);
});

it("re-reads credentials after auth and queries instead of sending auth callback text", async () => {
  let configured = false;
  const secret = ["new", "fixture", "header"].join("-");
  const onInput = vi.fn(async () => { configured = true; return "this acknowledgment must not be sent"; });
  fetcher.mockImplementation(async (_url: string, init: RequestInit) => {
    const rpc = request(init);
    if (rpc.method === "SendMessage") return json(envelope(rpc.id, { task: question("AUTH_REQUIRED") }));
    expect(rpc.method).toBe("GetTask"); expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${secret}`);
    return json(envelope(rpc.id, task("COMPLETED", `ready ${secret}`)));
  });
  const result = await runA2AText({ ...card, streaming: false }, "sample", { headers: (): Record<string, string> => configured ? { Authorization: `Bearer ${secret}` } : {}, onInput });
  expect(result.text).toBe("ready [REDACTED]"); expect(onInput).toHaveBeenCalledWith("More information required.", "auth");
  expect(fetcher.mock.calls.map(args => String(args[1]?.body)).join(" ")).not.toContain("this acknowledgment must not be sent");
});

it("asks again if the auth recheck is still blocked, and cancels on explicit decline", async () => {
  const onInput = vi.fn().mockResolvedValueOnce("configured").mockResolvedValueOnce(null);
  fetcher.mockImplementation(async (_url: string, init: RequestInit) => {
    const rpc = request(init);
    return json(envelope(rpc.id, rpc.method === "CancelTask" ? task("CANCELED") : rpc.method === "GetTask" ? question("AUTH_REQUIRED") : { task: question("AUTH_REQUIRED") }));
  });
  await expect(runA2AText({ ...card, streaming: false }, "sample", { onInput })).rejects.toMatchObject({ code: "A2A_AUTH_DECLINED", cancelConfirmed: true });
  expect(onInput).toHaveBeenCalledTimes(2);
});

it("rejects task/context mismatches and never prints remote error payloads", async () => {
  const remoteSecret = ["remote", "untrusted", "detail"].join("-");
  fetcher.mockResolvedValueOnce(json({ jsonrpc: "2.0", id: "wrong-id", error: { message: remoteSecret } }));
  const mismatch = await runA2AText({ ...card, streaming: false }, "sample").catch(error => error);
  expect(mismatch).toMatchObject({ code: "A2A_PROTOCOL_ERROR" }); expect(mismatch.message).not.toContain(remoteSecret);
  fetcher.mockImplementation(async (_url: string, init: RequestInit) => {
    const rpc = request(init);
    if (rpc.method === "CancelTask") return json(envelope(rpc.id, task("CANCELED")));
    return sse(frame(rpc.id, { task: task() }) + frame(rpc.id, { statusUpdate: { taskId: "task-1", contextId: "wrong-context", status: { state: "TASK_STATE_COMPLETED" } } }));
  });
  await expect(runA2AText(card, "sample")).rejects.toMatchObject({ code: "A2A_PROTOCOL_ERROR", cancelConfirmed: true });
});

it.each(["FAILED", "REJECTED", "CANCELED"])("does not report remote %s as completed", async state => {
  fetcher.mockImplementation(async (_url: string, init: RequestInit) => json(envelope(request(init).id, { task: task(state) })));
  await expect(runA2AText({ ...card, streaming: false }, "sample")).rejects.toMatchObject({ code: `A2A_TASK_${state}` });
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it("uses a fresh independent request for cancellation after caller abort", async () => {
  const controller = new AbortController(); let canceledSignal: AbortSignal | undefined;
  fetcher.mockImplementation(async (_url: string, init: RequestInit) => {
    const rpc = request(init);
    if (rpc.method === "CancelTask") { canceledSignal = init.signal as AbortSignal; expect(canceledSignal.aborted).toBe(false); return json(envelope(rpc.id, task("CANCELED"))); }
    return sse(frame(rpc.id, { task: task() }));
  });
  const result = runA2AText(card, "sample", { signal: controller.signal, onStatus: () => controller.abort() });
  await expect(result).rejects.toMatchObject({ code: "A2A_ABORTED", cancelConfirmed: true }); expect(canceledSignal).toBeDefined();
});

it("bounds an unconfirmed cancellation to three seconds", async () => {
  vi.useFakeTimers(); const controller = new AbortController();
  fetcher.mockImplementation(async (_url: string, init: RequestInit) => request(init).method === "CancelTask" ? new Promise<Response>(() => {}) : sse(frame(request(init).id, { task: task() })));
  const result = runA2AText(card, "sample", { signal: controller.signal, onStatus: () => controller.abort() });
  const rejection = expect(result).rejects.toMatchObject({ code: "A2A_ABORTED", cancelConfirmed: false });
  await vi.advanceTimersByTimeAsync(3001); await rejection;
});

it("bounds network stalls without exposing the thrown transport error", async () => {
  vi.useFakeTimers(); fetcher.mockImplementation(() => new Promise<Response>(() => {}));
  const result = discoverA2A(origin, { timeoutMs: 25 });
  const rejection = expect(result).rejects.toMatchObject({ code: "A2A_NETWORK_TIMEOUT" });
  await vi.advanceTimersByTimeAsync(26); await rejection;
});

it("enforces active-time, body, frame and text limits", async () => {
  vi.useFakeTimers();
  fetcher.mockImplementation(async (_url: string, init: RequestInit) => { const rpc = request(init); return json(envelope(rpc.id, rpc.method === "CancelTask" ? task("CANCELED") : { task: task() })); });
  const result = runA2AText({ ...card, streaming: false }, "sample", { onStatus: state => { if (state === "TASK_STATE_WORKING") vi.setSystemTime(Date.now() + 300001); } });
  await expect(result).rejects.toMatchObject({ code: "A2A_TIMEOUT", cancelConfirmed: true });
  fetcher.mockResolvedValueOnce(json(wireCard(), 200, { "Content-Length": "262145" }));
  await expect(discoverA2A(origin)).rejects.toMatchObject({ code: "A2A_LIMIT_EXCEEDED" });
  fetcher.mockImplementation(async () => sse("data: " + "x".repeat(262145), 4096));
  await expect(runA2AText(card, "sample")).rejects.toMatchObject({ code: "A2A_LIMIT_EXCEEDED" });
  fetcher.mockImplementation(async (_url: string, init: RequestInit) => json(envelope(request(init).id, { task: task("COMPLETED", "中".repeat(100000)) })));
  await expect(runA2AText({ ...card, streaming: false }, "sample")).rejects.toMatchObject({ code: "A2A_LIMIT_EXCEEDED" });
});

it("uses only fixed local errors for HTTP or remote JSON-RPC failures", async () => {
  fetcher.mockResolvedValueOnce(json({ error: "untrusted remote body" }, 401));
  await expect(discoverA2A(origin)).rejects.toMatchObject({ code: "A2A_AUTHENTICATION_REQUIRED", message: "A2A_AUTHENTICATION_REQUIRED" });
  fetcher.mockImplementation(async (_url: string, init: RequestInit) => json({ jsonrpc: "2.0", id: request(init).id, error: { code: -32603, message: "untrusted remote detail" } }));
  const error = await runA2AText({ ...card, streaming: false }, "sample").catch(value => value);
  expect(error).toBeInstanceOf(A2AError); expect(error.message).toBe("A2A_REMOTE_ERROR"); expect(error.cause).toBeUndefined();
});

it('does not send auth to non-loopback HTTP even when called outside credential storage',async()=>{
 await expect(discoverA2A('http://remote.example.invalid',{headers:{Authorization:'fixture-only'}})).rejects.toMatchObject({code:'A2A_INSECURE_AUTH'});expect(fetcher).not.toHaveBeenCalled();
});
it.each(['http://169.254.169.254','https://[fd00:ec2::254]','http://[::ffff:169.254.169.254]','http://metadata.google.internal'])('rejects metadata before fetch: %s',async url=>{await expect(discoverA2A(url)).rejects.toMatchObject({code:'A2A_INVALID_URL'});expect(fetcher).not.toHaveBeenCalled();});
