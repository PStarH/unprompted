import test from 'node:test';
import assert from 'node:assert/strict';
import { LocalWorkspaceSessions, SESSION_COOKIE, CSRF_COOKIE } from '../src/local-session.js';

const BOOTSTRAP_TOKEN = 'b'.repeat(43);

function responseStub() {
  return { headers: {}, setHeader(name, value) { this.headers[name.toLowerCase()] = value; } };
}

function request(cookie = '') {
  return { headers: { cookie } };
}

function cookieValue(setCookies, name) {
  const header = setCookies.find(value => value.startsWith(`${name}=`));
  return header?.slice(name.length + 1).split(';', 1)[0] || null;
}

test('bootstrap issues an HttpOnly session and a same-site CSRF cookie', () => {
  const sessions = new LocalWorkspaceSessions({ bootstrapToken: BOOTSTRAP_TOKEN });
  const response = responseStub();
  const session = sessions.bootstrap(request(), response, { capability: BOOTSTRAP_TOKEN });
  const setCookies = response.headers['set-cookie'];
  assert.equal(setCookies.length, 2);
  assert.match(setCookies.find(value => value.startsWith(`${SESSION_COOKIE}=`)), /HttpOnly/);
  assert.match(setCookies.find(value => value.startsWith(`${SESSION_COOKIE}=`)), /SameSite=Strict/);
  assert.doesNotMatch(setCookies.find(value => value.startsWith(`${CSRF_COOKIE}=`)), /HttpOnly/);
  assert.match(setCookies.find(value => value.startsWith(`${CSRF_COOKIE}=`)), /SameSite=Strict/);
  assert.ok(sessions.authorized({ headers: { cookie: `${SESSION_COOKIE}=${session.id}` } }));
});

test('mutations require the CSRF token bound to the current session', () => {
  const sessions = new LocalWorkspaceSessions({ bootstrapToken: BOOTSTRAP_TOKEN });
  const response = responseStub();
  const session = sessions.bootstrap(request(), response, { capability: BOOTSTRAP_TOKEN });
  const authorized = { headers: { cookie: `${SESSION_COOKIE}=${session.id}; ${CSRF_COOKIE}=${session.csrf}`, 'x-unprompted-csrf': session.csrf } };
  assert.equal(sessions.csrfValid(authorized, sessions.authorized(authorized)), true);
  assert.equal(sessions.csrfValid({ headers: { 'x-unprompted-csrf': session.csrf } }, session), true);
  assert.equal(sessions.csrfValid({ headers: { 'x-unprompted-csrf': `${session.csrf}x` } }, session), false);
  assert.equal(sessions.csrfValid({ headers: {} }, session), false);
  assert.equal(sessions.csrfValid(authorized, null), false);
});

test('duplicate and malformed cookie names do not authenticate', () => {
  const sessions = new LocalWorkspaceSessions({ bootstrapToken: BOOTSTRAP_TOKEN });
  const response = responseStub();
  const session = sessions.bootstrap(request(), response, { capability: BOOTSTRAP_TOKEN });
  assert.equal(sessions.authorized({ headers: { cookie: `${SESSION_COOKIE}=${session.id}; ${SESSION_COOKIE}=attacker` } }), null);
  assert.ok(sessions.authorized({ headers: { cookie: `${SESSION_COOKIE}=${session.id}; broken` } }));
  assert.equal(sessions.authorized({ headers: { authorization: `Bearer ${session.id}x` } }), null);
});

test('expired sessions are rejected without a fresh startup capability', () => {
  let now = 1_000;
  const sessions = new LocalWorkspaceSessions({ now: () => now, ttlMs: 10, bootstrapToken: BOOTSTRAP_TOKEN });
  const firstResponse = responseStub();
  const first = sessions.bootstrap(request(), firstResponse, { capability: BOOTSTRAP_TOKEN });
  now += 11;
  assert.equal(sessions.authorized({ headers: { cookie: `${SESSION_COOKIE}=${first.id}` } }), null);
  const nextResponse = responseStub();
  assert.equal(sessions.bootstrap(request(`${SESSION_COOKIE}=${first.id}; ${CSRF_COOKIE}=${first.csrf}`), nextResponse), null);
  assert.equal(nextResponse.headers['set-cookie'], undefined);
});

test('session table evicts the oldest capability at its configured bound', () => {
  let now = 0;
  const firstToken = 'c'.repeat(43), secondToken = 'd'.repeat(43), thirdToken = 'e'.repeat(43);
  const sessions = new LocalWorkspaceSessions({ now: () => now++, ttlMs: 1000, maxSessions: 2, bootstrapTokens: [firstToken, secondToken, thirdToken] });
  const first = sessions.bootstrap(request(), responseStub(), { capability: firstToken });
  const second = sessions.bootstrap(request(), responseStub(), { capability: secondToken });
  const third = sessions.bootstrap(request(), responseStub(), { capability: thirdToken });
  assert.equal(sessions.authorized({ headers: { cookie: `${SESSION_COOKIE}=${first.id}` } }), null);
  assert.ok(sessions.authorized({ headers: { cookie: `${SESSION_COOKIE}=${second.id}` } }));
  assert.ok(sessions.authorized({ headers: { cookie: `${SESSION_COOKIE}=${third.id}` } }));
});

test('a startup capability is required once and cannot be replayed', () => {
  const sessions = new LocalWorkspaceSessions({ bootstrapToken: BOOTSTRAP_TOKEN });
  assert.equal(sessions.bootstrap(request(), responseStub()), null);
  const first = sessions.bootstrap(request(), responseStub(), { capability: BOOTSTRAP_TOKEN });
  assert.ok(first);
  assert.equal(sessions.bootstrap(request(), responseStub(), { capability: BOOTSTRAP_TOKEN }), null);
  assert.ok(sessions.authorized({ headers: { cookie: `${SESSION_COOKIE}=${first.id}` } }));
});
