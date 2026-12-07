// Light / dark / follow-system. The resolved theme lives on <html data-theme>.
const KEY = "burt-theme";
const media = window.matchMedia("(prefers-color-scheme: dark)");
const listeners = new Set();

export function themePref() {
  try {
    const v = localStorage.getItem(KEY);
    if (v === "light" || v === "dark" || v === "system") return v;
  } catch {}
  return "system";
}

export function resolvedTheme() {
  const pref = themePref();
  return pref === "system" ? (media.matches ? "dark" : "light") : pref;
}

function apply() {
  const theme = resolvedTheme();
  document.documentElement.dataset.theme = theme;
  for (const fn of listeners) fn(theme);
}

export function setThemePref(pref) {
  try { localStorage.setItem(KEY, pref); } catch {}
  apply();
}

/** Flip between light and dark (leaves "system" mode). */
export function toggleTheme() {
  setThemePref(resolvedTheme() === "dark" ? "light" : "dark");
}

export function onThemeChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

media.addEventListener("change", () => {
  if (themePref() === "system") apply();
});
window.addEventListener("storage", event => {
  if (event.key === KEY) apply();
});

apply();
