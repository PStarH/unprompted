import { DeadlineQueue } from '../deadline-queue.js';
import { SubscriptionManager } from '../realtime/subscriptions.js';
import { RealtimeState } from '../realtime/local-state.js';
import { accountBinding, loadRelayClient, relayWatchFor } from '../realtime/relay-client.js';
import { watchSlackSocket } from './slack-socket.js';

/** Event subscriptions. Provider content still passes through normal cursor/ingest checks. */
export class RealtimeObservation {
  constructor({ connectors, sync, reconcileMs = 15 * 60_000, retryMs = 30_000, settleDelaysMs = [2000, 15000, 60000], clock = Date.now, wakeCheckMs = 10000, options }) {
    Object.assign(this, { connectors, sync, reconcileMs, retryMs, settleDelaysMs, clock, wakeCheckMs });
    this.sessions = new Map();
    this.deadlines = new DeadlineQueue({ clock });
    this.options = options || {};
    this.notificationState = new RealtimeState(sync?.engine?.store);
    try { this.relayConfig = options ? options.relayConfig : loadRelayClient(); this.configurationError = options?.configurationError; }
    catch { this.configurationError = 'Self-hosted relay configuration is invalid; periodic checks remain active.'; }
    this.subscriptions = new SubscriptionManager({ state: this.notificationState, relayConfig: this.relayConfig, providers: this.options.providers, connectors });
  }

  start() {
    this.subscriptions.recovery ||= this.subscriptions.recover().catch(() => {});
    if (!this.wakeActive) {
      this.wakeActive = true;
      this.lastTick = this.clock();
      const checkWake = () => {
        if (!this.wakeActive) return;
        const now = this.clock(), resumed = now - this.lastTick > 30000; this.lastTick = now;
        if (resumed) for (const session of this.sessions.values()) if (!session.controller.signal.aborted) {
          session.attempt?.abort();
          this.deadlines.cancel(session.retryKey);
          this.deadlines.cancel(session.reconcileKey);
          this.#connect(session); this.#notify(session);
        }
        this.deadlines.schedule('wake', this.wakeCheckMs, checkWake);
      };
      this.deadlines.schedule('wake', this.wakeCheckMs, checkWake);
    }
    for (const connector of this.connectors) {
      if (this.sessions.get(connector.id)?.controller.signal.aborted) this.sessions.delete(connector.id);
      const managedWatch = this.subscriptions.available(connector) ? options => this.subscriptions.watch(connector, options) : null;
      const relayWatch = relayWatchFor(connector, this.relayConfig);
      const slackWatch = connector.id === 'slack' && this.options.slackToken && (!this.options.slackBinding || this.options.slackBinding === accountBinding('slack', connector.account?.id)) ? async options => {
        try {
          const configured = await this.subscriptions.configureSlack(connector, { signal: options.signal });
          if (configured.automated) options.onStatus?.({ subscriptionManagement: 'desktop', subscriptionState: 'active' });
        } catch {
          if (options.signal.aborted) return;
          options.onStatus?.({ subscriptionManagement: 'desktop', subscriptionState: 'failed', subscriptionErrors: [{ kind: 'slack', code: 'REALTIME_SLACK_CONFIGURATION_FAILED' }] });
        }
        return watchSlackSocket({ ...options,
        token: this.options.slackToken, teamId: connector.account.teamId || String(connector.account.id).split(':')[0], fetchImpl: connector.fetchImpl }); } : null;
      const watch = slackWatch || managedWatch || relayWatch || (typeof connector.watch === 'function' ? connector.watch.bind(connector) : null);
      if (!connector.live || !watch || this.sessions.has(connector.id)) continue;
      const session = { connector, watch, transport: managedWatch || relayWatch ? 'self_hosted_relay' : slackWatch ? 'slack_socket_mode' : connector.realtimeTransport,
        coverage: managedWatch || relayWatch || slackWatch ? 'partial' : connector.realtimeCoverage || 'full',
        controller: new AbortController(), state: 'connecting', dirty: false, pending: null, error: null,
        retryKey: Symbol('retry'), reconcileKey: Symbol('reconcile'), continuationKey: Symbol('continuation') };
      this.sessions.set(connector.id, session);
      this.#connect(session);
    }
  }

  #connect(session) {
    const { controller, connector } = session;
    if (controller.signal.aborted) return;
    session.state = 'connecting';
    // Watch implementations must release resources on abort, including failed setup.
    const attempt = new AbortController();
    session.attempt = attempt;
    const signal = AbortSignal.any([controller.signal, attempt.signal]);
    const fail = () => {
      if (signal.aborted) return;
      attempt.abort();
      session.state = 'degraded';
      session.error = 'Local event connection unavailable; periodic checks remain active.';
      this.deadlines.cancel(session.reconcileKey);
      this.deadlines.cancel(session.continuationKey);
      this.deadlines.schedule(session.retryKey, this.retryMs, () => this.#connect(session), { signal: controller.signal });
    };
    Promise.resolve().then(() => session.watch({ signal, state: this.notificationState,
      onStatus: details => { if (!signal.aborted) Object.assign(session, details); },
      onChange: (details) => { if (!signal.aborted) {
        if (!details?.recovery) { session.deliveryObserved = true; session.lastDeliveryAt = details?.observedAt || new Date().toISOString(); }
        this.#settle(session);
        return this.#notify(session);
      } },
      onReady: () => {
        if (signal.aborted) return;
        session.state = 'watching'; session.error = null;
        this.#settle(session);
        const catchup = this.#notify(session); // close the gap between snapshot and subscription, including reconnects
        this.deadlines.cancel(session.reconcileKey);
        const reconcile = () => {
          if (signal.aborted) return;
          this.#notify(session);
          this.deadlines.schedule(session.reconcileKey, this.reconcileMs, reconcile, { signal });
        };
        this.deadlines.schedule(session.reconcileKey, this.reconcileMs, reconcile, { signal });
        return catchup;
      }, onError: fail
    })).catch(fail);
  }

  #settle(session) {
    if (session.settleTimers?.size || session.controller.signal.aborted) return;
    // Provider notification and content APIs can become consistent at different times.
    // Use one bounded follow-up cycle, without postponing deadlines during event bursts.
    session.settleTimers = new Set();
    for (const delay of this.settleDelaysMs) {
      const key = Symbol('settle');
      session.settleTimers.add(key);
      this.deadlines.schedule(key, delay, () => {
        session.settleTimers.delete(key);
        return this.#notify(session);
      }, { signal: session.controller.signal });
    }
  }
  #notify(session) {
    if (session.controller.signal.aborted) return;
    this.deadlines.cancel(session.continuationKey);
    session.dirty = true;
    if (session.pending) return session.pending;
    session.pending = Promise.resolve().then(async () => {
      let passes = 0;
      while (session.dirty && !session.controller.signal.aborted && passes++ < 5) {
        session.dirty = false;
        const result = await this.sync.runConnector(session.connector.id, { afterCurrent: true, signal: session.controller.signal });
        session.lastResult = result;
        session.lastSyncAt = new Date().toISOString();
        if (result.failed || result.partial || result.skipped) {
          session.error = 'Source synchronization needs attention.';
          break; // periodic fallback retries without a hot error loop
        }
        session.error = null;
        if (!result.hasMore) session.lastSuccessAt = session.lastSyncAt;
        if (result.hasMore) {
          session.dirty = true;
          // Yield between pages so bursts cannot monopolise the local process.
          await new Promise(resolve => setImmediate(resolve));
        }
      }
      if (session.dirty && !session.error && !session.controller.signal.aborted) {
        this.deadlines.schedule(session.continuationKey, 1000, () => this.#notify(session), { signal: session.controller.signal });
      }
      return !session.error && !session.dirty && !session.controller.signal.aborted;
    }).catch(() => { session.error = 'Source synchronization needs attention.'; return false; })
      .finally(() => { session.pending = null; });
    return session.pending;
  }

  get activeIds() { return [...this.sessions].filter(([, s]) => s.state === 'watching' && !s.error && s.coverage === 'full').map(([id]) => id); }

  describe() {
    return this.connectors.filter(c => c.live).map(connector => {
      const session = this.sessions.get(connector.id);
      return { connector: connector.id, mode: session?.state === 'watching' && !session.error ? session.coverage === 'full' ? 'realtime' : 'event_assisted' : 'poll',
        coverage: session?.coverage || 'none', deliveryObserved: session?.deliveryObserved === true,
        lastDeliveryAt: session?.lastDeliveryAt || null,
        subscriptions: this.subscriptions.records().filter(r => r.connector === connector.id && r.binding === accountBinding(connector.id, connector.account?.id || connector.config?.accountEmail)).map(({ kind, resource, callback, state, expiresAt, renewAt, error }) => ({ kind, resource, callback, state, expiresAt, renewAt, error })),
        subscriptionManagement: session?.subscriptionManagement || (['local_files', 'apple_reminders'].includes(connector.id) ? 'local' : 'operator'),
        subscriptionState: session?.subscriptionState || (['local_files', 'apple_reminders'].includes(connector.id) ? 'not_required' : 'unverified'),
        subscriptionExpiresAt: session?.subscriptionExpiresAt || null,
        subscriptionErrors: session?.subscriptionErrors || [],
        scopes: connector.id === 'google' ? ['gmail', 'drive', 'calendar'].map(kind => { const record = this.subscriptions.records().find(r => r.kind === kind && r.binding === accountBinding(connector.id, connector.account?.id || connector.config?.accountEmail)); return { kind, state: record?.state || 'not_configured', pollingFallback: true }; }) : undefined,
        pollingFallback: !session || session.coverage !== 'full' || session.state !== 'watching' || Boolean(session.error),
        transport: session?.transport || connector.realtimeTransport || null, state: session?.state || 'unsupported',
        error: session?.error || this.configurationError || null, lastSyncAt: session?.lastSyncAt || null, lastSuccessAt: session?.lastSuccessAt || null,
        eventStatus: session?.subscriptionState === 'not_configured' ? 'not_configured' : session?.subscriptionState === 'expired' ? 'expired' : session?.subscriptionState === 'failed' ? 'failed' : session?.error || session?.state === 'degraded' ? 'degraded' : session?.deliveryObserved ? 'events_verified' : session?.subscriptionState === 'active' || session?.transport === 'eventkit' && session.state === 'watching' || connector.id === 'local_files' && session?.state === 'watching' ? 'subscription_active' : 'not_configured',
        reason: session ? null : localRealtimeLimit(connector.id) };
    });
  }

  async disconnectSource(id) {
    const session = this.sessions.get(id);
    if (session) {
      session.controller.abort(); session.settleTimers?.clear();
      await session.pending; session.state = 'stopped';
    }
    const connector = this.connectors.find(c => c.id === id);
    return connector ? this.subscriptions.disconnect(connector, AbortSignal.timeout(30000)) : { cleanupPending: 0 };
  }
  stop() {
    this.wakeActive = false;
    this.deadlines.clear();
    for (const session of this.sessions.values()) {
      session.controller.abort(); session.settleTimers?.clear(); session.state = 'stopped';
    }
  }
  async whenIdle() { await Promise.all([...this.sessions.values()].map(s => s.pending)); await Promise.allSettled([...this.subscriptions.pending.values()]); await this.subscriptions.recovery; }
}

function localRealtimeLimit(id) {
  return ({
    google: 'Gmail can use a user-owned Pub/Sub subscription; Drive and Calendar can use a self-hosted webhook relay. Neither is configured by ordinary OAuth.',
    microsoft: 'Microsoft Graph change notifications can use a self-hosted webhook relay with subscriptions created and renewed by the server owner.',
    github: 'Repository and installation webhooks can use a self-hosted relay; personal notifications are not fully covered.',
    slack: 'Local Socket Mode requires a user-owned Slack app token and event subscriptions.',
    notion: 'Notion webhooks require a public HTTPS endpoint.',
    todoist: 'Todoist webhooks require a public endpoint.',
    apple_notes: 'The Notes scripting interface provides snapshots, not change subscriptions.',
    apple_reminders: 'EventKit change notifications require local Reminders permission; reads remain limited to selected lists.'
  })[id] || 'This source has no configured local event subscription.';
}
