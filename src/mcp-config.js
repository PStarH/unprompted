import path from 'node:path';
import { createKeyStore, openMcpDocument, sealMcpDocument, SecretBoxError, visitMcpSecrets, writeSealedJson } from './at-rest.js';
import { readRegularFile } from './local-files.js';
import { normalizeFinancialTools } from './mcp-financial.js';

export const MCP_LIMITS = Object.freeze({ servers: 12, tools: 1024, exposedTools: 24, maxConcurrent: 4, timeoutMs: 15000, resultChars: 6000, configBytes: 128 * 1024, oauthBytes: 32 * 1024 });
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const fail = (message, status = 400) => Object.assign(new Error(message), { status, code: 'MCP_ERROR' });
const validId = id => typeof id === 'string' && id === id.trim() && /^[\p{L}\p{N}_][\p{L}\p{N}_. -]{0,63}$/u.test(id) && !['constructor', 'prototype', '__proto__'].includes(id);
const strings = (value, max = 64) => Array.isArray(value) && value.length <= max && value.every(item => typeof item === 'string' && item.length <= 4096 && !item.includes('\0'));

/** A write-tool update widens access only when it adds a tool or turns a disabled server on. */
export function mcpWritesWidened(previous, { writeTools, enabled, financialTools } = {}) {
  const oldTools = new Set(previous?.writeTools || []);
  const nextTools = Array.isArray(writeTools) ? writeTools : [...oldTools];
  const addsTool = nextTools.some(tool => !oldTools.has(tool));
  const enables = enabled === true && previous?.enabled !== true;
  const addsFinancial=financialTools && Object.entries(financialTools).some(([name,value])=>value && ['monetaryGrantId','amountMicrosPointer','currencyPointer'].some(key=>previous?.financialTools?.[name]?.[key]!==value[key]));
  return Boolean(addsTool || enables || addsFinancial);
}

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

export function sameMcpTransportIdentity(previous, next, options) {
  const left = mcpTransportIdentity(previous, options), right = mcpTransportIdentity(next, options);
  const compareOAuth = options?.includeOAuth !== false;
  return left !== null && right !== null && (!compareOAuth || left.oauth?.state !== 'unknown' && right.oauth?.state !== 'unknown') && JSON.stringify(left) === JSON.stringify(right);
}

export function oauthIssuerChanged(current, patch) {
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

export function clearMcpAccess(config) {
  const next = { ...config, enabled: false, allowDeclaredRead: false, readTools: [], writeTools: [], readResources: [] };
  if (next.type === 'stdio' && !Object.hasOwn(next, 'env')) next.env = {};
  if (['http', 'sse'].includes(next.type) && !Object.hasOwn(next, 'headers')) next.headers = {};
  delete next.oauth;
  return next;
}

export function replaceMcpTransport(previous, replacement) {
  const candidate = { ...previous, ...replacement };
  return sameMcpTransportIdentity(previous, candidate) ? candidate : clearMcpAccess(replacement);
}

export function mergeImportedMcpConfig(previous, incoming) {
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

export function mergeOAuth(current, patch) {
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

export { object as isMcpRecord, fail as mcpError };
