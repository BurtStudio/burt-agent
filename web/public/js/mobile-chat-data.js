// Pure group-chat data joins; user/model text is never translated here.
import { foldA2AMessages } from "./a2a-messages.js";
export function mergeRunEvents(current, incoming, runId) {
  const bySequence = new Map();
  for (const event of [...current, ...incoming]) {
    if (event?.runId !== runId || !Number.isSafeInteger(event.seq) || event.seq < 1) continue;
    bySequence.set(event.seq, event);
  }
  return [...bySequence.values()].sort((a, b) => a.seq - b.seq);
}

export function messagesWithModels(events) {
  const models = new Map();
  return foldA2AMessages([...events].sort((a, b) => a.seq - b.seq)).map(event => {
    const key = `${event.runId || ""}\0${event.agentId}`;
    if (event.type === "model") {
      const model = typeof event.data?.model === "string" ? event.data.model.trim() : "";
      models.set(key, model || null);
    }
    return { event, model: event.type === "message" && event.agentId !== "user" ? models.get(key) ?? null : null };
  });
}

export function pendingForRun(pending, runId) {
  return runId ? pending.filter(item => item?.runId === runId) : [];
}

export function activeGroupRun(run) {
  return !!run && run.live !== false && run.endedAt == null && ["running", "awaiting"].includes(run.status);
}
