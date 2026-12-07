// Same-origin API helpers. Auth (Basic) and Origin are handled by the browser.
import { translateError } from "./i18n.js";

export const projectPrefix = location.pathname.match(/^\/projects\/(?:current|[0-9a-f-]{36})(?=\/)/)?.[0] ?? "";
export const projectPath = path => projectPrefix + path;
export const workspaceStorageKey = key => projectPrefix && projectPrefix !== "/projects/current" ? key + projectPrefix : key;

function responseError(data, status) {
  const error = new Error(translateError(data.error || `HTTP ${status}`));
  error.status = status;
  return error;
}

export async function getJson(path, { signal } = {}) {
  const r = await fetch(projectPath(path), { signal, headers: { Accept: "application/json" } });
  const data = await r.json().catch(() => ({}));
  if (!r.ok || data.error) throw responseError(data, r.status);
  return data;
}

export async function sendJson(path, body, method = "POST") {
  const r = await fetch(projectPath(path), {
    method,
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(body),
  });
  if (r.status === 204) return {};
  const data = await r.json().catch(() => ({}));
  if (!r.ok || data.error || data.ok === false) throw responseError(data, r.status);
  return data;
}

/** Read a text/event-stream response, calling onEvent for each `data:` JSON payload. */
export async function readSse(res, onEvent) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const blocks = buffer.split("\n\n");
    buffer = blocks.pop() ?? "";
    for (const block of blocks) {
      const line = block.trim();
      if (!line.startsWith("data:")) continue;
      let event;
      try { event = JSON.parse(line.slice(5).trim()); } catch { continue; }
      await onEvent(event);
    }
  }
}

export const PROJECT_SIDEBAR_KEY = "burt-project-sidebar";

/** Small DOM helper: h("div", { class: "x", onclick }, child, "text") */
export function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v);
    else if (k === "text") el.textContent = v;
    else if (k === "value" && tag === "textarea") el.value = String(v);
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

/** Inline stroke icon from path data. */
export function icon(paths, size = 16) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  for (const d of paths) {
    const p = document.createElementNS(ns, typeof d === "string" ? "path" : d.tag);
    for (const [key, value] of Object.entries(typeof d === "string" ? { d } : d)) if (key !== "tag") p.setAttribute(key, String(value));
    svg.append(p);
  }
  return svg;
}

export const ICONS = {
  // Exact path assets from the v3 design snapshot.
  arrow: ["M7 17L17 7", "M8 7h9v9"],
  flask: ["M9 3h6", "M10 3v6l-5 9a2 2 0 0 0 1.8 3h10.4a2 2 0 0 0 1.8-3l-5-9V3", "M7.5 15h9"],
  git: [{tag:"circle",cx:6,cy:5,r:2},{tag:"circle",cx:6,cy:19,r:2},{tag:"circle",cx:18,cy:12,r:2},"M6 7v10","M6 7c0 3 4 5 10 5"],
  panel: [{tag:"rect",x:3,y:4,width:18,height:16,rx:3},"M9 4v16"],
  chevron: ["M9 6l6 6-6 6"],
  folder: ["M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"],
  file: ["M6 3h8l4 4v14H6z", "M14 3v4h4"],
  close: ["M6 6l12 12M18 6L6 18"],
  more: [{ tag: "circle", cx: 5, cy: 12, r: 1 }, { tag: "circle", cx: 12, cy: 12, r: 1 }, { tag: "circle", cx: 19, cy: 12, r: 1 }],
  trash: ["M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5m4-5v5"],
  shield: ["M12 3l8 4v5c0 5-3.5 8-8 9-4.5-1-8-4-8-9V7z"],
  diff: ["M12 5v14M5 12h14"],
};
