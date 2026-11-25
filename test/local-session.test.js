import test from 'node:test';
import assert from 'node:assert/strict';
import { LocalWorkspaceSessions, SESSION_COOKIE, CSRF_COOKIE } from '../src/local-session.js';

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
  const sessions = new LocalWorkspaceSessions();
  const response = responseStub();
  const session = sessions.bootstrap(request(), response);
  const setCookies = response.headers['set-cookie'];
  assert.equal(setCookies.length, 2);
  assert.match(setCookies.find(value => value.startsWith(`${SESSION_COOKIE}=`)), /HttpOnly/);
  assert.match(setCookies.find(value => value.startsWith(`${SESSION_COOKIE}=`)), /SameSite=Strict/);
  assert.doesNotMatch(setCookies.find(value => value.startsWith(`${CSRF_COOKIE}=`)), /HttpOnly/);
  assert.match(setCookies.find(value => value.startsWith(`${CSRF_COOKIE}=`)), /SameSite=Strict/);
  assert.ok(sessions.authorized({ headers: { cookie: `${SESSION_COOKIE}=${session.id}` } }));
});

test('mutations require the CSRF token bound to the current session', () => {
  const sessions = new LocalWorkspaceSessions();
  const response = responseStub();
  const session = sessions.bootstrap(request(), response);
  const authorized = { headers: { cookie: `${SESSION_COOKIE}=${session.id}; ${CSRF_COOKIE}=${session.csrf}`, 'x-unprompted-csrf': session.csrf } };
  assert.equal(sessions.csrfValid(authorized, sessions.authorized(authorized)), true);
  assert.equal(sessions.csrfValid({ headers: { 'x-unprompted-csrf': session.csrf } }, session), true);
  assert.equal(sessions.csrfValid({ headers: { 'x-unprompted-csrf': `${session.csrf}x` } }, session), false);
  assert.equal(sessions.csrfValid({ headers: {} }, session), false);
  assert.equal(sessions.csrfValid(authorized, null), false);
});

test('duplicate and malformed cookie names do not authenticate', () => {
  const sessions = new LocalWorkspaceSessions();
  const response = responseStub();
  const session = sessions.bootstrap(request(), response);
  assert.equal(sessions.authorized({ headers: { cookie: `${SESSION_COOKIE}=${session.id}; ${SESSION_COOKIE}=attacker` } }), null);
  assert.ok(sessions.authorized({ headers: { cookie: `${SESSION_COOKIE}=${session.id}; broken` } }));
  assert.equal(sessions.authorized({ headers: { authorization: `Bearer ${session.id}x` } }), null);
});

test('expired sessions are rejected and bootstrap rotates both capabilities', () => {
  let now = 1_000;
  const sessions = new LocalWorkspaceSessions({ now: () => now, ttlMs: 10 });
  const firstResponse = responseStub();
  const first = sessions.bootstrap(request(), firstResponse);
  now += 11;
  assert.equal(sessions.authorized({ headers: { cookie: `${SESSION_COOKIE}=${first.id}` } }), null);
  const nextResponse = responseStub();
  const next = sessions.bootstrap(request(`${SESSION_COOKIE}=${first.id}; ${CSRF_COOKIE}=${first.csrf}`), nextResponse);
  assert.notEqual(next.id, first.id);
  assert.notEqual(next.csrf, first.csrf);
  assert.equal(nextResponse.headers['set-cookie'].length, 2);
});

test('session table evicts the oldest capability at its configured bound', () => {
  let now = 0;
  const sessions = new LocalWorkspaceSessions({ now: () => now++, ttlMs: 1000, maxSessions: 2 });
  const first = sessions.bootstrap(request(), responseStub());
  const second = sessions.bootstrap(request(), responseStub());
  const third = sessions.bootstrap(request(), responseStub());
  assert.equal(sessions.authorized({ headers: { cookie: `${SESSION_COOKIE}=${first.id}` } }), null);
  assert.ok(sessions.authorized({ headers: { cookie: `${SESSION_COOKIE}=${second.id}` } }));
  assert.ok(sessions.authorized({ headers: { cookie: `${SESSION_COOKIE}=${third.id}` } }));
});
