/** Keyed deadlines share one physical timer per lifecycle owner.
 * Replacing a key cancels its previous callback; abort removes owned work.
 * Multiple due callbacks are detached before dispatch, so callbacks may safely
 * schedule successors without consuming or postponing a newly scheduled key.
 */
export class DeadlineQueue {
  constructor({ clock = Date.now, setTimer = null, clearTimer = clearTimeout, onError = error => console.error(error) } = {}) {
    Object.assign(this, { clock, setTimer, clearTimer, onError });
    this.entries = new Map();
    this.timer = null;
    this.armedAt = null;
  }
  schedule(key, delayMs, callback, { signal } = {}) {
    this.cancel(key);
    if (signal?.aborted) return;
    const entry = { due: this.clock() + Math.max(0, delayMs), callback, signal };
    entry.abort = () => this.cancel(key);
    signal?.addEventListener('abort', entry.abort, { once: true });
    this.entries.set(key, entry);
    this.#arm();
  }
  cancel(key) {
    const entry = this.entries.get(key);
    if (!entry) return;
    entry.signal?.removeEventListener('abort', entry.abort);
    this.entries.delete(key);
    this.#arm();
  }
  clear() {
    for (const entry of this.entries.values()) entry.signal?.removeEventListener('abort', entry.abort);
    this.entries.clear();
    this.#arm();
  }
  #arm() {
    const due = Math.min(...Array.from(this.entries.values(), entry => entry.due));
    if (this.timer !== null && this.armedAt === due) return;
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
    this.armedAt = null;
    if (!Number.isFinite(due)) return;
    this.armedAt = due;
    const fire = () => this.#fire();
    const delay = Math.max(0, due - this.clock());
    this.timer = this.setTimer ? this.setTimer(fire, delay) : setTimeout(fire, delay);
    this.timer.unref?.();
  }
  #fire() {
    this.timer = null;
    this.armedAt = null;
    const ready = [...this.entries].filter(([, entry]) => entry.due <= this.clock());
    for (const [key, entry] of ready) {
      // An earlier due callback may replace or abort another due key.
      if (this.entries.get(key) !== entry) continue;
      entry.signal?.removeEventListener('abort', entry.abort);
      this.entries.delete(key);
      if (entry.signal?.aborted) continue;
      try { Promise.resolve(entry.callback()).catch(this.onError); }
      catch (error) { this.onError(error); }
    }
    this.#arm();
  }
}
