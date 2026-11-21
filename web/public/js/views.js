// Registry of top-level views beyond the workspace. Each entry: { init(meta), show(sub) }.
// Views register themselves by importing this module and adding to VIEWS.
export const VIEWS = {};

export function registerView(name, impl) {
  VIEWS[name] = impl;
}
