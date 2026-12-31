import { setupConstants } from './setup.js';
import { publicFailureText, rateLimitDelay } from './connectors/source-health.js';
import { RealtimeObservation } from './connectors/realtime.js';
import { readRealtimeOptions } from './realtime/settings.js';

const { DEFAULT_INTERVAL_MS, MIN_INTERVAL_MS, MAX_INTERVAL_MS } = setupConstants;
const iso = now => new Date(now()).toISOString();

function summarizeErrors(outcome) {
  const failures = (outcome?.results || []).filter(result => result.failed || result.partial);
  return failures.map(result => {
    const error = result.error || (result.errors || []).map(item => `${item.scope}: ${item.message}`).join(' | ');
    return publicFailureText(`${result.connector}: ${error || 'partial sync'}`) || `${result.connector}: sync failed`;
  }).join(' · ');
}

/**
 * Persistent, non-overlapping connector observation. Settings survive a
 * process restart; timers do not. A restart with the switch on performs an
 * immediate pull and then schedules the next pull after each completed pass.
 */
export class MonitoringService {
  constructor({ sync, setup, connectors = sync?.connectors || [], now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout }) {
    this.sync = sync;
    this.setup = setup;
    this.connectors = connectors;
    this.now = now;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.timer = null;
    this.running = false;
    this.currentRun = Promise.resolve(null);
    this.stopped = false;
    this.generation = 0;
    this.continuationRuns = 0;
    this.settings = setup.get().monitoring;
    this.realtime = new RealtimeObservation({ connectors, sync, options: readRealtimeOptions(setup.directory) });
  }

  get hasLiveConnector() {
    return this.connectors.some(connector => connector.live && (
      connector.id !== 'google' || connector.config?.readGmail !== false || connector.config?.readDrive !== false || connector.config?.readCalendar === true
    ));
  }

  start() {
    this.#clearTimer();
    this.stopped = false;
    this.continuationRuns = 0;
    this.settings = this.setup.get().monitoring;
    if (this.settings.enabled && this.hasLiveConnector) {
      this.realtime.start();
      return this.#runAndSchedule();
    }
    return Promise.resolve(this.describe());
  }

  async setSettings({ enabled, intervalMs } = {}) {
    if (enabled != null && typeof enabled !== 'boolean') throw new Error('enabled must be a boolean.');
    let interval = this.settings.intervalMs || DEFAULT_INTERVAL_MS;
    if (intervalMs != null) {
      const parsed = Number(intervalMs);
      if (!Number.isFinite(parsed) || parsed < MIN_INTERVAL_MS || parsed > MAX_INTERVAL_MS) {
        throw new Error(`intervalMs must be between ${MIN_INTERVAL_MS} and ${MAX_INTERVAL_MS}.`);
      }
      interval = Math.round(parsed);
    }
    const nextEnabled = enabled == null ? this.settings.enabled === true : enabled;
    if (nextEnabled && !this.hasLiveConnector) throw new Error('Connect and authorize a source before enabling automatic observation.');
    this.setup.setMonitoring({ enabled: nextEnabled, intervalMs: interval, userConfigured: true });
    this.settings = this.setup.get().monitoring;
    this.stopped = false;
    this.continuationRuns = 0;
    this.#clearTimer();
    const generation = ++this.generation;
    this.realtime.stop();
    await this.realtime.whenIdle();
    if (generation !== this.generation) return this.describe();
    this.realtime = new RealtimeObservation({ connectors: this.connectors, sync: this.sync, options: readRealtimeOptions(this.setup.directory) });
    if (nextEnabled) {
      this.realtime.start();
      // The first pull begins immediately; the next one is scheduled only when
      // this pass ends, so slow connectors cannot create overlapping polls.
      void this.#runAndSchedule();
    }
    return this.describe();
  }

  async runNow() {
    if (this.running) return { skipped: 'A sync is already running.', results: [] };
    this.#clearTimer();
    this.currentRun = this.#run();
    const outcome = await this.currentRun;
    if (this.settings.enabled && !this.stopped) this.#schedule(outcome);
    return outcome;
  }

  #clearTimer() {
    if (this.timer) this.clearTimer(this.timer.handle);
    this.timer = null;
  }

  #schedule(outcome) {
    this.#clearTimer();
    if (this.stopped || !this.settings.enabled || !this.hasLiveConnector || this.running) return;
    const results = outcome?.results || [];
    const more = results.some(result => result.hasMore) && results.every(result => !result.failed && !result.partial);
    const fast = more && this.continuationRuns < 4;
    this.continuationRuns = fast ? this.continuationRuns + 1 : 0;
    // A provider that asked us to slow down gets at least its requested delay;
    // a normal interval still applies below that ceiling.
    const backoff = Math.min(MAX_INTERVAL_MS, rateLimitDelay(outcome));
    const delay = fast ? 1000 : Math.max(this.settings.intervalMs, backoff);
    const timer = { nextRunAt: new Date(this.now() + delay).toISOString() };
    timer.handle = this.setTimer(() => {
      if (this.timer !== timer) return;
      this.timer = null;
      void this.#runAndSchedule();
    }, delay);
    this.timer = timer;
    timer.handle?.unref?.();
  }

  async #runAndSchedule() {
    if (this.running) return this.currentRun;
    this.currentRun = this.#run(true);
    const outcome = await this.currentRun;
    if (this.settings.enabled && !this.stopped) this.#schedule(outcome);
    return outcome;
  }

  #recordFailure(message) {
    const current = this.setup.get().monitoring;
    // One actionable notice per distinct failure. A later poll that repeats
    // the same error must not advance lastFailureAt or create a new notice.
    if (current.lastOutcome === 'failure' && current.lastError === message && current.lastFailureAt) return;
    this.setup.setMonitoring({ lastFailureAt: iso(this.now), lastOutcome: 'failure', lastError: message });
    this.settings = this.setup.get().monitoring;
  }

  async #run(automatic = false) {
    if (this.running) return { skipped: 'A sync is already running.', results: [] };
    if (!this.hasLiveConnector) return { skipped: 'No live connector is configured.', results: [] };
    this.running = true;
    const lastRunAt = iso(this.now);
    this.setup.setMonitoring({ lastRunAt });
    this.settings = this.setup.get().monitoring;
    try {
      const outcome = await this.sync.run({ excludeIds: automatic ? this.realtime.activeIds : [] });
      if (outcome?.skipped) return outcome;
      if (!outcome.results?.length) {
        if (automatic && this.realtime.activeIds.length) return outcome;
        this.#recordFailure('No live connector returned a sync result.');
        return outcome;
      }
      const error = summarizeErrors(outcome);
      if (error) {
        this.#recordFailure(error);
      } else {
        this.setup.setMonitoring({ lastSuccessAt: iso(this.now), lastOutcome: 'success', lastError: null, expiredFor: null });
        this.settings = this.setup.get().monitoring;
      }
      return outcome;
    } catch (error) {
      // The status screen gets a redacted message; provider bodies and
      // credentials are never persisted or printed to the terminal.
      this.#recordFailure(publicFailureText(error) || 'Sync failed');
      return { results: [], failed: true, error: this.settings.lastError };
    } finally {
      this.running = false;
    }
  }

  describe() {
    this.settings = this.setup.get().monitoring;
    const intervalMs = Number(this.settings.intervalMs) || DEFAULT_INTERVAL_MS;
    const sources = this.realtime.describe();
    const allRealtime = sources.length > 0 && sources.every(source => source.mode === 'realtime' && source.lastSuccessAt);
    const lastSuccessAt = allRealtime ? sources.map(source => source.lastSuccessAt).sort()[0] : this.settings.lastSuccessAt;
    const lastSuccess = lastSuccessAt ? Date.parse(lastSuccessAt) : null;
    const expiryMs = Math.max(allRealtime ? this.realtime.reconcileMs * 3 : 5 * 60_000, intervalMs * 3);
    const expired = lastSuccess != null && Number.isFinite(lastSuccess) && this.now() - lastSuccess > expiryMs;
    // describe() serves GET /api/setup; a status read must not write setup
    // state. Expiry is derived from lastSuccessAt on every read instead.
    // Outcome is the authoritative ordering signal: ISO timestamps only have
    // millisecond precision, so a success and failure in one millisecond can
    // otherwise compare equal. Fall back to the error field for old setup files.
    const failedAfterSuccess = this.settings.lastOutcome
      ? this.settings.lastOutcome === 'failure'
      : Boolean(this.settings.lastFailureAt && this.settings.lastError &&
        (!this.settings.lastSuccessAt || Date.parse(this.settings.lastFailureAt) >= Date.parse(this.settings.lastSuccessAt)));
    const configured = this.hasLiveConnector;
    const status = !this.settings.enabled ? 'off'
      : !configured ? 'needs_connection'
        : this.running ? 'syncing'
          : failedAfterSuccess && !allRealtime ? 'failed'
            : !lastSuccessAt ? 'starting'
              : expired ? 'expired' : 'watching';
    return {
      enabled: this.settings.enabled === true,
      sources,
      intervalMs,
      minimumIntervalMs: MIN_INTERVAL_MS,
      status,
      running: this.running,
      configured,
      nextRunAt: this.timer && this.settings.enabled && configured ? this.timer.nextRunAt : null,
      lastRunAt: this.settings.lastRunAt || null,
      lastSuccessAt: lastSuccessAt || null,
      lastFailureAt: this.settings.lastFailureAt || null,
      lastOutcome: allRealtime ? 'success' : this.settings.lastOutcome || null,
      lastExpiredAt: this.settings.lastExpiredAt || null,
      expired,
      expiresAfterMs: expiryMs,
      lastError: allRealtime ? null : this.settings.lastError || null,
      restartBehavior: 'restore local event subscriptions and catch up from checkpoints; sources without a local event transport use periodic checks'
    };
  }

  async whenIdle() {
    if (this.running) await this.currentRun;
    await this.realtime.whenIdle();
  }

  stop() {
    this.generation++;
    this.stopped = true;
    this.realtime.stop();
    this.#clearTimer();
    // Do not clear the persisted switch; re-launching the process restores it.
  }
}

export const monitoringConstants = { DEFAULT_INTERVAL_MS, MIN_INTERVAL_MS, MAX_INTERVAL_MS };
