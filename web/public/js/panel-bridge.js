// The only messages accepted from an opaque-origin panel. No generic fetch/RPC proxy.
export function createPanelBridge({ frame, nonce, apis, read, active, now = Date.now }) {
  let closed = false, busy = false, windowStart = now(), count = 0;
  const seen = new Set();
  const post = value => { if (!closed && active()) frame.contentWindow?.postMessage(value.type === 'burt.update' ? value : { ...value, nonce }, '*'); };
  return {
    close() { closed = true; },
    update() { post({ type: 'burt.update' }); },
    async receive(event) {
      if (closed || !active() || event.source !== frame.contentWindow || event.origin !== 'null') return;
      const m = event.data;
      if (!m || typeof m !== 'object' || m.type !== 'burt.request' || m.nonce !== nonce || typeof m.id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(m.id) || seen.has(m.id)) return;
      if (now() - windowStart >= 1000) { windowStart = now(); count = 0; }
      if (++count > 12) return;
      if (seen.size >= 256) seen.delete(seen.values().next().value);
      seen.add(m.id);
      const reply = result => post({ type: 'burt.response', id: m.id, ...result });
      if (!apis.includes(m.api) || !['workspace.selection', 'run.events'].includes(m.api) || m.params !== undefined && (m.params === null || typeof m.params !== 'object' || Array.isArray(m.params) || Object.keys(m.params).length)) { reply({ error: 'denied' }); return; }
      if (busy) { reply({ error: 'busy' }); return; }
      busy = true;
      try { const data = await read(m.api); reply({ data }); }
      catch { reply({ error: 'revoked' }); }
      finally { busy = false; }
    },
  };
}
