import { h, icon } from "./api.js";
import { formatText, tr } from "./i18n.js";

const prefix = "burt-chat-order:";
const gripDots = [8, 16].flatMap(cx => [6, 12, 18].map(cy => ({ tag: "circle", cx, cy, r: 1.35 })));

export function chatOrdering(root, render) {
  const fallback = new Map();
  const announcement = h("span", { class: "sr-only", role: "status" });
  let gesture, repaint = false, scrollFrame;

  function ids(scope) {
    try {
      const saved = JSON.parse(localStorage.getItem(prefix + scope));
      if (!fallback.has(scope) && Array.isArray(saved)) {
        return [...new Set(saved.filter(id => typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id)))];
      }
    } catch { /* Keep using the order in this window. */ }
    return fallback.get(scope) ?? [];
  }

  function sort(scope, entries) {
    const order = ids(scope);
    if (!order.length) return entries;
    const rank = new Map(order.map((id, index) => [id, index]));
    return [...entries].sort((a, b) => (rank.get(a.id) ?? order.length) - (rank.get(b.id) ?? order.length));
  }

  function move(row, target, after) {
    if (!target || target === row) return;
    const group = row.parentElement;
    const scope = group.dataset.chatOrder;
    const visible = [...group.querySelectorAll(":scope > [data-order-chat]")].map(el => el.dataset.orderChat);
    const order = ids(scope);
    const id = row.dataset.orderChat;
    const index = visible.indexOf(id);
    const next = visible.filter(value => value !== id);
    const to = next.indexOf(target.dataset.orderChat) + Number(after);
    if (index === to) return;
    next.splice(to, 0, id);
    const visibleIds = new Set(visible);
    let i = 0;
    // Replace only visible slots so paginated or currently hidden chats keep their places.
    const saved = [...new Set([...order, ...visible])].map(value => visibleIds.has(value) ? next[i++] : value);
    try {
      localStorage.setItem(prefix + scope, JSON.stringify(saved));
      fallback.delete(scope);
    } catch { fallback.set(scope, saved); }
    announcement.textContent = formatText(tr("已将 {title} 移到第 {position} 位。", "Moved {title} to position {position}."), {
      title: row.querySelector("a").title || row.querySelector("strong")?.textContent, position: to + 1,
    });
    repaint = true;
  }

  function findTarget(event) {
    const { row, group } = gesture;
    const element = document.elementFromPoint(event.clientX, event.clientY)?.closest("[data-order-chat]");
    const target = element?.parentElement === group && element !== row ? element : undefined;
    const bounds = target?.getBoundingClientRect();
    setTarget(target, bounds && event.clientY >= bounds.top + bounds.height / 2);
  }

  function setTarget(target, after) {
    gesture.target?.removeAttribute("data-chat-drop");
    gesture.target = target;
    gesture.after = after;
    if (target) target.dataset.chatDrop = after ? "after" : "before";
  }

  function scrollable(group) {
    for (let el = group.parentElement; el; el = el.parentElement) {
      if (el.scrollHeight > el.clientHeight && /^(auto|scroll)$/.test(getComputedStyle(el).overflowY)) return el;
    }
    return null;
  }

  function scroll() {
    const { point, scroller } = gesture;
    if (point && scroller) {
      const rect = scroller.getBoundingClientRect();
      const top = Math.max(0, rect.top), bottom = Math.min(innerHeight, rect.bottom);
      if (point.clientX >= rect.left && point.clientX <= rect.right &&
          point.clientY >= top && point.clientY <= bottom) {
        const delta = point.clientY < top + 28 ? -8 : point.clientY > bottom - 28 ? 8 : 0;
        if (delta) { scroller.scrollTop += delta; findTarget(point); }
      }
    }
    scrollFrame = requestAnimationFrame(scroll);
  }

  function activate() {
    gesture.active = true;
    gesture.row.dataset.chatDragging = "";
    scrollFrame = requestAnimationFrame(scroll);
  }

  function finish(commit = false) {
    if (!gesture) return;
    const { row, handle, pointer, active, target, after, timer } = gesture;
    gesture = undefined;
    clearTimeout(timer);
    cancelAnimationFrame(scrollFrame);
    delete row.dataset.chatDragging;
    target?.removeAttribute("data-chat-drop");
    if (handle.hasPointerCapture(pointer)) handle.releasePointerCapture(pointer);
    if (commit && active) move(row, target, after);
    if (repaint) { repaint = false; render(); }
  }

  function start(event) {
    if (gesture || !event.isPrimary || event.button !== 0) return;
    const handle = event.currentTarget;
    const row = handle.parentElement;
    const group = row.parentElement;
    gesture = { row, group, handle, pointer: event.pointerId, origin: event, scroller: scrollable(group) };
    handle.setPointerCapture(event.pointerId);
    if (event.pointerType === "touch") gesture.timer = setTimeout(activate, 300);
  }

  function track(event) {
    if (gesture?.pointer !== event.pointerId) return;
    if (!gesture.active) {
      const { origin } = gesture;
      if (Math.hypot(event.clientX - origin.clientX, event.clientY - origin.clientY) < 7) return;
      if (origin.pointerType === "touch") { finish(); return; }
      activate();
    }
    gesture.point = event;
    findTarget(event);
  }

  function keyboard(event) {
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    if (gesture) return;
    event.preventDefault();
    const row = event.currentTarget.parentElement;
    const after = event.key === "ArrowDown";
    move(row, after ? row.nextElementSibling : row.previousElementSibling, after);
    if (repaint) { repaint = false; render(); }
  }

  root.addEventListener("keydown", event => {
    if (event.key === "Escape" && gesture) { event.preventDefault(); event.stopPropagation(); finish(); }
  }, true);
  // A native window or iframe can release capture while the pointer is still down.
  // Keep tracking that pointer in the document until it is released or leaves.
  document.addEventListener("pointermove", track);
  document.addEventListener("pointerup", event => {
    if (gesture?.pointer !== event.pointerId) return;
    if (gesture.active) findTarget(event);
    finish(true);
  });
  document.addEventListener("pointercancel", event => { if (gesture?.pointer === event.pointerId) finish(); });
  document.addEventListener("pointerout", event => {
    if (gesture?.pointer === event.pointerId && !event.relatedTarget) finish();
  });
  document.addEventListener("visibilitychange", () => { if (document.hidden) finish(); });
  window.addEventListener("blur", () => finish());
  window.addEventListener("storage", event => {
    if (event.key?.startsWith(prefix)) { fallback.delete(event.key.slice(prefix.length)); render(); }
  });

  return {
    announcement, ids, sort, cancel: () => finish(),
    defer() { if (!gesture) return false; repaint = true; return true; },
    row(id, title, link, focusAttrs, canMove) {
      const tip = tr("拖动或按 ↑ ↓ 调整顺序", "Drag or press ↑ ↓ to reorder");
      const label = formatText(tr("调整 {title} 的顺序", "Reorder {title}"), { title });
      return h("div", { class: "chat-order-row", "data-order-chat": id }, canMove ? h("button", {
        type: "button", class: "chat-order-grip", title: tip, "aria-label": label + " · " + tip,
        onpointerdown: start, oncontextmenu: event => event.preventDefault(),
        onkeydown: keyboard, ...focusAttrs,
      }, icon(gripDots, 14)) : null, link);
    },
  };
}
