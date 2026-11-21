// One app-wide connection, shared by the workspace and approval badge.
const listeners = new Set();
let source = null, timer = null, ready = false;
function emit(event) {
  for (const listener of listeners) Promise.resolve().then(() => listener(event)).catch(() => console.warn("Workspace update failed"));
}
function stop() {
  source?.close(); source = null; ready = false; clearInterval(timer); timer = null;
}
function start() {
  if (source || document.hidden || !listeners.size) return;
  source = new EventSource("/api/workspace/stream");
  source.onmessage = message => {
    const event = JSON.parse(message.data);
    if (event.type === "resync") ready = true;
    emit(event);
  };
  source.onerror = () => { ready = false; }; // EventSource reconnects; the server sends a fresh snapshot signal.
  timer = setInterval(() => { if (!document.hidden) emit({ type: "resync", fallback: true }); }, 30_000);
}
document.addEventListener("visibilitychange", () => {
  if (document.hidden) { stop(); emit({ type: "pause" }); } else start();
});
export function listenWorkspaceEvents(listener) {
  listeners.add(listener);
  if (ready && !document.hidden) queueMicrotask(() => listener({ type: "resync" }));
  start();
  return () => { listeners.delete(listener); if (!listeners.size) stop(); };
}
