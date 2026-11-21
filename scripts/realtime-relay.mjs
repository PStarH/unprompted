#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { createRelayServer, validateRelayConfig } from '../src/realtime/relay-server.js';
import { relayFetch } from '../src/realtime/relay-fetch.js';
import { accountBinding, relayURL } from '../src/realtime/relay-client.js';

const [command, ...args] = process.argv.slice(2);
const usage = `Usage:
  node scripts/realtime-relay.mjs init DIRECTORY https://events.example.com
  node scripts/realtime-relay.mjs bindings
  node scripts/realtime-relay.mjs add DIRECTORY PROVIDER ACCOUNT_BINDING
  node scripts/realtime-relay.mjs remove DIRECTORY ROUTE_ID
  node scripts/realtime-relay.mjs check DIRECTORY
  node scripts/realtime-relay.mjs verification DIRECTORY ROUTE_ID
  node scripts/realtime-relay.mjs serve DIRECTORY
Providers: github, slack, notion, todoist, google (Drive/Calendar), microsoft, gmail`;
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const write = (file, value, exclusive = false) => {
  const temporary = `${file}.${randomBytes(8).toString('hex')}.tmp`;
  try {
    const fd = fs.openSync(temporary, 'wx', 0o600);
    try { fs.writeFileSync(fd, JSON.stringify(value, null, 2) + '\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    if (exclusive) { fs.linkSync(temporary, file); fs.unlinkSync(temporary); }
    else fs.renameSync(temporary, file);
    const directory = fs.openSync(path.dirname(file), 'r');
    try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
  } finally { fs.rmSync(temporary, { force: true }); }
};
const secret = () => randomBytes(32).toString('hex');

async function main() {
  if (!command || command === '--help') { console.log(usage); return; }
  if (command === 'bindings') {
    const { defaultSetupDirectory } = await import('../src/setup.js');
    const setup = read(path.join(defaultSetupDirectory(), 'setup.json'));
    const bindings = Object.entries(setup.connections || {}).filter(([, value]) => value.account?.id)
      .map(([connector, value]) => ({ connector, binding: accountBinding(connector, value.account.id) }));
    const email = process.env.GOOGLE_ACCOUNT_EMAIL || setup.google?.accountEmail;
    if (email) bindings.push({ connector: 'google', binding: accountBinding('google', email) });
    console.log(JSON.stringify(bindings, null, 2)); return;
  }
  const directory = path.resolve(args[0] || 'data/realtime-relay');
  const serverPath = path.join(directory, 'server.json'), clientPath = path.join(directory, 'client.json');
  if (command === 'init') {
    const url = relayURL(args[1]).origin;
    // Refuse partial overwrite before creating either file.
    if (fs.existsSync(serverPath) || fs.existsSync(clientPath)) throw new Error('Configuration already exists.');
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const token = secret(), managementToken = secret();
    write(serverPath, { token, managementToken, routes: {} }, true);
    write(clientPath, { url, token, managementToken, sources: [] }, true);
    console.log('Created server.json and client.json with private file permissions. Keep both outside version control.'); return;
  }
  if (command === 'add') {
    const [, provider, binding] = args;
    const matchTemplates = { github: { repository: '' }, slack: { teamId: '' }, notion: { workspaceId: '' }, todoist: { userId: '' },
      google: { channelId: randomBytes(16).toString('hex'), resourceId: '' }, microsoft: { subscriptionId: '', tenantId: '', resource: '' }, gmail: { subscription: '', email: '' } };
    if (!matchTemplates[provider] || !/^[a-f0-9]{64}$/.test(binding || '')) throw new Error('Choose a supported provider and an account binding from the local bindings command.');
    const config = read(serverPath), client = read(clientPath), id = randomBytes(16).toString('hex');
    config.routes[id] = { provider, binding, secret: provider === 'notion' ? '' : secret(), match: matchTemplates[provider],
      ...(provider === 'gmail' ? { audience: `${client.url}/hooks/${id}`, serviceAccount: '' } : {}) };
    validateRelayConfig(config);
    client.sources.push({ connector: provider === 'gmail' ? 'google' : provider, route: id, binding });
    write(serverPath, config); write(clientPath, client);
    console.log(`Route: ${client.url}/hooks/${id}\nFill its provider match fields and provider secret in server.json, then configure the provider subscription. Copy client.json to the desktop only.`); return;
  }
  if (command === 'remove') {
    const id = args[1], config = read(serverPath), client = read(clientPath);
    if (!/^[a-zA-Z0-9_-]{16,80}$/.test(id || '')) throw new Error('Invalid route ID.');
    if (!Object.hasOwn(config.routes, id)) {
      if (!client.managementToken) throw new Error('Unknown route ID.');
      const response = await relayFetch(new URL('/v1/manage/' + id, relayURL(client.url)), { method: 'DELETE', headers: { authorization: `Bearer ${client.managementToken}` }, signal: AbortSignal.timeout(10000) });
      if (!response.ok) throw new Error('The relay could not remove the managed route.');
      client.sources = client.sources.filter(source => source.route !== id); write(clientPath, client);
      console.log('Removed managed route immediately. Disable its provider subscription on the desktop as well.'); return;
    }
    delete config.routes[id]; client.sources = client.sources.filter(source => source.route !== id);
    write(serverPath, config); write(clientPath, client);
    console.log('Removed route. Restart the relay to reject its deliveries; reconnect the desktop to refresh its routes.'); return;
  }
  if (command === 'check') {
    const config = validateRelayConfig(read(serverPath));
    const statePath = path.join(directory, 'state', 'notifications.json');
    if (fs.existsSync(statePath)) for (const [id, route] of Object.entries(read(statePath).managedRoutes || {})) { if (route === null) delete config.routes[id]; else config.routes[id] = route; }
    validateRelayConfig(config);
    const fields = { github: ['repository'], slack: ['teamId'], notion: ['workspaceId'], todoist: ['userId'], google: ['channelId', 'resourceId'], microsoft: ['subscriptionId', 'tenantId', 'resource'], gmail: ['subscription', 'email'] };
    const pending = Object.entries(config.routes).flatMap(([id, route]) => [
      ...(route.provider === 'microsoft' && route.subscription?.management === 'desktop' ? ['subscriptionId'] : fields[route.provider]).filter(key => !route.match?.[key]).map(key => `${id}: match.${key}`),
      ...(route.provider === 'notion' && !route.secret ? [`${id}: Notion verification pending`] : []),
      ...(route.provider === 'gmail' && (!route.audience || !route.serviceAccount) ? [`${id}: Pub/Sub identity configuration`] : [])
    ]);
    if (!Object.keys(config.routes).length) pending.push('Add at least one provider route.');
    for (const [id, route] of Object.entries(config.routes)) if (route.subscription?.expiresAt && (!Number.isFinite(Date.parse(route.subscription.expiresAt)) || Date.parse(route.subscription.expiresAt) <= Date.now())) pending.push(`${id}: subscription expiry needs attention`);
    console.log(pending.length ? `Configuration still needs:\n${pending.join('\n')}` : 'Local configuration is complete. Provider delivery and subscription renewal still require validation.');
    if (pending.length) process.exitCode = 1;
    return;
  }
  if (command === 'verification') {
    if (!/^[a-zA-Z0-9_-]{16,80}$/.test(args[1] || '')) throw new Error('Provide a route ID.');
    const client = read(clientPath), url = new URL(`/v1/verification/${args[1]}`, relayURL(client.url));
    const response = await relayFetch(url, { redirect: 'error', headers: { authorization: `Bearer ${client.managementToken || client.token}` }, signal: AbortSignal.timeout(10_000) });
    if (!response.ok) throw new Error('No pending verification is available.');
    const value = await response.json();
    const output = path.join(directory, 'notion-verification.json'); write(output, value);
    console.log('Saved pending token to notion-verification.json. Confirm it in Notion and set route.secret to that same token, then restart the relay.'); return;
  }
  if (command === 'serve') {
    const server = createRelayServer({ config: read(serverPath), statePath: path.join(directory, 'state', 'notifications.json') });
    const port = Number(process.env.RELAY_PORT || 8787);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid relay port.');
    server.listen(port, process.env.RELAY_HOST || '127.0.0.1', () => console.log('Realtime relay listening. Only notification metadata is persisted.'));
    const stop = () => { server.close(); server.closeAllConnections(); };
    process.once('SIGINT', stop); process.once('SIGTERM', stop); return;
  }
  throw new Error(usage);
}
main().catch(error => { console.error(error instanceof SyntaxError ? 'Configuration JSON is invalid.' : error.message); process.exitCode = 1; });
