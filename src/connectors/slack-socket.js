/** User-owned Slack Socket Mode connection. No inbound port or relay server. */
export async function watchSlackSocket({ token, teamId, fetchImpl = globalThis.fetch, WebSocketImpl = globalThis.WebSocket,
  signal, onChange, onReady, onError, state }) {
  if (signal.aborted) return;
  if (!WebSocketImpl) throw new Error('Socket Mode requires a Node runtime with WebSocket support.');
  const response = await fetchImpl('https://slack.com/api/apps.connections.open', {
    method: 'POST', redirect: 'error', headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)])
  });
  if (!response.ok) throw new Error('Slack socket authorization failed.');
  const data = await response.json();
  if (signal.aborted) return;
  if (data.ok !== true || typeof data.url !== 'string') throw new Error('Slack socket authorization failed.');
  const url = new URL(data.url);
  if (url.protocol !== 'wss:' || !url.hostname.endsWith('.slack.com') || url.username || url.password) throw new Error('Unexpected Slack socket endpoint.');
  const socket = new WebSocketImpl(url.href);
  let ready = false;
  const timeout = setTimeout(() => onError(), 20_000); timeout.unref?.();
  const close = () => { clearTimeout(timeout); socket.close(); };
  signal.addEventListener('abort', close, { once: true });
  socket.addEventListener('error', () => { if (!signal.aborted) onError(); });
  socket.addEventListener('close', () => { clearTimeout(timeout); if (!signal.aborted) onError(); });
  socket.addEventListener('message', event => {
    if (signal.aborted) return;
    try {
      if (typeof event.data !== 'string' || event.data.length > 1024 * 1024) return;
      const envelope = JSON.parse(event.data);
      if (envelope.type === 'hello') {
        clearTimeout(timeout);
        if (!ready) {
          ready = true;
          Promise.resolve(onReady()).then(success => {
            if (success !== false && state && !signal.aborted) {
              const ledger = state.read(`slack:${teamId}`, []);
              state.write(`slack:${teamId}`, ledger.map(item => ({ ...item, pending: false })));
            }
          }).catch(onError);
        }
        return;
      }
      if (envelope.type === 'disconnect') { onError(); return; }
      const relevant = ready && envelope.type === 'events_api' && envelope.payload?.team_id === teamId;
      const id = envelope.payload?.event_id || envelope.envelope_id;
      let ledger = state?.read(`slack:${teamId}`, []) || [];
      const prior = ledger.find(item => item.id === id);
      const process = relevant && (!prior || prior.pending);
      if (process && state) {
        ledger = ledger.filter(item => item.id !== id && Date.now() - item.at < 7 * 86400000).slice(-1999);
        ledger.push({ id, at: Date.now(), pending: true }); state.write(`slack:${teamId}`, ledger);
      }
      // The provider ACK follows a durable local invalidation, not completion of a slow API read.
      if (typeof envelope.envelope_id === 'string') socket.send(JSON.stringify({ envelope_id: envelope.envelope_id }));
      if (process) Promise.resolve(onChange()).then(success => {
        if (success !== false && state && !signal.aborted) {
          const current = state.read(`slack:${teamId}`, []);
          state.write(`slack:${teamId}`, current.map(item => item.id === id ? { ...item, pending: false } : item));
        }
      }).catch(onError);
    } catch { onError(); }
  });
  if (signal.aborted) close();
}
