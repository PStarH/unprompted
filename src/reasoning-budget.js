export const REASONING_LIMITS = {
  maxCallsPerRequest: 1,
  maxCallsPerMinute: 20,
  maxConcurrent: 2,
  maxQueued: 32,
  queueTimeoutMs: 20000,
  maxRequestChars: 8000,
  maxResponseChars: 20000,
  timeoutMs: 20000,
  // Bounds on the bookkeeping itself. Without them a long-lived server grows
  // one map entry per request id and one rejection object per refused call.
  maxTrackedRequests: 500,
  maxRejections: 50
};

/** Token bucket plus per-request attempt tracking. */
export class ReasoningBudget {
  constructor(limits = {}, now = () => Date.now()) {
    this.limits = { ...REASONING_LIMITS, ...limits };
    for (const key of ['maxQueued', 'queueTimeoutMs']) {
      const value = Number(this.limits[key]);
      this.limits[key] = Number.isFinite(value) && value >= 0 ? Math.floor(value) : REASONING_LIMITS[key];
    }
    this.now = now;
    this.windowStart = this.now();
    this.callsThisWindow = 0;
    this.inFlight = 0;
    this.perRequest = new Map();
    this.live = new Set();
    this.rejections = [];
    this.rejectionsDropped = 0;
    this.queue = [];
  }

  #rollWindow() {
    if (this.now() - this.windowStart >= 60000) {
      this.windowStart = this.now();
      this.callsThisWindow = 0;
    }
  }

  /** Why a call must be refused right now, or null when it may proceed. */
  #refusal(requestId, maxCalls = this.limits.maxCallsPerRequest) {
    const used = this.perRequest.get(requestId) || 0;
    if (used >= maxCalls) {
      return `budget exhausted for this request (${used}/${maxCalls})`;
    }
    if (this.inFlight >= this.limits.maxConcurrent) {
      return `concurrency limit reached (${this.inFlight}/${this.limits.maxConcurrent})`;
    }
    if (this.callsThisWindow >= this.limits.maxCallsPerMinute) {
      return `rate limit reached (${this.callsThisWindow}/${this.limits.maxCallsPerMinute} per minute)`;
    }
    return null;
  }

  /**
   * Check whether a call may proceed. Returns { ok, reason }.
   *
   * A refusal is recorded here rather than by the caller. Observability of the
   * budget must not depend on every call site remembering to report it — an
   * unreported refusal makes the mechanism look idle when it is actually
   * throttling, which is exactly the wrong thing to hide.
   */
  tryAcquire(requestId, { maxCalls = this.limits.maxCallsPerRequest } = {}) {
    this.#rollWindow();
    const refusal = this.#refusal(requestId, maxCalls);
    if (refusal) {
      this.record(refusal);
      return { ok: false, reason: refusal };
    }
    this.perRequest.set(requestId, (this.perRequest.get(requestId) || 0) + 1);
    this.live.add(requestId);
    // Map insertion order is oldest-first; evict completed request ids once the
    // cap is crossed. A currently active id may be evicted under extreme churn,
    // which only permits a new attempt, never more concurrency than the limit.
    const tracked = Number(this.limits.maxTrackedRequests);
    while (Number.isFinite(tracked) && tracked > 0 && this.perRequest.size > tracked) {
      this.perRequest.delete(this.perRequest.keys().next().value);
    }
    this.callsThisWindow += 1;
    this.inFlight += 1;
    return { ok: true };
  }

  /** Brief concurrency pressure queues work instead of losing a one-shot model request. */
  acquire(requestId, { signal, maxCalls = this.limits.maxCallsPerRequest } = {}) {
    if (signal?.aborted) return Promise.resolve({ ok: false, reason: 'reasoning queue wait cancelled' });
    this.#rollWindow();
    const reason = this.#refusal(requestId, maxCalls);
    if (!reason || !reason.startsWith('concurrency limit') || this.limits.maxQueued <= 0 || this.limits.queueTimeoutMs <= 0) {
      return Promise.resolve(this.tryAcquire(requestId, { maxCalls }));
    }
    if (this.queue.length >= this.limits.maxQueued) {
      const reason = `reasoning queue is full (${this.queue.length}/${this.limits.maxQueued})`;
      this.record(reason);
      return Promise.resolve({ ok: false, reason });
    }
    return new Promise(resolve => {
      const entry = { requestId, maxCalls, resolve, timer: null, cleanup: () => signal?.removeEventListener('abort', cancelled) };
      const cancelled = () => {
        const index = this.queue.indexOf(entry);
        if (index < 0) return;
        this.queue.splice(index, 1);
        clearTimeout(entry.timer); entry.cleanup();
        resolve({ ok: false, reason: 'reasoning queue wait cancelled' });
      };
      entry.timer = setTimeout(() => {
        const index = this.queue.indexOf(entry);
        if (index < 0) return;
        this.queue.splice(index, 1);
        entry.cleanup();
        const reason = `reasoning queue wait timed out after ${this.limits.queueTimeoutMs}ms`;
        this.record(reason);
        resolve({ ok: false, reason });
      }, this.limits.queueTimeoutMs);
      this.queue.push(entry);
      signal?.addEventListener('abort', cancelled, { once: true });
    });
  }

  #drain() {
    this.#rollWindow();
    while (this.queue.length && this.inFlight < this.limits.maxConcurrent) {
      const entry = this.queue.shift();
      clearTimeout(entry.timer);
      entry.cleanup();
      entry.resolve(this.tryAcquire(entry.requestId, { maxCalls: entry.maxCalls }));
    }
  }

  release(requestId = null) {
    if (requestId != null) this.live.delete(requestId);
    this.inFlight = Math.max(0, this.inFlight - 1);
    this.#drain();
  }

  record(reason) {
    this.rejections.push({ at: this.now(), reason });
    const cap = Number(this.limits.maxRejections);
    while (Number.isFinite(cap) && cap >= 0 && this.rejections.length > cap) {
      this.rejections.shift();
      this.rejectionsDropped += 1;
    }
  }

  /** Trim per-request counters so the map cannot grow without bound. */
  prune(keepIds = []) {
    const keep = new Set(keepIds);
    for (const id of this.live) keep.add(id);
    for (const entry of this.queue) keep.add(entry.requestId);
    for (const key of this.perRequest.keys()) if (!keep.has(key)) this.perRequest.delete(key);
  }

  describe() {
    this.#rollWindow();
    return {
      callsThisWindow: this.callsThisWindow,
      inFlight: this.inFlight,
      queued: this.queue.length,
      trackedRequests: this.perRequest.size,
      recentRejections: this.rejections.slice(-5),
      rejectionsDropped: this.rejectionsDropped,
      limits: this.limits
    };
  }
}
