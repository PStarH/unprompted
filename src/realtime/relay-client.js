import { relayFetch } from './relay-fetch.js';
import fs from 'node:fs';
import { createHash } from 'node:crypto';

export function accountBinding(connector, account) {
  return createHash('sha256').update(`${connector}\0${account}`).digest('hex');
}

export function relayURL(value) {
  const url = new URL(value);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (!(url.protocol === 'https:' || (url.protocol === 'http:' && local)) || url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new Error('Relay URL must be an HTTPS origin.');
  return url;
}

export function loadRelayClient(file = process.env.UNPROMPTED_REALTIME_CONFIG) {
  if (!file) return null;
  const stat = fs.statSync(file);
  if (!stat.isFile() || stat.size > 128 * 1024) throw new Error('Invalid realtime configuration.');
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  relayURL(config.url);
  if (config.managementToken != null && (typeof config.managementToken !== 'string' || !/^[A-Za-z0-9._~-]{32,256}$/.test(config.managementToken)) || typeof config.token !== 'string' || !/^[A-Za-z0-9._~-]{32,256}$/.test(config.token) || !Array.isArray(config.sources) || config.sources.length > 100 || config.sources.some(source =>
    !/^[a-zA-Z0-9_-]{16,80}$/.test(source.route) || !/^[a-f0-9]{64}$/.test(source.binding) || typeof source.connector !== 'string')) throw new Error('Invalid realtime configuration.');
  return config;
}

export function relayWatchFor(connector, config) {
  if (!config) return null;
  const account = connector.account?.id || connector.config?.accountEmail;
  if (!account) return null;
  const binding = accountBinding(connector.id, account);
  const sources = config.sources.filter(source => source.connector === connector.id && source.binding === binding);
  if (!sources.length) return null;
  return options => watchRelay({ ...options, config, sources });
}

/** Long-poll the user's relay, never repeatedly query a provider for changes. */
export async function watchRelay({ config, sources, signal, onReady, onChange, onStatus, state, fetchImpl = relayFetch }) {
  const consumer = state ? createHash('sha256').update(state.identity()).update(JSON.stringify([...new Set(sources.map(source => source.binding))].sort())).digest('hex') : null;
  const saved = consumer ? state.read(`relay:${consumer}`, {}) : {};
  let epoch = saved.epoch || '', revision = saved.revision || 0, ready = false;
  while (!signal.aborted) {
    const url = new URL('/v1/events', relayURL(config.url));
    url.searchParams.set('epoch', epoch); url.searchParams.set('after', String(revision));
    const response = await fetchImpl(url, { headers: { authorization: `Bearer ${config.token}` }, redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(35_000)]) });
    if (!response.ok) throw new Error('Relay connection unavailable.');
    let text = '', size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > 256 * 1024) throw new Error('Relay response exceeded its limit.');
      text += Buffer.from(chunk).toString('utf8');
    }
    const data = JSON.parse(text);
    if (typeof data.epoch !== 'string' || !Number.isSafeInteger(data.revision) || data.revision < 0 ||
        !Array.isArray(data.changes) || !Array.isArray(data.routes) || sources.some(source =>
          !data.routes.some(route => route.id === source.route && route.binding === source.binding))) throw new Error('Relay account binding does not match.');
    if (signal.aborted) return;
    const matching = data.changes.filter(change => sources.some(source => source.route === change.route && source.binding === change.binding));
    const notified = matching.length > 0;
    const subscriptions = sources.map(source => data.routes.find(route => route.id === source.route).subscription);
    onStatus?.({ subscriptionManagement: subscriptions.some(s => s?.management === 'desktop') ? 'desktop' : 'operator',
      subscriptionState: subscriptions.some(s => s?.state === 'expired') ? 'expired' : subscriptions.some(s => s?.state === 'failed') ? 'failed' : subscriptions.every(s => s?.state === 'active') ? 'active' : 'unverified',
      subscriptionExpiresAt: subscriptions.map(s => s?.expiresAt).filter(value => Number.isFinite(Date.parse(value))).sort()[0] || null });
    const lifecycle = [...new Set(matching.flatMap(change => change.lifecycle || []))];
    const delivery = { ...(lifecycle.length ? { lifecycle, recovery: matching.every(change => change.lifecycle?.length) } : {}), observedAt: matching.map(change => change.observedAt).filter(value => Number.isFinite(Date.parse(value))).sort().at(-1) || null };
    // Persist pending invalidation before scheduling a provider read. ACK only a completed incremental catch-up.
    if (consumer) state.write(`relay:${consumer}`, { epoch, revision, pending: { epoch: data.epoch, revision: data.revision } });
    const first = !ready;
    if (!ready) { ready = true; if (await onReady() === false) throw new Error('Source catch-up failed.'); }
    if (notified && await onChange(delivery) === false) throw new Error('Source catch-up failed.');
    else if (!first && !notified && data.epoch !== epoch && await onChange({ recovery: true }) === false) throw new Error('Source catch-up failed.');
    if (signal.aborted) return;
    if (consumer && data.acknowledgements === true) {
      const response = await fetchImpl(new URL('/v1/ack', relayURL(config.url)), { method: 'POST', redirect: 'error',
        headers: { authorization: `Bearer ${config.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ consumer, epoch: data.epoch, revision: data.revision,
          routes: sources.map(source => ({ id: source.route, binding: source.binding })) }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]) });
      if (!response.ok) throw new Error('Relay acknowledgement failed.');
    }
    if (consumer) state.write(`relay:${consumer}`, { epoch: data.epoch, revision: data.revision, acknowledgedAt: new Date().toISOString() });
    epoch = data.epoch; revision = data.revision;
  }
}
