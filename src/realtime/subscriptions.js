import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { accountBinding, relayURL, watchRelay } from './relay-client.js';
import { relayFetch } from './relay-fetch.js';

const hour = 3600000;
const token = () => randomBytes(32).toString('hex');
const missing = message => Object.assign(new Error(message), { code: 'REALTIME_SETUP_REQUIRED' });
const expired = (record, now) => record.expiresAt && Date.parse(record.expiresAt) <= now;
const bindingFor = connector => accountBinding(connector.id, connector.account?.id || connector.config?.accountEmail);

/** Provider subscription control stays on the desktop. The relay receives only webhook routing/signing material. */
export class SubscriptionManager {
  constructor({ state, relayConfig, providers = {}, connectors = [], now = Date.now, fetchImpl = relayFetch }) {
    Object.assign(this, { state, relayConfig, providers, connectors, now, fetchImpl });
    this.pending = new Map();
  }
  async recover() {
    if (!this.relayConfig?.managementToken) return;
    for (const record of this.records()) {
      const connector = this.connectors.find(c => c.id === record.connector && c.live && bindingFor(c) === record.binding);
      if (record.state === 'cleanup_pending' && connector) { await this.disconnect(connector, AbortSignal.timeout(30000)); continue; }
      if (!connector && record.state !== 'orphaned') {
        try { await this.relay('DELETE', record.route, null, AbortSignal.timeout(10000)); }
        catch { continue; }
        // Provider credentials may already be revoked. Invalidate the relay immediately, retain only cleanup identifiers.
        const { secret, retired, ...metadata } = record;
        this.save({ ...metadata, state: 'orphaned', error: 'Previous account authorization is unavailable; remove its subscription in the provider console.' });
      }
    }
  }
  records() { return this.state.read('subscriptions', []); }
  save(record) {
    const records = this.records().filter(item => item.key !== record.key);
    records.push(record); this.state.write('subscriptions', records);
    return record;
  }
  options(connector) {
    const saved = this.providers[connector.id];
    return saved?.binding === bindingFor(connector) && saved.enabled ? saved : null;
  }
  available(connector) { return Boolean(this.options(connector) && this.relayConfig?.managementToken); }
  async configureSlack(connector, { signal, socketMode = true, callback, restore = false } = {}) {
    const savedOptions = this.providers[connector.id];
    const options = restore && savedOptions?.binding === bindingFor(connector) ? savedOptions : this.options(connector);
    if (!options?.appId || !options.configAccessToken) return { automated: false };
    const key = 'slack-config:' + bindingFor(connector);
    const seedHash = createHash('sha256').update(options.configAccessToken).update(options.configRefreshToken || '').digest('hex');
    let credentials = this.state.read(key);
    if (!credentials || credentials.seedHash !== seedHash) credentials = { token: options.configAccessToken, refreshToken: options.configRefreshToken, expiresAt: 0, seedHash };
    const call = async (method, body, accessToken = credentials.token) => {
      const response = await connector.fetchImpl('https://slack.com/api/' + method, { method: 'POST', redirect: 'error',
        headers: { ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}), 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(body).toString(), signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000) });
      const data = await response.json();
      if (!response.ok || !data.ok) throw missing('Slack app configuration failed; check configuration-token ownership and permissions.');
      return data;
    };
    if (credentials.refreshToken && (!credentials.expiresAt || credentials.expiresAt <= this.now() + 60000)) {
      const rotated = await call('tooling.tokens.rotate', { refresh_token: credentials.refreshToken }, '');
      if (typeof rotated.token !== 'string' || typeof rotated.refresh_token !== 'string' || !Number.isFinite(Number(rotated.exp))) throw missing('Slack configuration-token refresh returned an invalid response.');
      credentials = { token: rotated.token, refreshToken: rotated.refresh_token, expiresAt: rotated.exp * 1000, seedHash };
      this.state.write(key, credentials);
    }
    const exported = await call('apps.manifest.export', { app_id: options.appId });
    const manifest = exported.manifest;
    if (!manifest || typeof manifest !== 'object') throw new Error('Invalid Slack manifest.');
    manifest.settings ||= {};
    const ownershipKey = 'slack-manifest:' + bindingFor(connector) + ':' + options.appId;
    const ownership = this.state.read(ownershipKey);
    if (restore) {
      if (!ownership) return { automated: false };
      let changed = false, skipped = false;
      for (const field of ['socket_mode_enabled', 'event_subscriptions']) {
        if (JSON.stringify(manifest.settings[field]) !== JSON.stringify(ownership.applied[field])) { skipped = true; continue; }
        if (Object.hasOwn(ownership.original, field)) manifest.settings[field] = ownership.original[field]; else delete manifest.settings[field];
        changed = true;
      }
      if (changed) await call('apps.manifest.update', { app_id: options.appId, manifest: JSON.stringify(manifest) });
      this.state.write(ownershipKey, skipped ? { ...ownership, cleanupPending: true } : null);
      if (skipped) throw missing('Slack app settings changed separately; remove the Unprompted event subscription in the app console.');
      return { automated: true, restored: true };
    }
    const original = ownership?.original || Object.fromEntries(['socket_mode_enabled', 'event_subscriptions'].filter(field => Object.hasOwn(manifest.settings, field)).map(field => [field, structuredClone(manifest.settings[field])]));
    manifest.settings.socket_mode_enabled = socketMode;
    const events = manifest.settings.event_subscriptions ||= {};
    events.user_events = [...new Set([...(events.user_events || []), 'message.im', 'message.mpim', ...(connector.channelsEnabled ? ['message.channels', 'message.groups'] : [])])];
    if (!socketMode) events.request_url = callback; else delete events.request_url;
    this.state.write(ownershipKey, { original, applied: { socket_mode_enabled: manifest.settings.socket_mode_enabled, event_subscriptions: manifest.settings.event_subscriptions } });
    await call('apps.manifest.update', { app_id: options.appId, manifest: JSON.stringify(manifest) });
    return { automated: true };
  }
  async relay(method, id, value, signal) {
    if (!this.relayConfig?.managementToken) throw missing('Connect a relay with its management key.');
    const response = await this.fetchImpl(new URL('/v1/manage' + (id ? '/' + id : ''), relayURL(this.relayConfig.url)), {
      method, redirect: 'error', headers: { authorization: `Bearer ${this.relayConfig.managementToken}`, 'content-type': 'application/json' },
      ...(value ? { body: JSON.stringify(value) } : {}), signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000)
    });
    if (!response.ok) throw Object.assign(new Error('Relay management request failed.'), { status: response.status });
    return response.json();
  }
  async api(connector, method, path, body, signal, origin) {
    const response = await connector.requestApi({ method, path, ...(body != null ? { body } : {}), ...(origin ? { origin } : {}) }, { signal });
    return response.body;
  }
  desired(connector) {
    const options = this.options(connector);
    if (!options) return [];
    if (connector.id === 'google') return [
      ...(connector.config.readGmail !== false && options.gmailPush === true ? [{ kind: 'gmail', resource: 'me' }] : []),
      ...(connector.config.readDrive !== false ? [{ kind: 'drive', resource: 'changes' }] : []),
      ...(connector.config.readCalendar ? [{ kind: 'calendar', resource: 'primary' }] : [])
    ];
    if (connector.id === 'github') return (options.repositories || []).map(resource => ({ kind: 'github', resource }));
    return [{ kind: connector.id, resource: connector.id === 'microsoft' ? "me/mailFolders('inbox')/messages" : 'events' }];
  }
  async ensure(connector, signal) {
    if (this.pending.has(connector.id)) return this.pending.get(connector.id);
    const work = this.#ensure(connector, signal).finally(() => this.pending.delete(connector.id));
    this.pending.set(connector.id, work); return work;
  }
  async #ensure(connector, signal) {
    const desired = this.desired(connector), records = [], errors = [];
    const binding = bindingFor(connector), keys = new Set(desired.map(spec => `${binding}:${spec.kind}:${spec.resource}`));
    for (const obsolete of this.records().filter(record => record.binding === binding && !keys.has(record.key))) {
      try { await this.remove(connector, obsolete, signal); this.state.write('subscriptions', this.records().filter(record => record.key !== obsolete.key)); }
      catch { this.save({ ...obsolete, state: 'cleanup_pending' }); }
    }
    for (const spec of desired) {
      signal?.throwIfAborted();
      const key = `${bindingFor(connector)}:${spec.kind}:${spec.resource}`;
      let record = this.records().find(item => item.key === key);
      try {
        const configured = this.options(connector);
        const settingsKey = createHash('sha256').update(JSON.stringify({ projectId: configured?.projectId, serviceAccount: configured?.serviceAccount, tenantId: configured?.tenantId, appId: configured?.appId })).digest('hex');
        const configurationChanged = record && record.settingsKey !== settingsKey;
        const signingSecret = configured?.signingSecret;
        if (record && signingSecret && record.secret !== signingSecret) { record = { ...record, secret: signingSecret, ...(record.kind === 'microsoft' ? { recreate: true } : {}), state: 'unverified', renewAt: new Date(0).toISOString() }; this.save(record); }
        // Restore the route on every connection, including a relay whose disk was replaced.
        if (record?.route) await this.relay('PUT', record.route, this.route(connector, record), signal);
        const renewAt = record?.renewAt ? Date.parse(record.renewAt) : 0;
        if (!record || configurationChanged || record.callback !== new URL('/hooks/' + record.route, relayURL(this.relayConfig.url)).href || renewAt <= this.now() || expired(record, this.now())) record = await this.provision(connector, spec, record, signal);
        if (record.settingsKey !== settingsKey) { record = { ...record, settingsKey }; this.save(record); }
        records.push(record);
        if (['failed', 'expired', 'cleanup_pending'].includes(record.state)) errors.push({ kind: spec.kind, code: 'REALTIME_SUBSCRIPTION_FAILED' });
      } catch (error) {
        if (signal?.aborted) throw error;
        record = this.records().find(item => item.key === key) || record;
        if (record) this.save({ ...record, failures: (record.failures || 0) + 1, renewAt: new Date(this.now() + Math.min(6 * hour, 300000 * 2 ** Math.min(record.failures || 0, 7))).toISOString(), state: expired(record, this.now()) ? 'expired' : 'failed', error: error.code === 'REALTIME_SETUP_REQUIRED' ? error.message : 'Subscription operation failed; check permissions and relay access.' });
        errors.push({ kind: spec.kind, status: error.status || null, code: error.code || 'REALTIME_SUBSCRIPTION_FAILED' });
      }
    }
    return { records, errors };
  }
  route(connector, record) {
    const options = this.options(connector) || {};
    const provider = ['drive', 'calendar'].includes(record.kind) ? 'google' : record.kind;
    const match = record.kind === 'github' ? { repository: record.resource }
      : provider === 'google' ? { channelId: record.channelId, ...(record.resourceId ? { resourceId: record.resourceId } : {}) }
        : record.kind === 'microsoft' ? { subscriptionId: record.providerId || '', ...(options.tenantId ? { tenantId: options.tenantId } : {}) }
          : record.kind === 'gmail' ? { email: connector.config.accountEmail, subscription: record.pubsubSubscription }
            : record.kind === 'slack' ? { teamId: connector.account.teamId }
              : record.kind === 'notion' ? { workspaceId: connector.account.workspaceId }
                : { userId: connector.account.id };
    return { provider, binding: record.binding, secret: record.secret, match,
      ...(record.kind === 'gmail' ? { audience: record.callback, serviceAccount: record.serviceAccount || options.serviceAccount } : {}),
      subscription: { management: ['slack', 'notion', 'todoist'].includes(record.kind) ? 'operator' : 'desktop', state: record.state, expiresAt: record.expiresAt || null } };
  }
  async provision(connector, spec, current, signal) {
    const options = this.options(connector), now = this.now();
    let record = current;
    const replace = !record || record.recreate || record.callback !== new URL('/hooks/' + record.route, relayURL(this.relayConfig.url)).href && !['gmail', 'notion', 'todoist', 'slack'].includes(spec.kind) || ['drive', 'calendar'].includes(spec.kind) && record.state !== 'creating';
    if (replace) {
      const route = token();
      record = { ...spec, key: `${bindingFor(connector)}:${spec.kind}:${spec.resource}`, connector: connector.id, binding: bindingFor(connector),
        route, callback: new URL('/hooks/' + route, relayURL(this.relayConfig.url)).href, secret: spec.kind === 'notion' ? options.signingSecret || '' : options.signingSecret || token(),
        channelId: randomUUID(), state: 'creating', createdAt: new Date(now).toISOString(),
        retired: current ? [...(current.retired || []), { ...current, retired: undefined }] : [] };
    }
    record.callback = new URL('/hooks/' + record.route, relayURL(this.relayConfig.url)).href;
    if (record.kind === 'gmail') {
      if (!options.projectId || !options.serviceAccount) throw missing('Configure the Google Cloud project and Pub/Sub service-account email.');
      const suffix = createHash('sha256').update(record.binding).update(this.state.identity()).digest('hex').slice(0, 20);
      const topic = `projects/${options.projectId}/topics/unprompted-${suffix}`;
      if (record.topic && record.topic !== topic) {
        record.retired = [...(record.retired || []), { ...record, kind: 'pubsub_resources', retired: undefined }];
        record.topicOwned = false; record.subscriptionOwned = false;
      }
      record.serviceAccount ||= options.serviceAccount;
      record.topic = topic;
      record.pubsubSubscription = `projects/${options.projectId}/subscriptions/unprompted-${suffix}`;
    }
    record.settingsKey = createHash('sha256').update(JSON.stringify({ projectId: options.projectId, serviceAccount: options.serviceAccount, tenantId: options.tenantId, appId: options.appId })).digest('hex');
    this.save(record); // Persist identifiers before dispatching any provider mutation.
    await this.relay('PUT', record.route, this.route(connector, record), signal);
    const api = (method, path, body, origin) => this.api(connector, method, path, body, signal, origin);
    if (record.kind === 'gmail') {
      const origin = 'https://pubsub.googleapis.com';
      const owner = createHash('sha256').update(this.state.identity()).digest('hex').slice(0, 32);
      try { const existing = await api('GET', '/v1/' + record.topic, null, origin); if (existing.labels?.unprompted_owner === owner) record.topicOwned = true; }
      catch (error) { if (error.status !== 404) throw error; try { await api('PUT', '/v1/' + record.topic, { labels: { unprompted_owner: owner } }, origin); record.topicOwned = true; this.save(record); } catch (error) { if (error.status !== 409) throw error; } }
      const policy = await api('GET', '/v1/' + record.topic + ':getIamPolicy', null, origin);
      policy.bindings ||= [];
      const member = 'serviceAccount:gmail-api-push@system.gserviceaccount.com';
      let publishers = policy.bindings.find(item => item.role === 'roles/pubsub.publisher' && !item.condition);
      if (!publishers) { publishers = { role: 'roles/pubsub.publisher', members: [] }; policy.bindings.push(publishers); }
      if (!publishers.members.includes(member)) { publishers.members.push(member); await api('POST', '/v1/' + record.topic + ':setIamPolicy', { policy }, origin); }
      const pushConfig = { pushEndpoint: record.callback, oidcToken: { serviceAccountEmail: options.serviceAccount, audience: record.callback } };
      try {
        const subscription = await api('GET', '/v1/' + record.pubsubSubscription, null, origin);
        if (subscription.labels?.unprompted_owner === owner) record.subscriptionOwned = true;
        if (subscription.topic !== record.topic) throw missing('The Pub/Sub subscription name belongs to a different topic.');
        await api('POST', '/v1/' + record.pubsubSubscription + ':modifyPushConfig', { pushConfig }, origin);
      } catch (error) {
        if (error.status !== 404) throw error;
        try { await api('PUT', '/v1/' + record.pubsubSubscription, { labels: { unprompted_owner: owner }, topic: record.topic, pushConfig, ackDeadlineSeconds: 30, messageRetentionDuration: '604800s' }, origin); record.subscriptionOwned = true; }
        catch (error) { if (error.status !== 409) throw error; }
      }
      record.serviceAccount = options.serviceAccount; this.save(record);
      await this.relay('PUT', record.route, this.route(connector, record), signal);
      const response = await api('POST', '/gmail/v1/users/me/watch', { topicName: record.topic }, 'https://gmail.googleapis.com');
      if (!Number.isFinite(Number(response.expiration))) throw new Error('Missing Gmail watch expiration.');
      record.expiresAt = new Date(Number(response.expiration)).toISOString(); record.renewAt = new Date(Math.min(now + 24 * hour, Number(response.expiration) - hour)).toISOString();
      // historyId establishes the watch only. Never overwrite the ingestion checkpoint.
    } else if (['drive', 'calendar'].includes(record.kind)) {
      // Both APIs require replacing channels; keep the previous route until the new route catches up.
      let target;
      if (record.kind === 'drive') {
        const start = await api('GET', '/drive/v3/changes/startPageToken');
        target = '/drive/v3/changes/watch?pageToken=' + encodeURIComponent(start.startPageToken);
      } else target = '/calendar/v3/calendars/primary/events/watch';
      const response = await api('POST', target, { id: record.channelId, type: 'web_hook', address: record.callback, token: record.secret,
        ...(record.kind === 'drive' ? { expiration: String(now + 24 * hour) } : { params: { ttl: '86400' } }) });
      if (response.id !== record.channelId || !response.resourceId || !Number.isFinite(Number(response.expiration))) throw new Error('Invalid watch response.');
      record.resourceId = response.resourceId; record.expiresAt = new Date(Number(response.expiration)).toISOString();
      record.renewAt = new Date(Number(response.expiration) - hour).toISOString();
    } else if (record.kind === 'microsoft') {
      const expirationDateTime = new Date(now + 48 * hour).toISOString();
      let response;
      if (record.providerId) {
        try { response = await api('PATCH', '/v1.0/subscriptions/' + encodeURIComponent(record.providerId), { expirationDateTime }); }
        catch (error) { if (error.status !== 404) throw error; record.providerId = null; }
      }
      if (!response) {
        let target = '/v1.0/subscriptions';
        for (let page = 0; target && page < 20; page++) {
          const list = await api('GET', target);
          response = list.value?.find(item => item.notificationUrl === record.callback && item.resource === record.resource);
          if (response) break;
          const next = list['@odata.nextLink'] ? new URL(list['@odata.nextLink']) : null;
          if (next && next.origin !== 'https://graph.microsoft.com') throw new Error('Invalid Graph subscription continuation.');
          target = next ? next.pathname + next.search : null;
          if (page === 19 && target) throw new Error('Graph subscription listing exceeded its bound.');
        }
        if (!response) response = await api('POST', '/v1.0/subscriptions', { changeType: 'created,updated,deleted', notificationUrl: record.callback,
          lifecycleNotificationUrl: record.callback, resource: record.resource, expirationDateTime, clientState: record.secret, latestSupportedTlsVersion: 'v1_2' });
      }
      if (!response.id || !Number.isFinite(Date.parse(response.expirationDateTime))) throw new Error('Invalid Graph subscription response.');
      record.providerId = response.id; record.expiresAt = response.expirationDateTime; record.renewAt = new Date(Date.parse(record.expiresAt) - 6 * hour).toISOString();
    } else if (record.kind === 'github') {
      const base = '/repos/' + record.resource + '/hooks';
      const hooks = await api('GET', base + '?per_page=100');
      let hook = hooks.find(item => item.config?.url === record.callback);
      const body = { active: true, events: ['issues', 'pull_request', 'pull_request_review', 'push', 'workflow_run'],
        config: { url: record.callback, content_type: 'json', secret: record.secret, insecure_ssl: '0' } };
      if (hook) hook = await api('PATCH', base + '/' + hook.id, body);
      else hook = await api('POST', base, { name: 'web', ...body });
      if (!hook.id || hook.active !== true) throw new Error('Invalid GitHub hook response.');
      record.providerId = String(hook.id); record.renewAt = new Date(now + 6 * hour).toISOString();
    } else {
      if (record.kind === 'slack') await this.configureSlack(connector, { signal, socketMode: false, callback: record.callback });
      // These providers require app-owner configuration, never pretend that ordinary OAuth configures events.
      record.state = 'unverified'; record.renewAt = new Date(now + hour).toISOString();
      this.save(record); await this.relay('PUT', record.route, this.route(connector, record), signal); return record;
    }
    record.state = 'active'; record.error = null; record.failures = 0;
    this.save(record); await this.relay('PUT', record.route, this.route(connector, record), signal);
    return record;
  }
  async remove(connector, record, signal) {
    const api = (method, path, body, origin) => this.api(connector, method, path, body, signal, origin);
    try {
      if (['drive', 'calendar'].includes(record.kind) && record.resourceId) await api('POST', record.kind === 'drive' ? '/drive/v3/channels/stop' : '/calendar/v3/channels/stop', { id: record.channelId, resourceId: record.resourceId });
      if (record.kind === 'microsoft' && record.providerId) await api('DELETE', '/v1.0/subscriptions/' + encodeURIComponent(record.providerId));
      if (record.kind === 'github' && record.providerId) await api('DELETE', '/repos/' + record.resource + '/hooks/' + record.providerId);
      if (['gmail', 'pubsub_resources'].includes(record.kind)) {
        if (record.kind === 'gmail') await api('POST', '/gmail/v1/users/me/stop', {}, 'https://gmail.googleapis.com');
        if (record.subscriptionOwned) await api('DELETE', '/v1/' + record.pubsubSubscription, null, 'https://pubsub.googleapis.com');
        if (record.topicOwned) await api('DELETE', '/v1/' + record.topic, null, 'https://pubsub.googleapis.com');
      }
    } catch (error) { if (![404, 410].includes(error.status)) throw error; }
    await this.relay('DELETE', record.route, null, signal);
  }
  forgetCredentials(connector) {
    if (connector.id === 'slack') {
      this.state.write('slack-config:' + bindingFor(connector), null);
      this.state.write('slack:' + connector.account?.teamId, []);
    }
  }
  async disconnect(connector, signal) {
    await this.pending.get(connector.id)?.catch(() => {});
    const binding = bindingFor(connector), failed = [];
    if (connector.id === 'slack') { try { await this.configureSlack(connector, { signal, restore: true }); } catch { failed.push('slack-app-configuration'); } }
    for (const record of this.records().filter(record => record.binding === binding)) {
      const remaining = []; let currentFailed = false;
      // Revoke the receiving route before slow provider cleanup, including when credentials expired.
      try { await this.relay('DELETE', record.route, null, AbortSignal.timeout(10000)); } catch { currentFailed = true; }
      for (const retired of record.retired || []) {
        try { await this.remove(connector, retired, signal); } catch { remaining.push(retired); }
      }
      try { await this.remove(connector, record, signal); } catch { currentFailed = true; }
      if (currentFailed || remaining.length) {
        failed.push(record.key); this.save({ ...record, retired: remaining, state: 'cleanup_pending' });
      } else this.state.write('subscriptions', this.records().filter(item => item.key !== record.key));
    }
    return { cleanupPending: failed.length };
  }
  async watch(connector, options) {
    const { signal, onStatus, onError } = options;
    await this.recovery;
    const prepared = await this.ensure(connector, signal);
    if (prepared.errors.length) onStatus?.({ subscriptionState: 'failed', subscriptionManagement: 'desktop', subscriptionErrors: prepared.errors });
    if (!prepared.records.length) {
      if (!prepared.errors.length) onStatus?.({ subscriptionState: 'not_configured', subscriptionManagement: 'desktop' });
      throw missing('Provider subscriptions are not configured or could not be created.');
    }
    let renewing = false;
    const timer = setInterval(async () => {
      if (signal.aborted || renewing) return;
      renewing = true;
      try {
        const next = await this.ensure(connector, signal);
        if (next.errors.length || next.records.map(r => r.route).join() !== prepared.records.map(r => r.route).join()) onError();
      } catch { if (!signal.aborted) onError(); }
      finally { renewing = false; }
    }, 60000);
    timer.unref?.(); signal.addEventListener('abort', () => clearInterval(timer), { once: true });
    try {
      return await watchRelay({ ...options, config: this.relayConfig, state: this.state,
        sources: prepared.records.map(record => ({ connector: connector.id, route: record.route, binding: record.binding })),
        onChange: async details => {
          const lifecycle = details?.lifecycle || [];
          if (lifecycle.length) {
            for (const record of this.records().filter(r => r.binding === bindingFor(connector) && r.kind === 'microsoft')) {
              if (lifecycle.includes('reauthorizationRequired') && record.providerId) await this.api(connector, 'POST', '/v1.0/subscriptions/' + encodeURIComponent(record.providerId) + '/reauthorize', {}, signal);
              this.save({ ...record, ...(lifecycle.includes('subscriptionRemoved') ? { providerId: null } : {}), renewAt: new Date(0).toISOString() });
            }
            const restored = await this.ensure(connector, signal);
            if (restored.errors.length) throw new Error('Graph lifecycle recovery failed.');
          }
          return options.onChange(details);
        },
        onReady: async () => {
          const success = await options.onReady();
          if (success === false) return false;
          for (const record of prepared.records) {
            const remaining = [];
            for (const old of record.retired || []) { try { await this.remove(connector, old, signal); } catch { remaining.push(old); } }
            if (record.retired?.length) this.save({ ...this.records().find(r => r.key === record.key), retired: remaining });
          }
          return true;
        },
        onStatus: status => onStatus?.({ ...status, ...(prepared.errors.length ? { subscriptionState: 'failed', subscriptionErrors: prepared.errors } : {}) })
      });
    } finally { clearInterval(timer); }
  }
}
