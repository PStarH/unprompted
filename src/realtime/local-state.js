import { randomUUID } from 'node:crypto';

/** Notification bookkeeping uses the workspace's existing durable store. No provider content is stored here. */
export class RealtimeState {
  constructor(store) { this.store = store; this.memory = new Map(); }
  read(key, fallback = null) {
    const database = this.store?.database;
    if (database) return JSON.parse(database.get(`realtime:${key}`, JSON.stringify(fallback)));
    return this.store?.state?.realtime?.[key] ?? this.memory.get(key) ?? fallback;
  }
  write(key, value) {
    const database = this.store?.database;
    if (database) database.atomic(() => database.set(`realtime:${key}`, JSON.stringify(value)));
    else if (this.store?.mutate) this.store.mutate(state => { (state.realtime ||= {})[key] = value; });
    else this.memory.set(key, value); // unit tests and standalone consumers only
    return value;
  }
  identity() { return this.read('device') || this.write('device', randomUUID()); }
}
