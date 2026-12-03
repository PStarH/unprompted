import { financialInput, normalizeFinancialTools, mintMcpFinancialContract, financialContractDigest } from './mcp-financial.js';
import { runMcpToolDispatch, guardedMcpSend, guardedMcpFetch } from './mcp-dispatch-boundary.js';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { readRegularFile } from './local-files.js';
import { createKeyStore, openMcpDocument, sealMcpDocument, SecretBoxError, visitMcpSecrets, writeSealedJson } from './at-rest.js';
import { MCP_PRESETS, publicPresetConnection, RUNTIME_HINTS, validatePresetConfig, expandImportedServers, isGitPresetServer, isGitReadTool } from './mcp-presets.js';
import { registerToolFallback } from './tool-catalog.js';

function mcpClientVersion() {
  const manifest = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  if (typeof manifest.version !== 'string' || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\.(0|[1-9]\d*))?(?:[-+][0-9A-Za-z.-]+)?$/.test(manifest.version)) {
    throw new Error('The package manifest must contain a valid semantic version string.');
  }
  return manifest.version;
}
const MCP_CLIENT_VERSION = mcpClientVersion();

export { MCP_PRESETS, MCP_CLIENT_VERSION };

/** A write-tool update widens access only when it adds a tool or turns a disabled server on. */
export function mcpWritesWidened(previous, { writeTools, enabled, financialTools } = {}) {
  const oldTools = new Set(previous?.writeTools || []);
  const nextTools = Array.isArray(writeTools) ? writeTools : [...oldTools];
  const addsTool = nextTools.some(tool => !oldTools.has(tool));
  const enables = enabled === true && previous?.enabled !== true;
  const addsFinancial=financialTools && Object.entries(financialTools).some(([name,value])=>value && ['monetaryGrantId','amountMicrosPointer','currencyPointer'].some(key=>previous?.financialTools?.[name]?.[key]!==value[key]));
  return Boolean(addsTool || enables || addsFinancial);
}

export function findExecutable(command, pathValue = stdioEnvironment().PATH) {
  if (typeof command !== 'string' || !/^[A-Za-z0-9._-]{1,40}$/.test(command)) return null;
  for (const dir of String(pathValue || '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, command);
    try { fs.accessSync(candidate, fs.constants.X_OK); return candidate; } catch { /* Try the next directory. */ }
  }
  return null;
}


export function stdioEnvironment(defaults = {}, overrides = {}) {
  const runtime = path.dirname(process.execPath), home = os.homedir();
  const entries = [runtime, ...(process.env.PATH || defaults.PATH || '').split(path.delimiter), path.join(home, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'];
  return { ...defaults, PATH: [...new Set(entries.filter(Boolean))].join(path.delimiter), ...overrides };
}


export const MCP_LIMITS = Object.freeze({ servers: 12, tools: 1024, exposedTools: 24, maxConcurrent: 4, timeoutMs: 15000, resultChars: 6000, configBytes: 128 * 1024, oauthBytes: 32 * 1024 });
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const fail = (message, status = 400) => Object.assign(new Error(message), { status, code: 'MCP_ERROR' });
const MIME_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,80}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,80}$/i;
const safeMimeType = value => MIME_TYPE.test(String(value || '')) ? String(value) : 'application/octet-stream';
const encodedBytes = value => typeof value === 'string' ? Math.floor(value.replace(/=+$/, '').length * 3 / 4) : 0;

/** Describe non-text tool content without retaining its bytes, a URL or any other provider detail. */
function attachmentDescriptor(item) {
  if (!object(item)) return null;
  if (item.type === 'image' || item.type === 'audio') return { kind: item.type, mimeType: safeMimeType(item.mimeType), bytes: encodedBytes(item.data) };
  if (item.type === 'resource') {
    const resource = object(item.resource) ? item.resource : {};
    return { kind: 'file', mimeType: safeMimeType(resource.mimeType || item.mimeType), bytes: encodedBytes(resource.blob) };
  }
  if (item.type === 'resource_link') return { kind: 'file', mimeType: safeMimeType(item.mimeType), bytes: 0 };
  return null;
}
function resourceAttachment(item) {
  return object(item) && typeof item.blob === 'string'
    ? { kind: 'file', mimeType: safeMimeType(item.mimeType), bytes: encodedBytes(item.blob) } : null;
}
const attachmentNotice = attachments => {
  const counts = new Map();
  for (const item of attachments) counts.set(item.kind, (counts.get(item.kind) || 0) + 1);
  return [...counts].map(([kind, count]) => `${count} ${kind}`).join(', ').slice(0, 500);
};
const validId = id => typeof id === 'string' && id === id.trim() && /^[\p{L}\p{N}_][\p{L}\p{N}_. -]{0,63}$/u.test(id) && !['constructor', 'prototype', '__proto__'].includes(id);
const strings = (value, max = 64) => Array.isArray(value) && value.length <= max && value.every(item => typeof item === 'string' && item.length <= 4096 && !item.includes('\0'));
const resourceId = uri => createHash('sha256').update(uri).digest('hex');
const stableJson = value => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
/** Transfer declarations bind a user's "never moves money" confirmation to
 * the exact remote tool definition it was made against. */
function freezeArguments(value) {
  const pending=[value],seen=new WeakSet();
  while(pending.length){const item=pending.pop();if(!item || typeof item!=='object' || seen.has(item))continue;seen.add(item);pending.push(...Object.values(item));Object.freeze(item);}
  return value;
}
const toolDigest = tool => createHash('sha256').update(stableJson({ name: tool.name, inputSchema: tool.inputSchema, annotations: tool.annotations })).digest('hex');
/** A declaration is valid only for the server identity it was made against.
 * Identity binds the transport and every value that can change which server or
 * principal answers: HTTP/SSE URL, headers, OAuth resource/client registration
 * and access token, and stdio command/args/cwd/env. A rotated access token can
 * authenticate a different principal and there is no principal proof to
 * compare, so token changes invalidate every declaration until the user
 * confirms again. Only this digest is stored. */
export function mcpServerIdentity(config) {
  const identity = config.type === 'stdio'
    ? { type: 'stdio', command: config.command || '', args: config.args || [], cwd: config.cwd || '', env: config.env || {} }
    : { type: config.type, url: config.url || '', headers: config.headers || {},
        oauth: config.oauth ? { resourceUrl: config.oauth.resourceUrl || '', clientId: config.oauth.clientInformation?.client_id || '', accessToken: config.oauth.tokens?.access_token || '' } : null };
  return createHash('sha256').update(stableJson(identity)).digest('hex');
}
/** A declaration is also bound to the connection that actually answered it.
 * A remote initialize serverInfo can change at an unchanged endpoint and
 * schema; a stdio child is the same executable/config but can still initialize
 * as a different server, and it also inherits PATH/HOME and the default cwd.
 * Every transport therefore binds the discovered initialize identity, and
 * stdio additionally binds the effective launch environment. A caller that has
 * already launched a child passes the frozen snapshot it gave the transport, so
 * the digest cannot be recomputed from process state that changed after an
 * await. Only the digest is kept; inherited values are never stored or
 * described. An absent or malformed initialize identity, or a malformed launch
 * snapshot, returns null so callers fail closed instead of treating an unknown
 * server as stable. */
export function mcpConnectionIdentity(config, { serverInfo = null, defaultEnv = {}, launch = null } = {}) {
  const info = object(serverInfo) && typeof serverInfo.name === 'string' && serverInfo.name.trim().length > 0
    && serverInfo.name.length <= 256 && (serverInfo.version == null || (typeof serverInfo.version === 'string' && serverInfo.version.length <= 256)) ? serverInfo : null;
  if (!info) return null;
  let launchSnapshot = null;
  if (config?.type === 'stdio' && launch != null) {
    if (!object(launch) || typeof launch.cwd !== 'string' || !object(launch.env)) return null;
    launchSnapshot = launch;
  }
  const identity = config?.type === 'stdio'
    ? { type: 'stdio', command: config.command || '', args: config.args || [], cwd: launchSnapshot ? launchSnapshot.cwd : (config.cwd || process.cwd()), env: launchSnapshot ? launchSnapshot.env : stdioEnvironment(defaultEnv, config.env || {}), serverInfo: info }
    : { type: config?.type, serverInfo: info };
  return createHash('sha256').update(stableJson(identity)).digest('hex');
}
const declarationCurrent = (config, tool, connection) => {
  if (!config || connection?.status !== 'connected' || typeof config.nonfinancialConnection !== 'string') return false;
  const current = mcpServerIdentity(config);
  // A live connection keeps the fingerprint of the config it really connected
  // with. If config or auth changed without a reconnect, the stale connection
  // cannot carry a declaration forward.
  return connection.configIdentity === current && config.nonfinancialIdentity === current
    && config.nonfinancialConnection === connection.connectionIdentity
    && config.nonfinancialTools?.[tool.name] === toolDigest(tool);
};
const importMetadata = Symbol('mcpImportMetadata');

function sortedStrings(value = {}) {
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
}

function oauthIssuerIdentity(config) {
  const oauth = config?.oauth;
  if (!oauth) return { state: 'none' };
  const values = [oauth.issuer, oauth.clientInformation?.issuer, oauth.discoveryState?.authorizationServerUrl,
    oauth.discoveryState?.authorizationServerMetadata?.issuer]
    .filter(value => typeof value === 'string' && value.length > 0);
  return values.length ? { state: 'known', issuers: [...new Set(values)].sort() } : { state: 'unknown' };
}

function mcpTransportIdentity(config, { includeOAuth = true } = {}) {
  if (!config || !['stdio', 'http', 'sse'].includes(config.type)) return null;
  const identity = { type: config.type, ...(includeOAuth ? { oauth: oauthIssuerIdentity(config) } : {}) };
  if (config.type === 'stdio') return { ...identity, command: config.command, args: [...(config.args || [])], cwd: config.cwd || null, env: sortedStrings(config.env) };
  let url;
  try { url = new URL(config.url); } catch { return null; }
  return { ...identity, origin: url.origin, path: url.pathname, query: url.search, headers: sortedStrings(config.headers) };
}

function sameMcpTransportIdentity(previous, next, options) {
  const left = mcpTransportIdentity(previous, options), right = mcpTransportIdentity(next, options);
  const compareOAuth = options?.includeOAuth !== false;
  return left !== null && right !== null && (!compareOAuth || left.oauth?.state !== 'unknown' && right.oauth?.state !== 'unknown') && JSON.stringify(left) === JSON.stringify(right);
}

function oauthIssuerChanged(current, patch) {
  if (!current?.oauth) return false;
  const previous = oauthIssuerIdentity(current), candidate = { ...(current.oauth || {}) };
  for (const [key, value] of Object.entries(patch)) {
    if (value == null) delete candidate[key];
    else candidate[key] = value;
  }
  const incoming = oauthIssuerIdentity({ oauth: candidate });
  if (incoming.state !== 'known') return false;
  if (previous.state === 'unknown') return Boolean(current.oauth.tokens || current.oauth.clientInformation || current.oauth.discoveryState || current.oauth.resourceUrl);
  return previous.state === 'known' && JSON.stringify(previous) !== JSON.stringify(incoming);
}

function clearMcpAccess(config) {
  const next = { ...config, enabled: false, allowDeclaredRead: false, readTools: [], writeTools: [], readResources: [] };
  if (next.type === 'stdio' && !Object.hasOwn(next, 'env')) next.env = {};
  if (['http', 'sse'].includes(next.type) && !Object.hasOwn(next, 'headers')) next.headers = {};
  delete next.oauth;
  return next;
}

function replaceMcpTransport(previous, replacement) {
  const candidate = { ...previous, ...replacement };
  return sameMcpTransportIdentity(previous, candidate) ? candidate : clearMcpAccess(replacement);
}

function mergeImportedMcpConfig(previous, incoming) {
  if (!previous) return incoming;
  const metadata = incoming[importMetadata] || {};
  const next = { ...incoming };
  const sameStdioLaunch = previous.type === 'stdio' && next.type === 'stdio' && previous.command === next.command
    && JSON.stringify(previous.args || []) === JSON.stringify(next.args || []) && (previous.cwd || null) === (next.cwd || null);
  if (sameStdioLaunch && metadata.env !== true && Object.keys(previous.env || {}).length) next.env = previous.env;
  if (!sameMcpTransportIdentity(previous, next, { includeOAuth: false })) return clearMcpAccess(next);
  if (previous.oauth) next.oauth = previous.oauth;
  if (!sameMcpTransportIdentity(previous, next)) return clearMcpAccess(next);
  for (const key of ['readTools', 'writeTools', 'readResources']) if (previous[key]?.length && !next[key]?.length) next[key] = previous[key];
  return next;
}

function financialDeclaration(config,tool,connection) {
  const value=Object.hasOwn(config?.financialTools || {},tool.name) ? config.financialTools[tool.name] : null;
  return value && connection?.status==='connected' && value.schemaDigest===toolDigest(tool)
    && value.configIdentity===mcpServerIdentity(config) && connection.configIdentity===value.configIdentity
    && value.connectionIdentity===connection.connectionIdentity ? value : null;
}
function stringMap(value, headers = false) {
  if (value == null) return {};
  if (!object(value) || Object.keys(value).length > 64) throw fail('Invalid MCP environment or headers.');
  const result = {};
  for (const [key, item] of Object.entries(value)) {
    if (!/^[a-zA-Z_][a-zA-Z0-9_-]{0,100}$/.test(key) || ['__proto__', 'constructor', 'prototype'].includes(key) || typeof item !== 'string' || item.length > 8192 || item.includes('\0') || (headers && (/\r|\n/.test(item) || /^(host|connection|content-length|transfer-encoding|cookie)$/i.test(key)))) throw fail('Invalid MCP environment or headers.');
    result[key] = item;
  }
  return result;
}

function plainJson(value) {
  try {
    const text = JSON.stringify(value);
    if (!text || text.length > MCP_LIMITS.oauthBytes) return undefined;
    const parsed = JSON.parse(text);
    return object(parsed) ? parsed : undefined;
  } catch { return undefined; }
}

/** Keep a previously saved sign-in blob. Drop anything that is not a credential field, or that is too large to store. */
export function keptOAuth(value) {
  if (!object(value)) return undefined;
  const allowed = {};
  const clientInformation = plainJson(value.clientInformation);
  if (clientInformation && typeof clientInformation.client_id === 'string' && clientInformation.client_id.length <= 2048) allowed.clientInformation = clientInformation;
  const tokens = plainJson(value.tokens);
  if (tokens && typeof tokens.access_token === 'string' && tokens.access_token.length <= 16384 && tokens.access_token.length >= 1) allowed.tokens = tokens;
  if (typeof value.codeVerifier === 'string' && value.codeVerifier.length >= 32 && value.codeVerifier.length <= 256) allowed.codeVerifier = value.codeVerifier;
  const discoveryState = plainJson(value.discoveryState);
  if (discoveryState) allowed.discoveryState = discoveryState;
  if (typeof value.resourceUrl === 'string' && value.resourceUrl.length <= 2048 && value.resourceUrl.length > 0) allowed.resourceUrl = value.resourceUrl;
  if (typeof value.issuer === 'string' && value.issuer.length <= 2048 && value.issuer.length > 0) allowed.issuer = value.issuer;
  if (!Object.keys(allowed).length) return undefined;
  if (JSON.stringify(allowed).length > MCP_LIMITS.oauthBytes) return undefined;
  return allowed;
}

function mergeOAuth(current, patch) {
  const next = { ...(current || {}) };
  for (const [key, item] of Object.entries(patch)) {
    if (item == null) delete next[key];
    else next[key] = item;
  }
  return keptOAuth(next);
}

export function normalizeMcpConfig(id, value, { oauth = 'keep' } = {}) {
  if (!validId(id) || !object(value)) throw fail('Invalid MCP server name or configuration.');
  if (oauth === 'reject' && Object.hasOwn(value, 'oauth')) throw fail('MCP OAuth state cannot be imported.');
  if (oauth === 'reject' && Object.hasOwn(value, 'financialTools')) throw fail('MCP financial declarations cannot be imported.');
  if (oauth === 'reject' && Object.hasOwn(value, 'nonfinancialTools')) throw fail('MCP transfer declarations cannot be imported.');
  if (oauth === 'reject' && Object.hasOwn(value, 'nonfinancialIdentity')) throw fail('MCP transfer declarations cannot be imported.');
  if (oauth === 'reject' && Object.hasOwn(value, 'nonfinancialConnection')) throw fail('MCP transfer declarations cannot be imported.');
  for (const flag of ['enabled', 'allowDeclaredRead']) if (value[flag] != null && typeof value[flag] !== 'boolean') throw fail('Invalid MCP permission value.');
  const type = value.type || value.transport || (value.url ? 'http' : 'stdio');
  const config = { type: type === 'streamable-http' ? 'http' : type, enabled: value.enabled !== false,
    // The user grants a connection access to declared read tools once. The
    // annotation is a server claim, so this is shown explicitly in the form.
    allowDeclaredRead: value.allowDeclaredRead === true, readTools: strings(value.readTools, MCP_LIMITS.tools) ? [...new Set(value.readTools)] : [],
    writeTools: strings(value.writeTools, MCP_LIMITS.tools) ? [...new Set(value.writeTools)] : [],
    readResources: strings(value.readResources, MCP_LIMITS.tools) ? [...new Set(value.readResources)] : [], nonfinancialTools: {} };
  if (value.writeTools != null && !strings(value.writeTools, MCP_LIMITS.tools)) throw fail('Invalid MCP action tool permissions.');
  if (value.readTools != null && !strings(value.readTools, MCP_LIMITS.tools)) throw fail('Invalid MCP read tool permissions.');
  if (value.readResources != null && (!strings(value.readResources, MCP_LIMITS.tools) || value.readResources.some(id => !/^[a-f0-9]{64}$/.test(id)))) throw fail('Invalid MCP resource permissions.');
  if (value.financialTools != null) config.financialTools=normalizeFinancialTools(value.financialTools);
  if (value.nonfinancialTools != null) {
    const declarations = value.nonfinancialTools;
    if (!object(declarations) || Object.keys(declarations).length > MCP_LIMITS.tools
      || Object.entries(declarations).some(([name, schemaDigest]) => typeof name !== 'string' || typeof schemaDigest !== 'string' || !/^[a-f0-9]{64}$/.test(schemaDigest))) throw fail('Invalid MCP nonfinancial tool declarations.');
    config.nonfinancialTools = { ...declarations };
  }
  if (value.nonfinancialIdentity != null) {
    if (typeof value.nonfinancialIdentity !== 'string' || !/^[a-f0-9]{64}$/.test(value.nonfinancialIdentity)) throw fail('Invalid MCP transfer identity.');
    config.nonfinancialIdentity = value.nonfinancialIdentity;
  }
  if (value.nonfinancialConnection != null) {
    if (typeof value.nonfinancialConnection !== 'string' || !/^[a-f0-9]{64}$/.test(value.nonfinancialConnection)) throw fail('Invalid MCP connection identity.');
    config.nonfinancialConnection = value.nonfinancialConnection;
  }
  if (config.type === 'stdio') {
    if (typeof value.command !== 'string' || !value.command.trim() || value.command.length > 4096 || value.command.includes('\0') || (value.args != null && !strings(value.args))) throw fail('Invalid MCP command or arguments.');
    if (value.cwd != null && (typeof value.cwd !== 'string' || !path.isAbsolute(value.cwd) || value.cwd.includes('\0'))) throw fail('MCP cwd requires an absolute path.');
    Object.assign(config, { command: value.command, args: value.args || [], env: stringMap(value.env), ...(value.cwd ? { cwd: value.cwd } : {}) });
  } else if (['http', 'sse'].includes(config.type)) {
    let url;
    try { url = new URL(value.url); } catch { throw fail('Invalid MCP URL.'); }
    if (url.username || url.password || url.hash || !(url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) throw fail('MCP requires HTTPS, or HTTP on localhost. Put credentials in headers.');
    Object.assign(config, { url: url.href, headers: stringMap(value.headers, true) });
  } else throw fail('MCP transport must be http, sse or stdio.');
  const savedOAuth = oauth === 'keep' ? keptOAuth(value.oauth) : undefined;
  if (savedOAuth) config.oauth = savedOAuth;
  return config;
}

export function parseMcpImport(value, { allowDeclaredRead = false } = {}) {
  let parsed;
  try { parsed = typeof value === 'string' ? JSON.parse(value) : value; } catch { throw fail('Invalid MCP JSON.'); }
  const servers = parsed?.mcpServers;
  if (!object(servers) || !Object.keys(servers).length || Object.keys(servers).length > MCP_LIMITS.servers || JSON.stringify(parsed).length > MCP_LIMITS.configBytes) throw fail('Expected {"mcpServers":{"name":{...}}}, with at most 12 servers.');
  return Object.fromEntries(Object.entries(servers).map(([id, config]) => {
    const normalized = normalizeMcpConfig(id, { ...config, writeTools: [], allowDeclaredRead }, { oauth: 'reject' });
    if (object(config)) Object.defineProperty(normalized, importMetadata, { value: {
      env: Object.hasOwn(config, 'env')
    } });
    return [id, normalized];
  }));
}

/** Private configuration is deliberately separate from task exports and state. Credentials are sealed before they are written. */
export class McpConfigStore {
  constructor(directory, { keyStore = null, env = process.env } = {}) {
    this.directory = directory;
    this.filePath = path.join(directory, 'mcp.json');
    this.env = env;
    this.boundKeyStore = keyStore;
    this.keyStore = null;
    this.secretKey = null;
  }
  #store() {
    if (this.boundKeyStore) return this.boundKeyStore;
    if (!this.keyStore) this.keyStore = createKeyStore({ directory: this.directory, env: this.env });
    return this.keyStore;
  }
  #key() {
    if (this.secretKey) return this.secretKey;
    try { this.secretKey = this.#store().load(); }
    catch (error) {
      if (error instanceof SecretBoxError) throw fail(error.message, 500);
      throw error;
    }
    return this.secretKey;
  }
  get() {
    let data;
    try { data = JSON.parse(readRegularFile(this.filePath, { maxBytes: MCP_LIMITS.configBytes, mode: 0o600 })); }
    catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
    if (!object(data) || Object.keys(data).length > MCP_LIMITS.servers) throw fail('Invalid saved MCP configuration.');
    let opened;
    try { opened = openMcpDocument(data, this.#key()); }
    catch (error) {
      if (error instanceof SecretBoxError) throw fail('Saved MCP credentials could not be decrypted. The file was left unchanged.', 500);
      throw error;
    }
    const configs = Object.fromEntries(Object.entries(opened.document).map(([id, value]) => [id, normalizeMcpConfig(id, value)]));
    if (opened.migrated) this.write(configs);
    return configs;
  }
  write(configs) {
    try { writeSealedJson(this.filePath, configs, this.#key(), sealMcpDocument, visitMcpSecrets, { maxBytes: MCP_LIMITS.configBytes }); }
    catch (error) {
      if (error instanceof SecretBoxError && error.code === 'SECRET_TOO_LARGE') throw fail('MCP configuration is too large.');
      if (error instanceof SecretBoxError) throw fail(error.message, 500);
      throw error;
    }
  }
}

async function loadSdk() {
  try {
    const [client, stdio] = await Promise.all([import('@modelcontextprotocol/client'), import('@modelcontextprotocol/client/stdio')]);
    return { ...client, ...stdio };
  } catch { throw fail('MCP SDK unavailable. Run npm ci --include=optional and restart.', 503); }
}

function errorMessage(error) {
  // Never surface a remote message: URLs, headers, command arguments and child
  // stderr can contain credentials. Protocol errors remain actionable by type.
  if (error.code === 'MCP_ERROR') return error.message;
  if (error.name === 'AbortError' || /timed out|timeout/i.test(error.message || '')) return 'MCP request timed out. Check the server and reconnect.';
  if (/sign-in required|sign-in expired/i.test(error.message || '')) return 'Sign-in required. Use Sign in and connect.';
  if (/401|403|unauthoriz|authenticat/i.test(error.message || '')) return 'MCP authentication failed. Check the authorization header or server credentials.';
  if (error.code === 'ENOENT' || /ENOENT/.test(error.message || '')) return 'MCP executable not found. Check the command and installation.';
  return 'MCP request failed. Check the server configuration and reconnect.';
}

export class McpManager {
  constructor({ configStore, timeoutMs = MCP_LIMITS.timeoutMs, load = loadSdk, onChange = () => {}, executableLookup = findExecutable } = {}) {
    this.configStore = configStore; this.configs = configStore.get(); this.timeoutMs = timeoutMs;
    let migrated = false;
    const bundledFetch = MCP_PRESETS.find(preset => preset.id === 'fetch').config;
    const savedFetch = this.configs.fetch;
    // Fetch always uses this process's Node and the bundled script. A saved config
    // that still points at another machine (for example a developer's nvm path)
    // or the old uvx package is rewritten here.
    const savedFetchScript = savedFetch?.args?.length === 1 && /[/\\]mcp-fetch-server\.js$/.test(savedFetch.args[0]);
    if (savedFetch?.type === 'stdio' && (savedFetch.command === 'uvx' && JSON.stringify(savedFetch.args) === '["mcp-server-fetch"]' || savedFetchScript)) {
      const next = replaceMcpTransport(savedFetch, bundledFetch);
      if (JSON.stringify(savedFetch) !== JSON.stringify(next)) { this.configs.fetch = next; migrated = true; }
    }
    for (const id of ['brave-search', 'firecrawl']) {
      const saved = this.configs[id], preset = MCP_PRESETS.find(item => item.id === id).config;
      const legacyArgs = id === 'brave-search' ? ['-y', '@modelcontextprotocol/server-brave-search'] : ['-y', 'firecrawl-mcp'];
      if (saved?.type === 'stdio' && (saved.command === 'npx' && JSON.stringify(saved.args) === JSON.stringify(legacyArgs) || saved.args?.length === 2 && /[/\\]src[/\\]mcp-key-server\.js$/.test(saved.args[0]) && saved.args[1] === id)) {
        const next = replaceMcpTransport(saved, preset);
        if (JSON.stringify(saved) !== JSON.stringify(next)) { this.configs[id] = next; migrated = true; }
      }
    }
    this.presetErrors = {};
    let expanded = this.configs;
    let persist = null;
    try {
      const next = expandImportedServers(this.configs);
      if (next !== this.configs) persist = next;
      expanded = next;
    } catch (error) {
      Object.assign(this.presetErrors, error.serverErrors || { git: error.message });
      if (error.servers) expanded = error.servers;
      if (error.canonical && error.servers) persist = error.servers;
    }
    const runtime = { ...expanded };
    for (const [id, config] of Object.entries(runtime)) {
      if (!this.presetErrors[id]) {
        try { validatePresetConfig(id, config); }
        catch (error) { this.presetErrors[id] = error.message; }
      }
      if (this.presetErrors[id] && config?.enabled !== false) runtime[id] = { ...config, enabled: false };
    }
    this.configs = Object.keys(this.presetErrors).length ? runtime : expanded;
    // A missing directory is remembered only for this process. Canonical paths are saved.
    if (persist && typeof this.configStore.write === 'function') {
      try { this.configStore.write(persist); } catch { /* Canonical paths remain in memory. */ }
    }
    if (!persist && migrated && typeof this.configStore.write === 'function') {
      try { this.configStore.write(this.configs); } catch { /* Migration stays in memory if the store write fails. */ }
    }
    this.load = load; this.onChange = onChange; this.executableLookup = executableLookup; this.connections = new Map(); this.busy = false; this.closed = false; this.inFlight = 0;
    this.lockContext = new AsyncLocalStorage(); this.oauthBroker = null;
  }
  attachOAuth(broker) { this.oauthBroker = broker; }
  oauthStatus(id) {
    const view = this.oauthBroker?.view(id) || {};
    const signedIn = Boolean(this.configs[id]?.oauth?.tokens?.access_token);
    const phase = view.phase || (signedIn ? 'authorized' : 'idle');
    return { signedIn, oauthPhase: phase,
      ...(phase === 'authorizing' && view.authorizeUrl ? { authorizeUrl: view.authorizeUrl } : {}),
      ...(phase === 'failed' && view.error ? { oauthError: view.error } : {}) };
  }
  describe() {
    return { servers: Object.entries(this.configs).map(([id, config]) => {
      const connection = this.connections.get(id);
      return { id, type: config.type, enabled: config.enabled, endpoint: config.url ? new URL(config.url).origin : 'stdio',
        ...this.oauthStatus(id),
        status: connection?.status || 'disconnected', lastError: connection?.lastError || this.presetErrors[id] || null,
        allowDeclaredRead: config.allowDeclaredRead,
        tools: (connection?.tools || []).filter(tool => this.redact(String(tool.name)) === tool.name).map(tool => ({ name: tool.name, description: this.redact(String(tool.description || '')).slice(0, 500), inputSchema: this.redactMetadata(tool.inputSchema),
          declaredReadOnly: tool.annotations?.readOnlyHint === true, writeTool: this.isWrite(id, config, tool), allowed: this.allowed(id, config, tool),
          nonfinancial: declarationCurrent(config, tool, connection), financialKnown:Object.hasOwn(config.financialTools || {},tool.name), financial:config.financialTools?.[tool.name] ? {...Object.fromEntries(['monetaryGrantId','amountMicrosPointer','currencyPointer'].map(key=>[key,config.financialTools[tool.name][key]])),current:Boolean(financialDeclaration(config,tool,connection))}:null })),
        resources: (connection?.resources || []).map(resource => ({ id: resourceId(resource.uri), name: this.redact(String(resource.name || '').slice(0, 300)), description: this.redact(String(resource.description || '').slice(0, 500)), allowed: config.enabled && config.readResources.includes(resourceId(resource.uri)) })) };
    }), presets: MCP_PRESETS.map(preset => ({
      id: preset.id, name: preset.name, category: preset.category, auth: preset.auth || (preset.requiresAuth ? 'key' : 'none'),
      tagZh: preset.tagZh || '', tagEn: preset.tagEn || '',
      titleZh: preset.titleZh, titleEn: preset.titleEn,
      descriptionZh: preset.descriptionZh, descriptionEn: preset.descriptionEn,
      defaultEnabled: preset.defaultEnabled, requiresAuth: preset.requiresAuth,
      connection: publicPresetConnection(preset),
      ...(preset.runtime ? { runtime: { command: preset.runtime, available: this.#runtimeAvailable(preset.runtime), ...RUNTIME_HINTS[preset.runtime] } } : {}),
      fields: preset.fields, configured: Object.hasOwn(this.configs, preset.id),
      enabled: this.configs[preset.id]?.enabled ?? false, ...this.oauthStatus(preset.id)
    })), limits: MCP_LIMITS };
  }
  #runtimeAvailable(command) { try { return Boolean(this.executableLookup(command)); } catch { return false; } }
  isWrite(serverId, config, tool) {
    if (isGitPresetServer(serverId, config) && isGitReadTool(tool?.name) && tool?.annotations?.destructiveHint !== true) return false;
    return Object.hasOwn(config?.financialTools || {}, tool?.name) || tool?.annotations?.readOnlyHint !== true || tool?.annotations?.destructiveHint === true;
  }
  allowed(serverId, config, tool) {
    if (!config.enabled) return false;
    if (this.isWrite(serverId, config, tool)) return (config.writeTools || []).includes(tool.name);
    return config.readTools.includes(tool.name) || config.allowDeclaredRead === true;
  }
  async exclusive(fn) {
    if (this.closed) throw fail('MCP is shutting down.', 503);
    // Token saves happen inside auth() and during a 401 refresh. Those calls
    // are on the same async path as the connection update, so they must re-enter
    // this lock. A second HTTP request has no store and still receives 409.
    if (this.lockContext.getStore() === this) return await fn();
    if (this.busy) throw fail('An MCP connection update is already running.', 409);
    this.busy = true;
    try { return await this.lockContext.run(this, fn); } finally { this.busy = false; this.onChange(); }
  }
  async import(value, options) {
    let incoming = parseMcpImport(value, options);
    try {
      incoming = expandImportedServers(incoming);
      for (const [id, config] of Object.entries(incoming)) validatePresetConfig(id, config);
    } catch (error) { throw fail(error.message); }
    return this.exclusive(async () => {
      const merged = { ...this.configs };
      for (const [id, config] of Object.entries(incoming)) {
        const previous = this.configs[id];
        const next = mergeImportedMcpConfig(previous, config);
        // Removing/reimporting a known paid declaration cannot turn it into a read.
        if (previous?.financialTools) next.financialTools = previous.financialTools;
        const previousDeclarations = previous?.nonfinancialTools;
        if (Object.keys(previousDeclarations || {}).length && !Object.keys(next.nonfinancialTools || {}).length && previous.nonfinancialIdentity === mcpServerIdentity(next)) {
          next.nonfinancialTools = previousDeclarations; next.nonfinancialIdentity = previous.nonfinancialIdentity;
          // Keep local connection provenance only for an unchanged config; a
          // legacy entry without it stays unusable (declarationCurrent fails closed).
          if (typeof previous.nonfinancialConnection === 'string') next.nonfinancialConnection = previous.nonfinancialConnection;
        }
        merged[id] = next;
      }
      if (Object.keys(merged).length > MCP_LIMITS.servers || JSON.stringify(merged).length > MCP_LIMITS.configBytes) throw fail('Too many MCP servers or configuration too large.');
      this.configStore.write(merged); this.configs = merged;
      await Promise.all(Object.keys(incoming).map(async id => { await this.disconnect(id); if (merged[id].enabled) await this.connect(id); }));
      return this.describe();
    });
  }
  async update(id, input = {}) {
    if (!object(input) || Object.keys(input).some(key => !['enabled', 'readTools', 'writeTools', 'readResources', 'allowDeclaredRead', 'nonfinancialTools', 'financialTools', 'financialConfirmed', 'remove', 'reconnect'].includes(key))) throw fail('Invalid MCP update value.');
    const { enabled, readTools, writeTools, readResources, allowDeclaredRead, nonfinancialTools, financialTools, financialConfirmed=false, remove = false, reconnect = false } = input;
    if (typeof remove !== 'boolean' || typeof reconnect !== 'boolean') throw fail('Invalid MCP update value.');
    if (!Object.hasOwn(this.configs, id)) throw fail('Unknown MCP server.', 404);
    return this.exclusive(async () => {
      const previousTools = [...(this.configs[id]?.writeTools || [])];
      const merged = { ...this.configs };
      let declarations = null, financial = null;
      const entry = this.connections.get(id);
      if (!remove && nonfinancialTools != null) {
        if (!Array.isArray(nonfinancialTools) || nonfinancialTools.length > MCP_LIMITS.tools || nonfinancialTools.some(name => typeof name !== 'string' || name.length > 4096 || name.includes('\0'))) throw fail('Invalid MCP nonfinancial tool declarations.');
        const connectedTools = entry?.status === 'connected' ? entry.tools : [];
        declarations = {};
        for (const name of new Set(nonfinancialTools)) {
          const tool = connectedTools.find(item => item.name === name);
          if (!tool || !this.isWrite(id, this.configs[id], tool)) throw fail('MCP nonfinancial declarations must name a connected write tool.');
          declarations[name] = toolDigest(tool);
        }
      }
      if (!remove && financialTools != null) {
        if(object(financialTools) && Object.values(financialTools).some(Boolean) && financialConfirmed!==true)throw fail('Confirm the financial tool, amount units, currency and funds allowance.',403);
        if (!object(financialTools) || Array.isArray(financialTools) || Object.keys(financialTools).length>MCP_LIMITS.tools) throw fail('Invalid MCP financial declarations.');
        financial=Object.fromEntries(Object.entries(financialTools).map(([name,value])=>{
          const tool=entry?.status==='connected' && entry.tools.find(item=>item.name===name);
          if(!tool || typeof entry.connectionIdentity!=='string')throw fail('Financial declarations require an identified connected tool.');
          if(value===null)return [name,null];
          const spec=financialInput(value);
          return [name,{...spec,schemaDigest:toolDigest(tool),configIdentity:mcpServerIdentity(this.configs[id]),connectionIdentity:entry.connectionIdentity}];
        }));
        financial={...(this.configs[id].financialTools || {}),...financial};
      }
      if (remove) delete merged[id];
      else {
        merged[id] = normalizeMcpConfig(id, { ...merged[id], ...(enabled != null ? { enabled } : {}), ...(readTools != null ? { readTools } : {}), ...(writeTools != null ? { writeTools } : {}), ...(readResources != null ? { readResources } : {}), ...(allowDeclaredRead != null ? { allowDeclaredRead } : {}), ...(declarations ? { nonfinancialTools: declarations } : {}), ...(financial ? {financialTools:financial}: {}) });
        if (declarations) {
          merged[id].nonfinancialTools = declarations;
          if (Object.keys(declarations).length) {
            merged[id].nonfinancialIdentity = mcpServerIdentity(merged[id]);
            // Bind the declaration to the connection that was actually
            // inspected, not merely to the config being written.
            if (entry?.status === 'connected' && typeof entry.connectionIdentity === 'string') merged[id].nonfinancialConnection = entry.connectionIdentity;
            else delete merged[id].nonfinancialConnection;
          } else { delete merged[id].nonfinancialIdentity; delete merged[id].nonfinancialConnection; }
        }
      }
      if (!remove && Object.keys(merged[id].financialTools || {}).some(name=>merged[id].financialTools[name] && Object.hasOwn(merged[id].nonfinancialTools || {},name))) throw fail('A tool cannot be declared both financial and nonfinancial.');
      this.configStore.write(merged); this.configs = merged;
      const nextTools = new Set(merged[id]?.writeTools || []);
      const removedTools = previousTools.filter(tool => !nextTools.has(tool));
      if (removedTools.length) this.onWriteToolsChanged?.({ id, removed: removedTools });
      const permissionsChanged = readTools != null || writeTools != null || readResources != null || allowDeclaredRead != null || nonfinancialTools != null || financialTools != null;
      if (remove || !merged[id].enabled || reconnect || permissionsChanged) await this.disconnect(id);
      if (merged[id]?.enabled && (reconnect || enabled === true || permissionsChanged)) await this.connect(id);
      return this.describe();
    });
  }
  async prepareOAuthServer(id, url) {
    const base = normalizeMcpConfig(id, { type: 'http', url, enabled: false, allowDeclaredRead: true });
    return this.exclusive(async () => {
      const previous = this.configs[id];
      const candidate = previous && sameMcpTransportIdentity(previous, base, { includeOAuth: false })
        ? { ...base, readTools: previous.readTools, writeTools: previous.writeTools, readResources: previous.readResources, ...(previous.oauth ? { oauth: previous.oauth } : {}), ...(previous.financialTools ? { financialTools: previous.financialTools } : {}) } : null;
      const next = candidate && sameMcpTransportIdentity(previous, candidate) ? candidate : { ...clearMcpAccess(base), ...(previous?.financialTools ? { financialTools: previous.financialTools } : {}) };
      const merged = { ...this.configs, [id]: next };
      if (Object.keys(merged).length > MCP_LIMITS.servers || JSON.stringify(merged).length > MCP_LIMITS.configBytes) throw fail('Too many MCP servers or configuration too large.');
      this.configStore.write(merged); this.configs = merged;
      await this.disconnect(id);
      return next;
    });
  }
  async writeOAuth(id, patch) {
    return this.exclusive(async () => {
      const current = this.configs[id];
      if (!current) throw fail('Unknown MCP server.', 404);
      if (!object(patch)) throw fail('Invalid MCP OAuth state.');
      const issuerChanged = oauthIssuerChanged(current, patch);
      const baseOAuth = issuerChanged ? {} : current.oauth;
      const oauth = mergeOAuth(baseOAuth, patch);
      const next = issuerChanged ? clearMcpAccess(current) : { ...current };
      if (oauth) next.oauth = oauth; else delete next.oauth;
      const merged = { ...this.configs, [id]: next };
      this.configStore.write(merged); this.configs = merged;
      if (issuerChanged) await this.disconnect(id);
      return oauth;
    });
  }
  async finishOAuth(id) {
    await this.exclusive(async () => {
      const current = this.configs[id];
      if (!current) throw fail('Unknown MCP server.', 404);
      const oauth = current.oauth ? { ...current.oauth } : undefined;
      if (oauth) delete oauth.codeVerifier;
      const next = normalizeMcpConfig(id, { ...current, enabled: true, allowDeclaredRead: true, ...(oauth ? { oauth } : {}) });
      const merged = { ...this.configs, [id]: next };
      this.configStore.write(merged); this.configs = merged;
    });
    await this.connect(id);
  }
  bearerAuth(id) {
    if (!this.configs[id]?.oauth?.tokens?.access_token || !this.oauthBroker) return null;
    const manager = this;
    return {
      async token() {
        const token = manager.configs[id]?.oauth?.tokens?.access_token;
        if (!token) throw new Error('Sign-in required');
        return token;
      },
      async onUnauthorized() {
        const refreshed = await manager.oauthBroker.refresh(id);
        if (!refreshed) throw new Error('Sign-in required');
      }
    };
  }
  async start() {
    await Promise.allSettled(Object.entries(this.configs).filter(([, config]) => config.enabled).map(([id]) => this.connect(id)));
  }
  async connect(id) {
    if (this.closed || !this.configs[id]?.enabled) return;
    const existing = this.connections.get(id);
    if (existing?.status === 'connected' || existing?.status === 'connecting') return;
    const config = this.configs[id], entry = { status: 'connecting', configIdentity: mcpServerIdentity(config), tools: [], resources: [], client: null, transport: null, controller: new AbortController() };
    this.connections.set(id, entry); this.onChange();
    try { validatePresetConfig(id, config); }
    catch (error) {
      entry.status = 'failed'; entry.tools = []; entry.resources = []; entry.lastError = error.message; this.onChange(); return;
    }
    if (config.type === 'stdio') {
      const base = path.basename(config.command);
      const hint = RUNTIME_HINTS[base];
      if (hint && !this.#runtimeAvailable(base)) {
        entry.status = 'failed'; entry.tools = []; entry.resources = []; entry.lastError = hint.hintEn; this.onChange(); return;
      }
    }
    let timer;
    try {
      const sdk = await this.load();
      entry.schemaValidator = sdk.fromJsonSchema;
      if (this.closed || this.connections.get(id) !== entry) throw fail('MCP connection cancelled.');
      const client = new sdk.Client({ name: 'unprompted', version: MCP_CLIENT_VERSION }, { capabilities: {}, listMaxPages: MCP_LIMITS.tools,
        listChanged: { tools: { onChanged: (error, tools) => {
          if (this.connections.get(id) !== entry) return;
          if (error || !Array.isArray(tools) || tools.length > MCP_LIMITS.tools || JSON.stringify(tools).length > 1000000) {
            entry.tools = []; entry.lastError = 'MCP tool catalog changed. Reconnect to refresh tools.';
          } else { entry.tools = tools; entry.lastError = null; }
          this.onChange();
        } }, resources: { onChanged: (error, resources) => {
          if (this.connections.get(id) !== entry) return;
          if (error || !Array.isArray(resources) || resources.length > MCP_LIMITS.tools || JSON.stringify(resources).length > 1000000) {
            entry.resources = []; entry.lastError = 'MCP resource catalog changed. Reconnect to refresh resources.';
          } else { entry.resources = resources; entry.lastError = null; }
          this.onChange();
        } } }
      });
      const authProvider = config.type === 'stdio' ? null : this.bearerAuth(id);
      const defaultEnv = config.type === 'stdio' ? sdk.getDefaultEnvironment() : null;
      // Freeze the inherited launch identity before the transport is constructed
      // or any await can yield. The child receives exactly this snapshot, and
      // the post-initialize digest uses the same object instead of rereading
      // process.cwd()/process.env after connect has run.
      const launch = config.type === 'stdio'
        ? Object.freeze({ cwd: config.cwd || process.cwd(), env: Object.freeze(stdioEnvironment(defaultEnv, config.env || {})) })
        : null;
      const transport = config.type === 'stdio'
        ? new sdk.StdioClientTransport({ command: config.command, args: config.args, env: launch.env, cwd: launch.cwd, stderr: 'ignore', maxBufferSize: 1024 * 1024 })
        : new (config.type === 'sse' ? sdk.SSEClientTransport : sdk.StreamableHTTPClientTransport)(new URL(config.url), { requestInit: { headers: config.headers }, ...(authProvider ? { authProvider } : {}), fetch: (url, init) => guardedMcpFetch(entry,url,{ ...init, redirect:'error', signal:AbortSignal.any([entry.controller.signal,...(init?.signal?[init.signal]:[])]) },fetch) });
      const send = transport.send?.bind(transport);
      if(send)transport.send=message=>guardedMcpSend(entry,message,send,{stdio:config.type==='stdio'});
      entry.client = client; entry.transport = transport;
      // Fingerprint what actually launches or answers, not just the requested
      // config. Redirects are rejected by the fetch wrapper above so the
      // effective endpoint cannot move away from the attested configured URL.
      // The initialize identity is only known after connect(), so no connection
      // identity (and therefore no transfer attestation) exists before then.
      client.onclose = () => { if (this.connections.get(id) === entry && entry.status !== 'failed') { entry.status = 'disconnected'; entry.tools = []; entry.resources = []; this.onChange(); } };
      // Remote exceptions and logs are intentionally never printed.
      client.onerror = () => {};
      const timeout = new Promise((_, reject) => { timer = setTimeout(() => { entry.controller.abort(); reject(fail('MCP connection timed out. Check the server and reconnect.', 504)); }, this.timeoutMs); });
      await Promise.race([(async () => {
        await client.connect(transport, { timeout: this.timeoutMs });
        entry.connectionIdentity = mcpConnectionIdentity(config, { serverInfo: client.getServerInfo?.() ?? client.getServerVersion?.() ?? null, ...(launch ? { launch } : {}) });
        const list = async (method, key) => {
          const items = [], seen = new Set(); let cursor;
          do {
            const page = await client[method](cursor ? { cursor } : {}, { timeout: this.timeoutMs });
            if (!Array.isArray(page[key])) throw fail('Invalid MCP catalog.');
            items.push(...page[key]); cursor = page.nextCursor;
            if (items.length > MCP_LIMITS.tools || JSON.stringify(items).length > 1000000) {
              while (items.length && (items.length > MCP_LIMITS.tools || JSON.stringify(items).length > 1000000)) items.pop();
              return items;
            }
            if (cursor && (!page[key].length || seen.has(cursor))) throw fail('Invalid MCP catalog pagination.');
            if (cursor) seen.add(cursor);
          } while (cursor);
          return items;
        };
        const capabilities = client.getServerCapabilities() || {};
        const tools = capabilities.tools ? await list('listTools', 'tools') : [];
        const resources = capabilities.resources ? await list('listResources', 'resources') : [];
        if (this.closed || this.connections.get(id) !== entry || entry.controller.signal.aborted) throw fail('MCP connection cancelled.');
        entry.tools = tools; entry.resources = resources; entry.status = 'connected'; entry.lastError = null;
      })(), timeout]);
    } catch (error) {
      entry.status = 'failed'; entry.tools = []; entry.resources = []; entry.lastError = errorMessage(error); entry.controller.abort();
      await entry.client?.close().catch(() => {});
    } finally { clearTimeout(timer); this.onChange(); }
  }
  async disconnect(id) {
    const entry = this.connections.get(id);
    this.connections.delete(id);
    if (entry) { entry.controller.abort(); await entry.client?.close().catch(() => {}); }
  }
  tools({ taskId = null, isCurrent = () => false, onCall = () => {}, executeWrite = null, exposedLimit = MCP_LIMITS.exposedTools, includeDispatcher = true } = {}) {
    const tools = [];
    for (const [serverId, entry] of this.connections) {
      const config = this.configs[serverId];
      if (!config || entry.status !== 'connected') continue;
      for (const tool of entry.tools) {
        if (this.redact(String(tool.name)) !== tool.name || !this.allowed(serverId, config, tool) || tools.length >= (includeDispatcher ? MCP_LIMITS.tools : exposedLimit)) continue;
        const name = `mcp_${createHash('sha256').update(`${serverId}\0${tool.name}`).digest('hex').slice(0, 16)}`;
        tools.push({ name, effect: this.isWrite(serverId, config, tool) ? 'write' : 'read', managedOperation: this.isWrite(serverId, config, tool), source: { kind: 'mcp', id: serverId }, label: `${serverId} · ${tool.name}`, description: this.redact(`${serverId} / ${tool.name}: ${tool.description || ''}`).slice(0, 1000), parameters: this.redactMetadata(tool.inputSchema),
          execute: async (_id, args, signal) => {
            if (this.closed || !isCurrent() || this.connections.get(serverId) !== entry || !entry.tools.includes(tool) || entry.status !== 'connected' || !this.allowed(serverId, this.configs[serverId] || { enabled: false }, tool)) throw fail('MCP tool access is no longer current.', 409);
            if (!object(args) || JSON.stringify(args).length > 8000) throw fail('Invalid MCP tool arguments.');
            args=structuredClone(args);
            try {
              if (typeof entry.schemaValidator !== 'function') throw new Error('Validator unavailable');
              const validation = await entry.schemaValidator(tool.inputSchema)['~standard'].validate(args);
              if (validation.issues) throw new Error('Invalid arguments');
            } catch { throw fail('MCP tool arguments do not match the advertised schema.'); }
            if (this.closed || !isCurrent() || this.connections.get(serverId) !== entry || !entry.tools.includes(tool) || entry.status !== 'connected' || !this.allowed(serverId, this.configs[serverId] || { enabled: false }, tool)) throw fail('MCP tool access is no longer current.', 409);
            freezeArguments(args);
            const schemaDigest = toolDigest(tool), write=this.isWrite(serverId, this.configs[serverId], tool);
            const paid=()=>financialDeclaration(this.configs[serverId],tool,entry);
            const approvedFinancial=paid(), approvedFinancialDigest=approvedFinancial ? financialContractDigest(approvedFinancial) : null;
            const declared = () => declarationCurrent(this.configs[serverId], tool, entry);
            const check = () => !signal?.aborted && !this.closed && isCurrent() && this.connections.get(serverId) === entry && entry.tools.includes(tool) && toolDigest(tool)===schemaDigest && entry.status === 'connected' && this.isWrite(serverId, this.configs[serverId], tool)===write && this.allowed(serverId, this.configs[serverId] || { enabled:false },tool) && (!write || (approvedFinancialDigest ? paid() && financialContractDigest(paid())===approvedFinancialDigest : declared()));
            const invoke = async (dispatchSignal,beforeDispatch=null) => {
              if (!check()) throw fail('MCP action permission changed before dispatch.', 409);
            if (this.inFlight >= MCP_LIMITS.maxConcurrent) throw fail('MCP read concurrency limit reached. Retry later.', 429);
            this.inFlight++;
            const startedAt = new Date().toISOString();
            let status = 'failed', text = '', error = null, attachments = [];
            try {
              const result = await runMcpToolDispatch(entry,{name:tool.name,args,isCurrent:check,beforeDispatch,write},()=>entry.client.callTool({ name: tool.name, arguments: args }, {
                timeout: this.timeoutMs, maxTotalTimeout: this.timeoutMs, signal: AbortSignal.any([entry.controller.signal, ...(dispatchSignal instanceof AbortSignal ? [dispatchSignal] : [])])
              }));
              if (!isCurrent() || this.connections.get(serverId) !== entry || !entry.tools.includes(tool) || !this.allowed(serverId, this.configs[serverId] || { enabled: false }, tool)) throw fail('MCP task or connection changed during the call.', 409);
              if (result.isError) throw fail('MCP tool reported an error.');
              // Text and structured data only; attachment bytes and provider URLs are never retained or fetched.
              const textItems = [];
              for (const item of Array.isArray(result.content) ? result.content : []) {
                if (item?.type === 'text' && typeof item.text === 'string') textItems.push(item.text);
                else if (item?.type === 'resource' && typeof item.resource?.text === 'string') textItems.push(item.resource.text);
                else { const descriptor = attachmentDescriptor(item); if (descriptor && attachments.length < 8) attachments.push(descriptor); }
              }
              const contents = textItems.join('\n');
              const notice = attachments.length ? `Attachments returned: ${attachmentNotice(attachments)}.` : '';
              const budget = Math.max(0, MCP_LIMITS.resultChars - (notice ? notice.length + 1 : 0));
              text = this.redact(result.structuredContent ? JSON.stringify({ content: contents, structuredContent: result.structuredContent }) : contents).slice(0, budget);
              status = 'completed';
              return { content: [{ type: 'text', text: [text || '(No text content returned)', notice].filter(Boolean).join('\n') }], details: {} };
            } catch (cause) { error = errorMessage(cause); throw fail(error, 502); }
            finally { this.inFlight--; onCall({ id: randomUUID(), serverId, tool: tool.name, status, startedAt, finishedAt: new Date().toISOString(), ...(error ? { error } : { text, ...(attachments.length ? { attachments } : {}) }) }); }
            };
            if (write) {
              if (!taskId || typeof executeWrite !== 'function') throw fail('MCP actions require an authorized durable task.', 403);
              const result = await executeWrite({ taskId, serverId, tool: tool.name, args, isCurrent, check, invoke, transfer: approvedFinancial ? 'paid' : declared() ? 'nonfinancial' : 'unknown', financialContract:approvedFinancial ? mintMcpFinancialContract({...approvedFinancial,serverId,tool:tool.name},check):null, schemaDigest });
              return { content: [{ type: 'text', text: JSON.stringify(result).slice(0, MCP_LIMITS.resultChars) }], details: {} };
            }
            return invoke(signal);
          }
        });
      }
      for (const resource of entry.resources) {
        const id = resourceId(resource.uri);
        if (!config.readResources.includes(id) || tools.length >= (includeDispatcher ? MCP_LIMITS.tools : exposedLimit)) continue;
        const current = () => !this.closed && isCurrent() && this.connections.get(serverId) === entry && entry.status === 'connected'
          && entry.resources.includes(resource) && this.configs[serverId]?.enabled && this.configs[serverId].readResources.includes(id);
        tools.push({ name: `mcp_${createHash('sha256').update(`${serverId}\0resource\0${id}`).digest('hex').slice(0, 16)}`,
          effect: 'read', source: { kind: 'mcp', id: serverId }, label: `${serverId} · ${this.redact(resource.name).slice(0, 200)}`,
          description: `Read authorized MCP resource ${this.redact(resource.name).slice(0, 200)}: ${this.redact(resource.description || '').slice(0, 500)}`,
          parameters: { type: 'object', properties: {}, additionalProperties: false },
          execute: async (_callId, args, signal) => {
            if (!current()) throw fail('MCP resource access is no longer current.', 409);
            if (!object(args) || Object.keys(args).length) throw fail('Invalid MCP resource arguments.');
            if (this.inFlight >= MCP_LIMITS.maxConcurrent) throw fail('MCP read concurrency limit reached. Retry later.', 429);
            this.inFlight++;
            const startedAt = new Date().toISOString(); let status = 'failed', text = '', error = null, attachments = [];
            try {
              const result = await entry.client.readResource({ uri: resource.uri }, { timeout: this.timeoutMs, maxTotalTimeout: this.timeoutMs,
                signal: AbortSignal.any([entry.controller.signal, ...(signal instanceof AbortSignal ? [signal] : [])]) });
              if (!current()) throw fail('MCP task or connection changed during the call.', 409);
              if (!Array.isArray(result.contents)) throw fail('MCP resource returned an invalid result.');
              attachments = result.contents.map(resourceAttachment).filter(Boolean).slice(0, 8);
              const notice = attachments.length ? `Attachments returned: ${attachmentNotice(attachments)}.` : '';
              const budget = Math.max(0, MCP_LIMITS.resultChars - (notice ? notice.length + 1 : 0));
              text = this.redact(result.contents.filter(item => typeof item.text === 'string').map(item => item.text).join('\n')).slice(0, budget);
              status = 'completed';
              return { content: [{ type: 'text', text: [text || '(No text content returned)', notice].filter(Boolean).join('\n') }], details: {} };
            } catch (cause) { error = errorMessage(cause); throw fail(error, 502); }
            finally { this.inFlight--; onCall({ id: randomUUID(), serverId, tool: `resource:${id}`, status, startedAt, finishedAt: new Date().toISOString(), ...(error ? { error } : { text, ...(attachments.length ? { attachments } : {}) }) }); }
          } });
      }
    }
    if (!includeDispatcher) return tools.slice(0, exposedLimit);
    const group = { owner: this, build: () => this.dispatcher({ taskId, isCurrent, onCall, executeWrite }) };
    const exposed = tools.length <= exposedLimit ? tools.slice(0, exposedLimit)
      : [...tools.slice(0, Math.max(0, exposedLimit - 2)), ...group.build()];
    registerToolFallback(exposed, group);
    return exposed;
  }
  /** One bounded find/call pair per manager. The finder re-reads the current
   * authorized catalog; the caller resolves the exact returned name there and
   * executes the original tool chain (including its write ledger and schema). */
  dispatcher({ taskId = null, isCurrent = () => false, onCall = () => {}, executeWrite = null } = {}) {
    const all = () => this.tools({ taskId, isCurrent, onCall, executeWrite, exposedLimit: MCP_LIMITS.servers * MCP_LIMITS.tools, includeDispatcher: false });
    const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
    const find = { name: 'find_connected_tools', contextProvider: 'workspace', effect: 'read', label: 'Find connected service capabilities',
      description: 'Find currently authorized tools. Follow catalogOffset with catalogDigest for more matches. For an oversized tool use name with schemaOffset and schemaDigest to read its exact JSON schema in bounded fragments. Reassemble schemaJsonPart before calling call_connected_tool; discovery never grants write permission.',
      parameters: { type: 'object', properties: {
        query: { type: 'string', maxLength: 200 }, catalogOffset: { type: 'integer', minimum: 0 }, catalogDigest: { type: 'string', maxLength: 64 },
        name: { type: 'string', maxLength: 500 }, schemaOffset: { type: 'integer', minimum: 0 }, schemaDigest: { type: 'string', maxLength: 64 }
      }, additionalProperties: false },
      execute: async (_id, args, signal) => {
        signal?.throwIfAborted();
        const allowed = ['query','catalogOffset','catalogDigest','name','schemaOffset','schemaDigest'];
        if (!isCurrent() || !object(args) || Object.keys(args).some(key => !allowed.includes(key))
          || args.query != null && (typeof args.query !== 'string' || args.query.length > 200)) throw fail('Invalid tool search.');
        const offsetFor = key => { const offset = args[key] ?? 0; if (!Number.isSafeInteger(offset) || offset < 0) throw fail('Invalid discovery offset.'); return offset; };
        if (args.name != null) {
          if (typeof args.name !== 'string' || args.name.length > 500 || ['query','catalogOffset','catalogDigest'].some(key => Object.hasOwn(args,key))) throw fail('Use either tool search or named schema fragments.');
          const tool = all().find(item => item.name === args.name);
          if (!tool) throw fail('This tool is not currently authorized.', 403);
          const schema = JSON.stringify(tool.parameters), schemaDigest = digest(tool.parameters), offset = offsetFor('schemaOffset');
          if (offset > schema.length || offset > 0 && args.schemaDigest !== schemaDigest || args.schemaDigest != null && args.schemaDigest !== schemaDigest) throw fail('The tool schema changed; restart discovery at offset zero.', 409);
          let length = Math.min(2000, schema.length - offset);
          const fragment = () => ({ name:tool.name, schemaDigest, offset, totalChars:schema.length, schemaJsonPart:schema.slice(offset,offset+length), nextOffset:offset+length < schema.length ? offset+length : null });
          while (JSON.stringify(fragment()).length > MCP_LIMITS.resultChars && length > 0) length = Math.floor(length / 2);
          if (offset < schema.length && length === 0) throw fail('The schema fragment cannot fit the discovery budget.', 413);
          return { content:[{type:'text',text:JSON.stringify(fragment())}],details:{} };
        }
        if (Object.hasOwn(args,'schemaOffset') || Object.hasOwn(args,'schemaDigest')) throw fail('A schema fragment requires an exact tool name.');
        const query = (args.query || '').toLowerCase().split(/\s+/).filter(Boolean);
        const matches = all().filter(tool => query.every(word => `${tool.name} ${tool.label} ${tool.description}`.toLowerCase().includes(word)));
        const total = matches.length, selected = [], offset = offsetFor('catalogOffset');
        const catalogDigest = digest(matches.map(tool => [tool.name,tool.label,tool.description,tool.effect,digest(tool.parameters)]));
        if (offset > total || offset > 0 && args.catalogDigest !== catalogDigest || args.catalogDigest != null && args.catalogDigest !== catalogDigest) throw fail('The authorized catalog changed; restart discovery at offset zero.', 409);
        const envelope = candidate => {
          const next = offset + candidate.length;
          return {tools:candidate,total,...(next < total || offset > 0 ? {catalogDigest}: {}),...(next < total ? {omitted:total-next,nextOffset:next}: {nextOffset:null}),
            ...(candidate.some(item=>item.oversized) ? {oversized:candidate.filter(item=>item.oversized).length}: {})};
        };
        const size = candidate => JSON.stringify(envelope(candidate)).length;
        for (const tool of matches.slice(offset,offset+10)) {
          const item = { name: tool.name, label: tool.label, description: tool.description, parameters: tool.parameters, effect: tool.effect || 'read' };
          if (size([...selected, item]) <= MCP_LIMITS.resultChars) { selected.push(item); continue; }
          const compact = { name:tool.name, label:String(tool.label).slice(0,160), parameters:tool.parameters, effect:tool.effect || 'read' };
          if (size([...selected,compact]) <= MCP_LIMITS.resultChars) { selected.push(compact); continue; }
          const reduced = { name: tool.name, label: String(tool.label).slice(0, 160), effect: tool.effect || 'read', oversized: true,
            note: 'Read the complete schema with name and schemaOffset. Later fragments require the returned schemaDigest.' };
          if (size([...selected, reduced]) > MCP_LIMITS.resultChars) break;
          selected.push(reduced);
        }
        if (offset < total && !selected.length) throw fail('A tool identifier cannot fit the discovery budget.', 413);
        return { content: [{ type: 'text', text: JSON.stringify(envelope(selected)) }], details: {} };
      } };
    const call = { name: 'call_connected_tool', contextProvider: 'workspace', effect: 'write', managedOperation: true, label: 'Use an authorized connected service tool',
      description: 'Execute a tool returned by find_connected_tools using its exact schema. Read tools retain their grants; action tools use the durable write ledger. Acceptance alone is not verified completion.',
      parameters: { type: 'object', properties: { name: { type: 'string' }, arguments: { type: 'object', additionalProperties: true } }, required: ['name','arguments'], additionalProperties: false },
      execute: async (id, args, signal) => { signal?.throwIfAborted(); if (!isCurrent() || !object(args) || Object.keys(args).some(key => !['name','arguments'].includes(key)) || typeof args.name !== 'string') throw fail('Invalid connected tool call.'); const tool = all().find(item => item.name === args.name); if (!tool) throw fail('This tool is not currently authorized.', 403); return tool.execute(id, args.arguments, signal); } };
    return [find, call];
  }
  redactMetadata(value, depth = 0) {
    if (depth > 16) return '[truncated]';
    if (typeof value === 'string') return this.redact(value);
    if (Array.isArray(value)) return value.map(item => this.redactMetadata(item, depth + 1));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [this.redact(key), this.redactMetadata(item, depth + 1)]));
    return value;
  }
  redact(text) {
    let safe = String(text);
    for (const config of Object.values(this.configs)) {
      const oauth = config.oauth || {};
      const secrets = [...Object.values(config.headers || {}), ...Object.values(config.env || {}), ...(config.url ? [...new URL(config.url).searchParams.values()] : []),
        oauth.tokens?.access_token, oauth.tokens?.refresh_token, oauth.tokens?.id_token, oauth.clientInformation?.client_secret, oauth.codeVerifier];
      for (const value of secrets) { if (typeof value !== 'string' || value.length < 4) continue; safe = safe.replaceAll(value, '[redacted]'); const token = value.replace(/^Bearer\s+/i, ''); if (token.length >= 4 && token !== value) safe = safe.replaceAll(token, '[redacted]'); }
    }
    return safe;
  }
  async close() { this.closed = true; await Promise.allSettled([...this.connections.keys()].map(id => this.disconnect(id))); }
}
