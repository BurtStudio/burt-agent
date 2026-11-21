import { getJson, h } from './api.js';
import { tr, lang } from './i18n.js';
import { registerView } from './views.js';
import { listenWorkspaceEvents } from './workspace-events.js';
import { createPanelBridge } from './panel-bridge.js';
import { workspaceSelection } from './workspace.js';
import { onThemeChange, resolvedTheme } from './theme.js';

let chat, tabs, bar, host, page, panels = [], chosen = '', view = '', sub = '', runId = '';
let stop, bridge, frame, abort, generation = 0, loaded = false, blocked = false;
const key = p => `${p.pluginId}:${p.id}`;
function unmount() { bridge?.close(); bridge = null; frame?.remove(); frame = null; loaded = false; }
function status(message, target) { blocked = true; unmount(); target.replaceChildren(h('div', { class: 'status' }, message)); }
function mount(p, target) {
  unmount(); host.replaceChildren(); page.replaceChildren();
  const nonce = crypto.randomUUID(), prefix = `/api/plugins/${encodeURIComponent(p.pluginId)}/panels/${encodeURIComponent(p.id)}`;
  frame = h('iframe', { title: p.title, sandbox: 'allow-scripts', referrerpolicy: 'no-referrer', class: 'plugin-frame', src: `${prefix}/document?digest=${encodeURIComponent(p.digest)}` });
  const current = frame;
  bridge = createPanelBridge({ frame, nonce, apis: p.apis, active: () => loaded && !document.hidden && current === frame && current.isConnected && !current.closest('[hidden]'),
    read: async api => {
      let data;
      try { data = await getJson(`${prefix}/context?digest=${encodeURIComponent(p.digest)}&api=${encodeURIComponent(api)}&runId=${encodeURIComponent(runId)}`, { signal: abort?.signal }); }
      catch (e) { if (current === frame && e.name !== 'AbortError') status(tr('此面板未启用，或文件变化后需要重新确认权限。', 'This panel is disabled, or its files changed and need permission review.'), target); throw e; }
      return api === 'workspace.selection' ? workspaceSelection() : data;
    },
  });
  frame.addEventListener('load', () => {
    if (loaded) { status(tr('面板发生跳转，权限已撤销。重新打开面板可恢复。', 'Panel navigated; access revoked. Reopen the panel to restore it.'), target); return; }
    loaded = true;
    frame.contentWindow.postMessage({ type: 'burt.init', nonce, apis: p.apis, language: lang(), theme: resolvedTheme() }, '*');
  });
  target.append(frame);
}
function choose(id) { blocked = false; chosen = id; render(); }
function render() {
  if (!tabs || document.hidden) return;
  const workspace = view === 'workspace', list = panels.filter(p => p.location === (workspace ? 'workspace' : 'page'));
  const selected = workspace ? list.find(p => key(p) === chosen) : list.find(p => key(p) === sub);
  tabs.hidden = !list.length;
  bar.hidden = !list.length;
  tabs.replaceChildren(...[h('button', { class: 'subtab', role: 'tab', 'aria-selected': String(!selected), onclick: () => choose('') }, tr('对话', 'Chat')),
    ...list.map(p => h('button', { class: 'subtab', role: 'tab', 'data-panel-key':key(p), 'aria-selected': String(p === selected), onclick: () => choose(key(p)) }, p.icon, ' ', p.title))]);
  for (const b of tabs.querySelectorAll('button')) { b.tabIndex = b.getAttribute('aria-selected') === 'true' ? 0 : -1; }
  chat.hidden = workspace && !!selected; host.hidden = !workspace || !selected;
  if (!selected) {
    unmount();
    if (!workspace) page.replaceChildren(h('h1', {}, tr('插件面板', 'Plugin panels')), h('div', { class: 'status' }, tr('此面板未启用，或文件变化后需要重新确认权限。', 'This panel is disabled, or its files changed and need permission review.')), h('a', { class: 'btn', href: '#skills' }, tr('管理插件', 'Manage plugins')));
    return;
  }
  if (!blocked) mount(selected, workspace ? host : page);
}
async function refresh() {
  if (document.hidden || !['workspace','panels'].includes(view)) return;
  const version = generation;
  try {
    const result = await getJson('/api/plugins/panels', { signal: abort.signal });
    if (version !== generation || document.hidden) return;
    const changed = JSON.stringify(result.panels) !== JSON.stringify(panels); panels = result.panels;
    if (changed || !frame && (chosen || view === 'panels')) render();
  } catch (e) { if (e.name !== 'AbortError' && view === 'panels') page.replaceChildren(h('div', { class: 'status err' }, tr('读取插件面板失败', 'Could not load plugin panels'))); }
}
function start() {
  if (document.hidden || !['workspace','panels'].includes(view)) return;
  abort = new AbortController();
  stop = listenWorkspaceEvents(event => {
    if (document.hidden) return;
    if (event.type === 'resync' || event.type === 'activity' && event.reason === 'channels') refresh();
    if (event.type === 'run_event' && event.runId === runId || event.type === 'resync') bridge?.update();
  });
  refresh(); render();
}
export function panelRoute(next, selected) {
  generation++; stop?.(); stop = null; abort?.abort(); unmount(); blocked = false; view = next; sub = selected ?? '';
  if (next === 'workspace') runId = sub;
  if (chat) { chat.hidden = false; host.hidden = true; tabs.hidden = true; bar.hidden = true; }
  start();
}
export function initPanels() {
  const aside = document.getElementById('agent');
  chat = h('div', { class: 'plugin-chat' }, ...aside.childNodes);
  tabs = h('div', { class: 'subtabs plugin-tabs', role: 'tablist', 'aria-label': tr('工作台面板', 'Workspace panels') });
  bar = h('div', { class:'plugin-tab-row' }, tabs, h('button', { class:'btn plugin-drawer-close', 'aria-label':tr('关闭面板抽屉', 'Close panel drawer'), onclick:() => document.getElementById('toggle-agent').click() }, '×'));
  host = h('div', { class: 'plugin-host', hidden: true });
  aside.append(bar, chat, host); page = document.getElementById('view-panels');
  document.getElementById('toggle-agent').addEventListener('click', () => { if (aside.hidden) unmount(); else render(); });
  tabs.addEventListener('keydown', e => {
    if (!['ArrowLeft','ArrowRight','Home','End'].includes(e.key)) return;
    const buttons = [...tabs.querySelectorAll('button')], index = buttons.indexOf(document.activeElement);
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? buttons.length-1 : (index + (e.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length;
    e.preventDefault(); buttons[next]?.click(); tabs.querySelectorAll('button')[next]?.focus();
  });
  window.addEventListener('message', e => bridge?.receive(e));
  document.addEventListener('burt:selection', () => bridge?.update());
  onThemeChange(() => { if (frame && !document.hidden) render(); });
  document.addEventListener('visibilitychange', () => { generation++; stop?.(); stop = null; abort?.abort(); unmount(); if (!document.hidden) start(); });
}
registerView('panels', {});
