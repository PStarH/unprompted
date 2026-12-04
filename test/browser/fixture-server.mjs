import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBootstrapToken } from '../../src/local-session.js';

const sessions = new Map();

export async function bootstrapFixtureSession(base, capability) {
  const bootstrapUrl = capability?.startsWith('http') ? capability : `${base}/?bootstrap=${encodeURIComponent(capability || '')}`;
  const response = await fetch(bootstrapUrl, { redirect: 'manual' });
  if (response.status !== 303) throw new Error(`Fixture session bootstrap failed: ${response.status}`);
  const setCookies = response.headers.getSetCookie();
  const cookie = setCookies.map(value => value.split(';', 1)[0]).join('; ');
  const csrf = setCookies.map(value => value.split(';', 1)[0]).find(value => value.startsWith('unprompted_csrf='))?.slice('unprompted_csrf='.length);
  if (!cookie.includes('unprompted_session=') || !csrf) throw new Error('Fixture session bootstrap did not set session and CSRF cookies.');
  sessions.set(base, { cookie, csrf });
  return { cookie, csrf };
}

export function clearFixtureSession(base) {
  sessions.delete(base);
}

export async function fixtureFetch(base, route, options = {}) {
  const session = sessions.get(base);
  const method = String(options.method || 'GET').toUpperCase();
  const headers = new Headers(options.headers || {});
  if (session) {
    headers.set('cookie', session.cookie);
    if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) headers.set('x-unprompted-csrf', session.csrf);
  }
  return fetch(`${base}${route}`, { ...options, headers });
}

export function fixturePost(base, route, data, { headers } = {}) {
  const requestHeaders = new Headers(headers);
  requestHeaders.set('content-type', 'application/json');
  return fixtureFetch(base, route, { method: 'POST', headers: requestHeaders, body: JSON.stringify(data) });
}

export async function startFixtureServer({ demo = false, desktop = false, ruleDemo = true, root: suppliedRoot = null, nodeArgs = [], serverEnv = {}, directory: suppliedDirectory = null } = {}) {
  const root = suppliedRoot || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const directory = suppliedDirectory || fs.mkdtempSync(path.join(os.tmpdir(), 'unprompted-browser-'));
  const bootstrapToken = createBootstrapToken();
  const browserBootstrapToken = createBootstrapToken();
  const reservation = net.createServer();
  await new Promise(resolve => reservation.listen(0, '127.0.0.1', resolve));
  const port = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(GOOGLE_|UNPROMPTED_)/i.test(key)));
  const child = spawn(process.env.UNPROMPTED_FIXTURE_NODE || process.execPath, [...nodeArgs, path.join(root, 'server.js')], {
    cwd: root, env: { ...env, PORT: String(port), UNPROMPTED_FORCE_SIMULATION: String(ruleDemo), ...(ruleDemo ? { UNPROMPTED_SHADOW_MODE: desktop ? 'true' : 'false' } : {}),
      UNPROMPTED_DEMO_MODE: String(demo && !desktop), UNPROMPTED_DESKTOP_APP: desktop ? '1' : '0',
      UNPROMPTED_CONFIG_DIR: path.join(directory, 'config'), UNPROMPTED_STATE_FILE: path.join(directory, 'state.json'),
      UNPROMPTED_GOOGLE_DESKTOP_CLIENT_FILE: path.join(directory, 'no-google-client.json'), ...serverEnv,
      UNPROMPTED_BOOTSTRAP_TOKEN: bootstrapToken, UNPROMPTED_UI_BOOTSTRAP_TOKEN: browserBootstrapToken },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let log = '';
  let spawnError;
  child.on('error', error => { spawnError = error; });
  child.stdout.on('data', chunk => { log += chunk; });
  child.stderr.on('data', chunk => { log += chunk; });
  const emergencyStop = () => { child.kill(); };
  process.once('exit', emergencyStop);
  const close = async () => {
    process.removeListener('exit', emergencyStop);
    if (child.exitCode === null && child.signalCode === null && !spawnError) {
      const exited = new Promise(resolve => child.once('exit', resolve));
      child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
      await exited;
      clearTimeout(timer);
    }
    if (!suppliedDirectory) fs.rmSync(directory, { recursive: true, force: true });
  };
  const base = `http://127.0.0.1:${port}`;
  try {
    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline) {
      if (spawnError) throw spawnError;
      if (child.exitCode !== null || child.signalCode !== null) throw new Error(`Fixture server exited: ${log}`);
      try {
        const response = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(500) });
        if (response.ok) {
          await bootstrapFixtureSession(base, bootstrapToken);
          return { base, bootstrapUrl: `${base}/?bootstrap=${encodeURIComponent(browserBootstrapToken)}`, close: async () => { clearFixtureSession(base); await close(); }, directory, processId: child.pid, log: () => log };
        }
      } catch { /* wait for the isolated server */ }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error(`Fixture server did not become ready: ${log}`);
  } catch (error) { await close(); throw error; }
}
