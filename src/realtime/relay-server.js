import { createServer } from 'node:http';
import { randomUUID, createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PROVIDERS, equalSecret, verifyWebhook } from './webhooks.js';

export function validateRelayConfig(config) {
  if (!config || typeof config.token !== 'string' || !/^[A-Za-z0-9._~-]{32,256}$/.test(config.token) || config.managementToken != null && (typeof config.managementToken !== 'string' || !/^[A-Za-z0-9._~-]{32,256}$/.test(config.managementToken)) || !config.routes || typeof config.routes !== 'object' || Array.isArray(config.routes) || Object.keys(config.routes).length > 100) throw new Error('Invalid relay configuration.');
  for (const [id, route] of Object.entries(config.routes)) {
    if (!/^[a-zA-Z0-9_-]{16,80}$/.test(id) || !PROVIDERS.has(route.provider) || !/^[a-f0-9]{64}$/.test(route.binding) ||
        (route.provider !== 'gmail' && !(route.provider === 'notion' && !route.secret) && (typeof route.secret !== 'string' || route.secret.length < 16))) throw new Error('Invalid relay route.');
  }
  return config;
}

/** A single-owner, bounded invalidation relay. Never hosts the workspace or stores webhook bodies. */
export function createRelayServer({ config, statePath, waitMs = 25_000, fetchImpl = globalThis.fetch }) {
  validateRelayConfig(config);
  let revision = 0;
  const epoch = randomUUID(), changes = new Map(), waiters = new Set(), dedupe = new Map(), verifications = new Map(), acknowledgements = new Map();
  let managedRoutes = {};
  const staticRouteIds = new Set(Object.keys(config.routes));
  const retentionMs = 7 * 24 * 60 * 60_000;
  const routeKey = ({ provider, binding, secret, match, audience, serviceAccount }) => createHash('sha256')
    .update(JSON.stringify({ provider, binding, secret, match, audience, serviceAccount })).digest('hex');
  // Keep the new epoch for unconditional catch-up, but replay persisted markers and delivery hashes.
  if (statePath && fs.existsSync(statePath)) {
    try {
      if (fs.statSync(statePath).size > 8 * 1024 * 1024) throw new Error();
      const saved = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      if (!Number.isSafeInteger(saved.revision) || saved.revision < 0 || !Array.isArray(saved.changes) || saved.changes.length > 100 ||
          saved.dedupe != null && (!Array.isArray(saved.dedupe) || saved.dedupe.length > 10000)) throw new Error();
      if (saved.managedRoutes) {
        if (typeof saved.managedRoutes !== 'object' || Array.isArray(saved.managedRoutes) || Object.keys(saved.managedRoutes).length > 200) throw new Error();
        const routes = { ...config.routes };
        for (const [id, route] of Object.entries(saved.managedRoutes)) { if (route === null) delete routes[id]; else routes[id] = route; }
        validateRelayConfig({ ...config, routes }); Object.assign(config, { routes }); managedRoutes = saved.managedRoutes;
      }
      for (const [id, value] of (saved.verifications || []).slice(-100)) if (config.routes[id]?.provider === 'notion' && Date.now() - value.at < 600000) verifications.set(id, value);
      for (const [consumer, acknowledgement] of (saved.acknowledgements || []).slice(-100)) acknowledgements.set(consumer, acknowledgement);
      revision = saved.revision;
      for (const change of saved.changes) {
        const route = config.routes[change.route];
        if (!Number.isSafeInteger(change.revision) || change.revision < 1 || change.revision > revision) throw new Error();
        if (route?.binding === change.binding && (!change.routeKey || change.routeKey === routeKey(route))) changes.set(change.route, change);
      }
      for (const [digest, item] of saved.dedupe || []) {
        const route = config.routes[item.route];
        if (/^[a-f0-9]{64}$/.test(digest) && Number.isFinite(item.at) && Date.now() - item.at < retentionMs &&
            route && item.routeKey === routeKey(route)) dedupe.set(digest, item);
      }
    } catch { throw new Error('Relay state is invalid; restore its backup before restarting.'); }
  }
  const reply = (res, status, value, type = 'application/json') => {
    if (res.destroyed || res.writableEnded) return;
    res.writeHead(status, { 'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
    res.end(type === 'application/json' ? JSON.stringify(value) : value);
  };
  const snapshot = () => ({ epoch, revision, changes: [...changes.values()] });
  const persist = () => {
    if (!statePath) return;
    fs.mkdirSync(path.dirname(statePath), { recursive: true, mode: 0o700 });
    const temporary = `${statePath}.tmp`;
    const fd = fs.openSync(temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW, 0o600);
    try { fs.writeFileSync(fd, JSON.stringify({ ...snapshot(), dedupe: [...dedupe], managedRoutes, acknowledgements: [...acknowledgements], verifications: [...verifications] })); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(temporary, statePath);
    const directory = fs.openSync(path.dirname(statePath), 'r');
    try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
  };
  // Metadata is an invalidation record, never a provider content cursor.
  async function body(req) {
    const chunks = []; let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 1024 * 1024) throw Object.assign(new Error('Payload too large.'), { status: 413 });
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://relay.invalid');
      if (url.pathname === '/health' && req.method === 'GET') return reply(res, 200, { ok: true });
      const managedId = url.pathname.match(/^\/v1\/manage\/([a-zA-Z0-9_-]{16,80})$/)?.[1];
      if (url.pathname === '/v1/manage' || managedId) {
        if (!config.managementToken || !equalSecret(req.headers.authorization, `Bearer ${config.managementToken}`)) return reply(res, 401, { error: 'Unauthorized.' });
        if (req.method === 'GET') return reply(res, 200, { management: true, routes: Object.keys(config.routes) });
        if (!managedId || !['PUT', 'DELETE'].includes(req.method)) return reply(res, 405, { error: 'Method not allowed.' });
        const previousRoutes = config.routes, previousManaged = managedRoutes, previousChange = changes.get(managedId);
        const routes = { ...config.routes };
        if (req.method === 'DELETE') delete routes[managedId];
        else {
          const raw = await body(req); if (raw.length > 32000) return reply(res, 413, { error: 'Route exceeds limit.' });
          const value = JSON.parse(raw);
          if (Object.keys(value).some(key => !['provider', 'binding', 'secret', 'match', 'audience', 'serviceAccount', 'subscription'].includes(key))) return reply(res, 400, { error: 'Invalid route.' });
          routes[managedId] = value;
        }
        validateRelayConfig({ ...config, routes });
        managedRoutes = { ...managedRoutes };
        if (routes[managedId]) managedRoutes[managedId] = routes[managedId];
        else if (staticRouteIds.has(managedId)) managedRoutes[managedId] = null;
        else delete managedRoutes[managedId];
        config.routes = routes;
        if (!routes[managedId]) changes.delete(managedId);
        else if (previousChange?.routeKey && previousChange.routeKey !== routeKey(routes[managedId])) {
          const before = previousRoutes[managedId], after = routes[managedId];
          // A valid delivery may precede Google's watch response. Binding its returned resourceId
          // must not discard the already persisted invalidation for that same authenticated channel.
          const completingChannel = before?.provider === 'google' && after.provider === 'google' && before.binding === after.binding &&
            before.secret === after.secret && before.match?.channelId === after.match?.channelId && !before.match?.resourceId && after.match?.resourceId;
          if (completingChannel) changes.set(managedId, { ...previousChange, routeKey: routeKey(after) });
          else changes.delete(managedId);
        }
        try { persist(); } catch (error) { config.routes = previousRoutes; managedRoutes = previousManaged; if (previousChange) changes.set(managedId, previousChange); throw error; }
        for (const finish of [...waiters]) finish();
        return reply(res, 200, { saved: true });
      }
      if (url.pathname.startsWith('/v1/')) {
        if (!equalSecret(req.headers.authorization, `Bearer ${url.pathname.startsWith('/v1/verification/') && config.managementToken ? config.managementToken : config.token}`)) return reply(res, 401, { error: 'Unauthorized.' });
        if (url.pathname === '/v1/ack' && req.method === 'POST') {
          const value = JSON.parse(await body(req));
          if (!/^[a-f0-9]{64}$/.test(value.consumer) || value.epoch !== epoch || !Number.isSafeInteger(value.revision) || value.revision < 0 || value.revision > revision ||
              !Array.isArray(value.routes) || value.routes.length > 100 || value.routes.some(route => config.routes[route.id]?.binding !== route.binding)) return reply(res, 409, { error: 'Invalid acknowledgement.' });
          const previous = new Map(acknowledgements), prior = acknowledgements.get(value.consumer);
          if (prior?.epoch === epoch && prior.revision > value.revision) return reply(res, 409, { error: 'Stale acknowledgement.' });
          acknowledgements.set(value.consumer, { epoch, revision: value.revision, routes: value.routes, at: new Date().toISOString() });
          if (acknowledgements.size > 100) acknowledgements.delete(acknowledgements.keys().next().value);
          try { persist(); } catch (error) { acknowledgements.clear(); for (const item of previous) acknowledgements.set(...item); throw error; }
          return reply(res, 200, { acknowledged: true });
        }
        if (req.method !== 'GET') return reply(res, 405, { error: 'Method not allowed.' });
        if (url.pathname.startsWith('/v1/verification/')) {
          const item = verifications.get(url.pathname.split('/').at(-1));
          return reply(res, item && Date.now() - item.at < 10 * 60_000 ? 200 : 404, item && Date.now() - item.at < 10 * 60_000 ? { verificationToken: item.token } : { error: 'No pending verification.' });
        }
        if (url.pathname !== '/v1/events') return reply(res, 404, { error: 'Not found.' });
        const since = Number(url.searchParams.get('after'));
        if (!Number.isSafeInteger(since) || since < 0) return reply(res, 400, { error: 'Invalid revision.' });
        const data = () => ({ ...snapshot(), acknowledgements: true, changes: [...changes.values()].filter(change => config.routes[change.route]?.binding === change.binding).filter(change => url.searchParams.get('epoch') !== epoch || change.revision > since).map(({ route, binding, revision, observedAt, lifecycle }) => ({ route, binding, revision, observedAt, lifecycle })),
          routes: Object.entries(config.routes).map(([id, route]) => ({ id, binding: route.binding, provider: route.provider,
            subscription: { management: route.subscription?.management === 'desktop' ? 'desktop' : 'operator', state: Number.isFinite(Date.parse(route.subscription?.expiresAt)) && Date.parse(route.subscription.expiresAt) <= Date.now() ? 'expired' : ['active', 'failed'].includes(route.subscription?.state) ? route.subscription.state : 'unverified',
              expiresAt: Number.isFinite(Date.parse(route.subscription?.expiresAt)) ? route.subscription.expiresAt : null } })) });
        if (url.searchParams.get('epoch') !== epoch || since !== revision) return reply(res, 200, data());
        if (waiters.size >= 64) return reply(res, 429, { error: 'Too many listeners.' });
        let timer;
        const finish = () => { clearTimeout(timer); waiters.delete(finish); res.off('close', cleanup); reply(res, 200, data()); };
        const cleanup = () => { clearTimeout(timer); waiters.delete(finish); };
        timer = setTimeout(finish, waitMs); timer.unref?.();
        waiters.add(finish); res.once('close', cleanup);
        return;
      }
      const id = url.pathname.match(/^\/hooks\/([a-zA-Z0-9_-]{16,80})$/)?.[1];
      const route = id && config.routes[id];
      if (!route) return reply(res, 404, { error: 'Not found.' });
      if (req.method !== 'POST') return reply(res, 405, { error: 'Method not allowed.' });
      const raw = await body(req);
      if (route.provider === 'microsoft' && url.searchParams.has('validationToken')) {
        const token = url.searchParams.get('validationToken');
        if (token.length > 4096) return reply(res, 400, { error: 'Invalid validation token.' });
        return reply(res, 200, token, 'text/plain');
      }
      if (route.provider === 'notion' && !route.secret) {
        const token = JSON.parse(raw).verification_token;
        if (typeof token !== 'string' || token.length < 16 || token.length > 1024) return reply(res, 401, { error: 'Verification required.' });
        // Explicit operator confirmation is required; unauthenticated requests never configure a secret.
        const previous = verifications.get(id);
        if (!previous || Date.now() - previous.at >= 10 * 60_000) {
          verifications.set(id, { token, at: Date.now() });
          try { persist(); } catch (error) { if (previous) verifications.set(id, previous); else verifications.delete(id); throw error; }
        }
        return reply(res, 200, { pendingOperatorConfirmation: true });
      }
      const verified = await verifyWebhook(route, req.headers, raw, { fetchImpl });
      if (verified.challenge != null) return reply(res, 200, { challenge: verified.challenge });
      if (verified.handshake) return reply(res, 200, { accepted: true });
      const key = routeKey(route);
      const digest = createHash('sha256').update(id).update(key).update(raw).update(String(req.headers['x-goog-message-number'] || '')).digest('hex');
      if (dedupe.has(digest) && Date.now() - dedupe.get(digest).at < retentionMs) return reply(res, 200, { accepted: true });
      const previous = changes.get(id), next = revision + 1;
      const number = route.provider === 'google' ? req.headers['x-goog-message-number'] : null;
      if (number && previous?.routeKey === key && previous.messageNumber && BigInt(number) <= BigInt(previous.messageNumber)) return reply(res, 200, { accepted: true });
      const previousDedupe = new Map(dedupe);
      for (const [hash, item] of dedupe) if (Date.now() - item.at >= retentionMs) dedupe.delete(hash);
      dedupe.set(digest, { at: Date.now(), route: id, routeKey: key });
      if (dedupe.size > 10000) dedupe.delete(dedupe.keys().next().value);
      changes.set(id, { route: id, binding: route.binding, revision: next, routeKey: key,
        observedAt: new Date().toISOString(), ...(verified.lifecycle?.length ? { lifecycle: verified.lifecycle } : {}), ...(number ? { messageNumber: number } : {}) }); revision = next;
      try { persist(); } catch (error) {
        revision--; if (previous) changes.set(id, previous); else changes.delete(id);
        dedupe.clear(); for (const [hash, item] of previousDedupe) dedupe.set(hash, item);
        throw error;
      }
      for (const finish of [...waiters]) finish();
      return reply(res, 200, { accepted: true });
    } catch (error) {
      reply(res, error.status || (error instanceof SyntaxError ? 400 : 503), { error: 'Request could not be accepted.' });
    }
  });
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  server.maxHeadersCount = 50;
  server.maxConnections = 128;
  server.on('close', () => { for (const finish of [...waiters]) finish(); });
  return server;
}
