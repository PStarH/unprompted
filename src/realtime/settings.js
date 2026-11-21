import { EVENT_GUIDES } from './guides.js';
import { relayFetch } from './relay-fetch.js';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { accountBinding, relayURL, loadRelayClient } from './relay-client.js';

const problem = (code, status = 400) => Object.assign(new Error(code), { code, status });
const secretFile = (directory, name) => directory ? path.join(directory, name) : null;
export function realtimeFiles(directory) {
  return { relay: process.env.UNPROMPTED_REALTIME_CONFIG || secretFile(directory, 'realtime-client.json'),
    slack: secretFile(directory, 'realtime-slack.json'), providers: secretFile(directory, 'realtime-providers.json') };
}
export function readRealtimeOptions(directory) {
  const files = realtimeFiles(directory);
  let relayConfig = null, slackToken = process.env.UNPROMPTED_SLACK_APP_TOKEN || '', slackBinding = null, configurationError = null;
  try { if (files.relay && fs.existsSync(files.relay)) relayConfig = loadRelayClient(files.relay); }
  catch { configurationError = 'Realtime configuration needs attention.'; }
  try { if (!slackToken && files.slack && fs.existsSync(files.slack)) { const saved = JSON.parse(fs.readFileSync(files.slack, 'utf8')); slackToken = saved.token || ''; slackBinding = saved.binding || null; } }
  catch { configurationError = 'Realtime configuration needs attention.'; }
  let providers = {};
  try { if (files.providers && fs.existsSync(files.providers)) providers = JSON.parse(fs.readFileSync(files.providers, 'utf8')); }
  catch { configurationError = 'Realtime provider configuration needs attention.'; }
  return { relayConfig, slackToken, slackBinding, configurationError, providers };
}
function save(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomBytes(8).toString('hex')}.tmp`;
  try {
    const fd = fs.openSync(temp, 'wx', 0o600);
    try { fs.writeFileSync(fd, JSON.stringify(data)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(temp, file);
    const directory = fs.openSync(path.dirname(file), 'r');
    try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
  }
  finally { fs.rmSync(temp, { force: true }); }
}
async function jsonResponse(response) {
  let size = 0; const chunks = [];
  for await (const chunk of response.body) { size += chunk.length; if (size > 256 * 1024) throw problem('REALTIME_INVALID_RESPONSE'); chunks.push(Buffer.from(chunk)); }
  try { return JSON.parse(Buffer.concat(chunks)); } catch { throw problem('REALTIME_INVALID_RESPONSE'); }
}

export class RealtimeSettings {
  constructor({ directory, connectors, fetchImpl = globalThis.fetch }) { Object.assign(this, { directory, connectors, fetchImpl }); this.generation = 0; }
  accounts() {
    return this.connectors().filter(c => c.live && (c.account?.id || c.config?.accountEmail)).map(c => ({
      connector: c.id, binding: accountBinding(c.id, c.account?.id || c.config.accountEmail)
    }));
  }
  describe() {
    const options = readRealtimeOptions(this.directory), accounts = this.accounts();
    return { relay: { configured: Boolean(options.relayConfig), url: options.relayConfig?.url || '',
      managed: Boolean(process.env.UNPROMPTED_REALTIME_CONFIG), managementConfigured: Boolean(options.relayConfig?.managementToken), subscriptionManagement: 'operator', subscriptionState: 'unverified',
      sources: accounts.filter(account => options.relayConfig?.sources.some(source => source.connector === account.connector && source.binding === account.binding)).map(a => a.connector) },
      slack: { configured: Boolean(options.slackToken), managed: Boolean(process.env.UNPROMPTED_SLACK_APP_TOKEN) },
      providers: Object.entries(options.providers).filter(([connector, value]) => accounts.some(a => a.connector === connector && a.binding === value.binding)).map(([connector, value]) => ({ connector, enabled: value.enabled, gmailPush: value.gmailPush === true, binding: value.binding,
        repositories: value.repositories || [], appId: value.appId || '', tenantId: value.tenantId || '', configTokenConfigured: Boolean(value.configAccessToken), projectId: value.projectId || '', serviceAccount: value.serviceAccount || '', signingSecretConfigured: Boolean(value.signingSecret) })),
      guides: EVENT_GUIDES, accounts, error: options.configurationError ? 'REALTIME_CONFIG_INVALID' : null };
  }
  async connectRelay(input) {
    if (process.env.UNPROMPTED_REALTIME_CONFIG) throw problem('REALTIME_ENV_MANAGED', 409);
    const generation = ++this.generation, accounts = this.accounts(), snapshot = JSON.stringify(accounts);
    let url;
    try { url = relayURL(String(input?.url || '').trim()).origin; } catch { throw problem('REALTIME_URL_INVALID'); }
    const saved = readRealtimeOptions(this.directory).relayConfig;
    const token = input?.token || (saved?.url === url ? saved.token : '');
    if (typeof token !== 'string' || !/^[A-Za-z0-9._~-]{32,256}$/.test(token)) throw problem('REALTIME_TOKEN_REQUIRED');
    let response, data;
    try {
      response = await (this.fetchImpl === globalThis.fetch ? relayFetch : this.fetchImpl)(new URL('/v1/events', url), { redirect: 'error', signal: AbortSignal.timeout(8000), headers: { authorization: `Bearer ${token}` } });
      if (response.status === 401 || response.status === 403) throw problem('REALTIME_UNAUTHORIZED');
      if (!response.ok) throw problem('REALTIME_UNREACHABLE', 502);
      data = await jsonResponse(response);
    } catch (error) { throw error.code?.startsWith('REALTIME_') ? error : problem('REALTIME_UNREACHABLE', 502); }
    if (!Array.isArray(data.routes) || data.routes.length > 100 || typeof data.epoch !== 'string') throw problem('REALTIME_INVALID_RESPONSE');
    const sources = data.routes.flatMap(route => {
      if (!/^[a-zA-Z0-9_-]{16,80}$/.test(route?.id || '')) return [];
      const account = accounts.find(a => a.binding === route.binding);
      return account ? [{ ...account, route: route.id }] : [];
    });
    let managementToken = input?.managementToken || (saved?.url === url ? saved.managementToken : '');
    if (managementToken) {
      if (!/^[A-Za-z0-9._~-]{32,256}$/.test(managementToken)) throw problem('REALTIME_TOKEN_REQUIRED');
      const managed = await (this.fetchImpl === globalThis.fetch ? relayFetch : this.fetchImpl)(new URL('/v1/manage', url), { headers: { authorization: `Bearer ${managementToken}` }, redirect: 'error', signal: AbortSignal.timeout(8000) });
      if (!managed.ok || !(await jsonResponse(managed)).management) throw problem('REALTIME_UNAUTHORIZED');
    }
    if (!sources.length && !managementToken) throw problem(accounts.length ? 'REALTIME_NO_MATCH' : 'REALTIME_CONNECT_SOURCE_FIRST', 409);
    if (generation !== this.generation || snapshot !== JSON.stringify(this.accounts())) throw problem('REALTIME_ACCOUNT_CHANGED', 409);
    save(realtimeFiles(this.directory).relay, { url, token, sources, ...(managementToken ? { managementToken } : {}) });
    return this.describe();
  }
  async connectSlack(input) {
    if (process.env.UNPROMPTED_SLACK_APP_TOKEN) throw problem('REALTIME_ENV_MANAGED', 409);
    const generation = ++this.generation, account = this.accounts().find(a => a.connector === 'slack');
    if (!account) throw problem('REALTIME_CONNECT_SLACK_FIRST', 409);
    const token = String(input?.token || '').trim();
    if (!/^xapp-[A-Za-z0-9-]{10,1000}$/.test(token)) throw problem('REALTIME_SLACK_TOKEN_INVALID');
    try {
      const response = await this.fetchImpl('https://slack.com/api/apps.connections.open', { method: 'POST', redirect: 'error',
        headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(8000) });
      const data = await jsonResponse(response);
      const url = data.ok && typeof data.url === 'string' ? new URL(data.url) : null;
      if (!response.ok || !url || url.protocol !== 'wss:' || !url.hostname.endsWith('.slack.com')) throw problem('REALTIME_SLACK_REJECTED');
    } catch (error) { throw error.code?.startsWith('REALTIME_') ? error : problem('REALTIME_UNREACHABLE', 502); }
    if (generation !== this.generation || !this.accounts().some(a => a.connector === 'slack' && a.binding === account.binding)) throw problem('REALTIME_ACCOUNT_CHANGED', 409);
    save(realtimeFiles(this.directory).slack, { token, binding: account.binding });
    return this.describe();
  }
  configureProvider(input) {
    const account = this.accounts().find(a => a.connector === input?.connector);
    if (!account || !['google', 'microsoft', 'github', 'slack', 'notion', 'todoist'].includes(account.connector)) throw problem('REALTIME_CONNECT_SOURCE_FIRST', 409);
    if (typeof input.enabled !== 'boolean' || input.gmailPush != null && typeof input.gmailPush !== 'boolean') throw problem('REALTIME_INVALID_RESPONSE');
    const allowed = ['connector', 'enabled', 'gmailPush', 'repositories', 'projectId', 'serviceAccount', 'signingSecret', 'tenantId', 'appId', 'configAccessToken', 'configRefreshToken'];
    if (Object.keys(input).some(key => !allowed.includes(key)) || input.repositories && (!Array.isArray(input.repositories) || input.repositories.length > 50 || input.repositories.some(r => !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(r))) ||
        input.projectId && !/^[a-z][a-z0-9-]{4,62}$/.test(input.projectId) || input.serviceAccount && !/^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+\.iam\.gserviceaccount\.com$/.test(input.serviceAccount) ||
        input.signingSecret && (typeof input.signingSecret !== 'string' || input.signingSecret.length < 16 || input.signingSecret.length > 1024) ||
        input.tenantId && !/^[a-f0-9-]{32,40}$/i.test(input.tenantId) ||
        input.appId && !/^A[A-Z0-9]{5,32}$/.test(input.appId) || ['configAccessToken', 'configRefreshToken'].some(key => input[key] && (typeof input[key] !== 'string' || input[key].length < 16 || input[key].length > 2000))) throw problem('REALTIME_INVALID_RESPONSE');
    const options = readRealtimeOptions(this.directory), previous = options.providers[account.connector];
    const value = { ...input, binding: account.binding };
    if (previous?.binding === account.binding) for (const key of ['signingSecret', 'configAccessToken', 'configRefreshToken']) if (!value[key]) value[key] = previous[key];
    save(realtimeFiles(this.directory).providers, { ...options.providers, [account.connector]: value });
    this.generation++; return this.describe();
  }
  forgetProvider(connector) {
    const options = readRealtimeOptions(this.directory);
    delete options.providers[connector]; save(realtimeFiles(this.directory).providers, options.providers);
    if (connector === 'slack' && !process.env.UNPROMPTED_SLACK_APP_TOKEN) fs.rmSync(realtimeFiles(this.directory).slack, { force: true });
    this.generation++;
  }
  disconnect(kind) {
    if (!['relay', 'slack'].includes(kind)) throw problem('REALTIME_INVALID_KIND');
    if (kind === 'relay' ? process.env.UNPROMPTED_REALTIME_CONFIG : process.env.UNPROMPTED_SLACK_APP_TOKEN) throw problem('REALTIME_ENV_MANAGED', 409);
    this.generation++;
    fs.rmSync(realtimeFiles(this.directory)[kind], { force: true });
    return this.describe();
  }
}
