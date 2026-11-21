/** A remote agent may return text and ask a human; it never enters Burt's tool loop. */
import { randomUUID } from "node:crypto";
import { A2AError, discoverA2A, runA2AText, redactKnownHeaders } from "./a2a-client.js";
import type { Agent } from "./store.js";
import type { AgentRunOptions, AgentRunResult, RunEnv } from "./runner.js";

export async function runRemoteAgent(agent: Agent, prompt: string, env: RunEnv, opts: AgentRunOptions): Promise<AgentRunResult> {
  const record = (type: string, text: string, data: Record<string, unknown> = {}) => env.emit(env.store.appendEvent(opts.runId, agent.id, type, text, data));
  const headers = () => env.a2aHeaders?.(agent) ?? {};
  const streamId = randomUUID();
  let latest = "", emitted = "", ended = false, inputCount = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const flush = () => {
    clearTimeout(timer); timer = undefined;
    if (latest === emitted) return;
    const append = latest.startsWith(emitted);
    let delta = append ? latest.slice(emitted.length) : latest, first = true;
    do {
      let length = Math.min(delta.length, 4000);
      if (length < delta.length && /[\ud800-\udbff]/.test(delta[length - 1])) length--;
      record("message", delta.slice(0, length), { a2a: true, streamId, append: first ? append : true, untrusted: true });
      delta = delta.slice(length); first = false;
    } while (delta.length);
    emitted = latest;
  };
  const result = (ok: boolean, error?: string): AgentRunResult => ({ ok, text: latest, inputTokens: 0, outputTokens: 0, stopped: opts.signal.aborted, ...(error ? { error } : {}) });
  try {
    const card = await discoverA2A(agent.endpoint, { headers: headers(), signal: opts.signal });
    record("model", `${card.name} · A2A ${card.protocolVersion}`, { adapter: "a2a", usageUnknown: true });
    const response = await runA2AText(card, remotePrompt(agent, prompt, opts), {
      headers, signal: opts.signal,
      onText(snapshot) {
        if (ended || opts.signal.aborted) return;
        latest = snapshot;
        if (!timer) timer = setTimeout(flush, 250);
      },
      onStatus(state, taskId) { record("a2a_status", state, { state, remoteTaskId: taskId ?? null }); },
      async onInput(question, kind) {
        flush();
        if (opts.signal.aborted || ++inputCount > agent.maxTurns) return null;
        const { info, reply } = env.broker.request(opts.runId, "A2A", question.slice(0, 8000), {
          kind: kind === "auth" ? "agent-auth" : "agent-input", runId: opts.runId, agentId: agent.id, agentName: agent.name,
          title: opts.title, reason: kind === "auth" ? "A2A authorization required" : "A2A input required",
          rule: { source: "tool", action: "ask" }, impact: { kind: "network", filesKnown: false, files: [] },
        });
        if (env.store.isRunLive(opts.runId)) env.store.updateRun(opts.runId, { status: "awaiting" });
        record("permission_request", info.summary, { requestId: info.id, toolName: "A2A", kind: info.kind, scopes: info.scopes });
        const abort = () => { env.broker.cancel(info.id); };
        if (opts.signal.aborted) abort(); else opts.signal.addEventListener("abort", abort, { once: true });
        try {
          const answer = await reply;
          record("permission_resolved", `A2A: ${answer.decision}`, { requestId: info.id, decision: answer.decision, scope: "once", kind: info.kind });
          if (env.store.isRunLive(opts.runId)) env.store.updateRun(opts.runId, { status: env.broker.list().some(item => item.runId === opts.runId) ? "awaiting" : "running" });
          if (answer.decision !== "allow" || opts.signal.aborted) return null;
          if (kind === "auth") return ""; // Recheck credentials; never send them as a message.
          env.emit(env.store.appendEvent(opts.runId, "user", "message", redactKnownHeaders(answer.text!, headers()), { a2aInput: true, remoteAgentId: agent.id }));
          return answer.text!;
        } finally { opts.signal.removeEventListener("abort", abort); }
      },
    });
    latest = response.text; flush();
    if (opts.signal.aborted) throw new A2AError("A2A_ABORTED");
    record("agent_end", "done", { adapter: "a2a", usageUnknown: true, remoteTaskId: response.taskId ?? null });
    return result(true);
  } catch (error) {
    flush();
    // Unexpected exceptions can contain transport details; only the client's fixed errors are safe.
    const detail = error instanceof A2AError ? error.message : "A2A request failed";
    record(opts.signal.aborted ? "a2a_cancel" : "error", detail, { adapter: "a2a", ...(error instanceof A2AError ? { code: error.code, ...(error.cancelConfirmed === undefined ? {} : { cancelConfirmed: error.cancelConfirmed }) } : {}) });
    record("agent_end", opts.signal.aborted ? "stopped" : "failed", { adapter: "a2a", usageUnknown: true });
    return result(false, detail);
  } finally { ended = true; clearTimeout(timer); }
}

/** Send conversational text only, never local tool results, credentials or a workspace path. */
export function remotePrompt(agent: Agent, prompt: string, opts: AgentRunOptions): string {
  const history = (opts.history ?? []).flatMap(message => {
    const text = typeof message.content === "string" ? message.content : message.content.filter(part => part.type === "text").map(part => part.text).join("\n");
    return text ? [`${message.role}: ${text}`] : [];
  }).join("\n\n");
  const context = [agent.prompt, opts.extraSystem, history].filter(Boolean).join("\n\n");
  const clip = (text: string, maxBytes: number, tail = false) => {
    const points = [...text]; if (tail) points.reverse();
    const kept = []; let bytes = 0;
    for (const point of points) { bytes += Buffer.byteLength(point); if (bytes > maxBytes) break; kept.push(point); }
    return (tail ? kept.reverse() : kept).join("");
  };
  const request = clip(prompt, 60_000), shared = clip(context, 64 * 1024 - Buffer.byteLength(request) - 2, true);
  return `${shared ? shared + "\n\n" : ""}${request}`;
}
