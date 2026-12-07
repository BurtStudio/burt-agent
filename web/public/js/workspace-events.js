import { projectPath } from "./api.js";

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
  if (source || !visible() || !listeners.size) return;
  source = new EventSource(projectPath("/api/workspace/stream"));
  source.onmessage = message => {
    const event = JSON.parse(message.data);
    if (event.type === "resync") ready = true;
    emit(event);
  };
  source.onerror = () => { ready = false; }; // EventSource reconnects; the server sends a fresh snapshot signal.
  timer = setInterval(() => { if (visible()) emit({ type: "resync", fallback: true }); }, 30_000);
}
const visible = () => !document.hidden && !window.frameElement?.hidden;
function visibilityChanged() {
  if (visible()) start();
  else { stop(); emit({ type: "pause" }); }
}
document.addEventListener("visibilitychange", visibilityChanged);
if (window.frameElement) new MutationObserver(visibilityChanged)
  .observe(window.frameElement, { attributes: true, attributeFilter: ["hidden"] });
export function listenWorkspaceEvents(listener) {
  listeners.add(listener);
  if (ready && visible()) queueMicrotask(() => listener({ type: "resync" }));
  start();
  return () => { listeners.delete(listener); if (!listeners.size) stop(); };
}
