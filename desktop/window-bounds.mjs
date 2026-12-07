const clamp = (value, low, high) => Math.max(low, Math.min(value, high));
// The web client switches to mobile navigation at 760 CSS pixels. Leave room for window chrome.
const DESKTOP_MIN_WIDTH = 800;

export function isWindowBounds(bounds) {
  return bounds && ["x", "y", "width", "height"].every(key => Number.isSafeInteger(bounds[key])) &&
    bounds.width > 0 && bounds.height > 0;
}

export function minimumWindowSize(area) {
  return { minWidth: Math.min(DESKTOP_MIN_WIDTH, area.width), minHeight: Math.min(480, area.height) };
}

export function sameWindowSize(a, b) {
  return a.width === b.width && a.height === b.height;
}

export function sameWindowBounds(a, b) {
  return sameWindowSize(a, b) && a.x === b.x && a.y === b.y;
}

export function fillsWindowArea(bounds, area, menuInset) {
  // AppKit can reserve the menu bar on a second display without reporting it in that display's work area.
  return bounds.x === area.x && bounds.width === area.width && bounds.y + bounds.height === area.y + area.height &&
    (bounds.y === area.y || bounds.y - area.y === menuInset);
}

/** Use the work area's absolute coordinates, including non-primary display origins. */
export function fitWindowBounds(bounds, area) {
  const { minWidth, minHeight } = minimumWindowSize(area);
  const width = clamp(bounds.width, minWidth, area.width);
  const height = clamp(bounds.height, minHeight, area.height);
  return {
    x: clamp(bounds.x, area.x, area.x + area.width - width),
    y: clamp(bounds.y, area.y, area.y + area.height - height),
    width,
    height,
  };
}

export function initialWindowBounds(area, saved, { fillWidth = false } = {}) {
  if (isWindowBounds(saved?.bounds)) {
    if (saved.filled) return { ...area };
    const bounds = fillWidth ? { ...saved.bounds, x: area.x, width: area.width } : saved.bounds;
    return fitWindowBounds(bounds, area);
  }
  if (area.height > area.width) return { ...area };
  const width = fillWidth ? area.width : Math.min(1440, area.width);
  const height = Math.min(960, area.height);
  return {
    x: area.x + Math.floor((area.width - width) / 2),
    y: area.y + Math.floor((area.height - height) / 2),
    width,
    height,
  };
}

export function preferredMacDisplay(displays, primaryId, preferred) {
  return preferred.id !== primaryId ? preferred : displays.find(display => display.id !== primaryId) ?? preferred;
}

/** A receipt is auxiliary UI. Keep it on the secondary display's usable area. */
export function receiptWindowBounds(displays, primaryId) {
  const display = displays.find(candidate => candidate.id !== primaryId);
  if (!display) return null;
  const area = display.workArea;
  const width = Math.min(428, area.width);
  const height = Math.min(540, area.height);
  return {
    x: area.x + Math.floor((area.width - width) / 2),
    y: area.y + Math.floor((area.height - height) / 2),
    width,
    height,
  };
}
