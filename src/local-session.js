import { randomBytes, timingSafeEqual } from 'node:crypto';

export const SESSION_COOKIE = 'unprompted_session';
export const CSRF_COOKIE = 'unprompted_csrf';

const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_SESSIONS = 32;
const token = () => randomBytes(32).toString('base64url');
export const createBootstrapToken = token;

function cookies(value) {
  if (typeof value !== 'string') return new Map();
  const values = new Map();
  for (const part of value.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 1) continue;
    const name = part.slice(0, separator).trim();
    const item = part.slice(separator + 1).trim();
    if (!name || values.has(name)) return new Map();
    values.set(name, item);
  }
  return values;
}

function sameSecret(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  const a = Buffer.from(left), b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

export class LocalWorkspaceSessions {
  #bootstrapTokens;

  constructor({ now = () => Date.now(), ttlMs = SESSION_TTL_MS, maxSessions = MAX_SESSIONS, bootstrapToken = token(), bootstrapTokens = null } = {}) {
    const capabilities = bootstrapTokens || [bootstrapToken];
    if (!Array.isArray(capabilities) || !capabilities.length || capabilities.some(value => typeof value !== 'string' || !/^[A-Za-z0-9_-]{40,}$/.test(value))) throw new TypeError('A valid local bootstrap capability is required.');
    this.now = now;
    this.ttlMs = ttlMs;
    this.maxSessions = maxSessions;
    this.#bootstrapTokens = new Set(capabilities);
    this.sessions = new Map();
  }

  #prune() {
    const now = this.now();
    for (const [id, session] of this.sessions) if (session.expiresAt <= now) this.sessions.delete(id);
    while (this.sessions.size >= this.maxSessions) this.sessions.delete(this.sessions.keys().next().value);
  }

  #newSession() {
    this.#prune();
    const session = { id: token(), csrf: token(), expiresAt: this.now() + this.ttlMs };
    this.sessions.set(session.id, session);
    return session;
  }

  #fromToken(id) {
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{40,}$/.test(id)) return null;
    const session = this.sessions.get(id);
    if (!session || session.expiresAt <= this.now()) {
      if (session) this.sessions.delete(id);
      return null;
    }
    return session;
  }

  #requestToken(req) {
    const authorization = req.headers.authorization;
    if (typeof authorization === 'string') {
      const match = authorization.match(/^Bearer ([A-Za-z0-9_-]{40,})$/);
      if (match) return match[1];
    }
    const header = req.headers['x-unprompted-session'];
    if (typeof header === 'string') return header;
    return cookies(req.headers.cookie).get(SESSION_COOKIE) || null;
  }

  authorized(req) {
    return this.#fromToken(this.#requestToken(req));
  }

  csrfValid(req, session) {
    const supplied = req.headers['x-unprompted-csrf'];
    if (typeof supplied !== 'string' || supplied.length < 40) return false;
    return sameSecret(supplied, session?.csrf);
  }

  #consumeBootstrap(capability) {
    if (typeof capability !== 'string') return false;
    for (const configured of this.#bootstrapTokens) {
      if (!sameSecret(capability, configured)) continue;
      this.#bootstrapTokens.delete(configured);
      return true;
    }
    return false;
  }

  bootstrap(req, res, { capability = null } = {}) {
    let session = this.#fromToken(cookies(req.headers.cookie).get(SESSION_COOKIE));
    if (capability !== null && !this.#consumeBootstrap(capability)) return null;
    if (!session && capability === null) return null;
    const setCookie = [];
    if (!session) {
      session = this.#newSession();
      setCookie.push(`${SESSION_COOKIE}=${session.id}; HttpOnly; Path=/; SameSite=Strict; Max-Age=${Math.floor(this.ttlMs / 1000)}`);
    }
    const suppliedCsrf = cookies(req.headers.cookie).get(CSRF_COOKIE);
    if (!sameSecret(suppliedCsrf, session.csrf)) setCookie.push(`${CSRF_COOKIE}=${session.csrf}; Path=/; SameSite=Strict; Max-Age=${Math.floor(this.ttlMs / 1000)}`);
    if (setCookie.length) res.setHeader('set-cookie', setCookie);
    return session;
  }
}
