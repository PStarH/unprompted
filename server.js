import { shutdownWorkspace, installShutdownSignals } from './src/server-shutdown.js';
import { relayFetch } from './src/realtime/relay-fetch.js';
import { RealtimeSettings, readRealtimeOptions } from './src/realtime/settings.js';
import { publicSourceHealth } from './src/connectors/source-health.js';
import { ModelRoutingMetrics } from './src/durable/model-routing-metrics.js';
import { ModelRoutingService, applyModelRequestLimit } from './src/durable/model-routing.js';
import { ModelControlsService } from './src/model-controls.js';
import { todoistIdentity } from './src/connectors/todoist.js';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { JsonStore, hasRealEvents } from './src/store.js';
import { WorkEngine } from './src/engine.js';
import { SimulationController } from './src/simulation.js';
import { seedDemoMemories } from './src/demo-memories.js';
import { demoMemorySpace, demoMemoryDetail } from './src/demo-memory-space.js';
import { buildRuntime } from './src/connectors/index.js';
import { ConnectorSync } from './src/connectors/sync.js';
import { createReasoner } from './src/reasoning.js';
import { forkReasonerConfiguration } from './src/reasoner-scope.js';
import { PermissionDeniedError, grantInvestigationDecision, shadowAfterFailedSourceRefresh } from './src/permissions.js';
import { normaliseDateLocale } from './src/requests.js';
import { GoogleAuth } from './src/connectors/google.js';
import { GoogleDocsWriteProvider } from './src/document-delivery.js';
import { LocalSetupStore, GoogleOAuthSetup, googleWorkspacePath, NATIVE_SOURCE_IDS } from './src/setup.js';
import { MonitoringService } from './src/monitoring.js';
import { HttpRequestError, readJsonBody, SseHub } from './src/http-transport.js';
import { GitHubWebhookService, GITHUB_WEBHOOK_PATH } from './src/github-webhooks.js';
import { ModelSetupError, normalizeModelSettings, validateModelSettings } from './src/model-setup.js';
import { googleConnectionIssue } from './src/google-connection.js';
import { CONNECTION_PROVIDERS, connectionProvider, publicClientConfiguration, validBrokerOrigin } from './src/connection-catalog.js';
import { NotionBrokerClient } from './src/notion-broker-client.js';
import { DeviceOAuth } from './src/device-oauth.js';
import { CodeOAuth } from './src/code-oauth.js';
import { connectedSources, sourceCounts, sourceAccountBindings } from './src/connected-sources.js';
import { NativeSourceBridge, NativeAccessError } from './src/native-sources.js';
import { canonicalLocalRoot, mergeLocalRoots, readScopedText } from './src/connectors/local-files.js';
import { nativeSnapshot } from './src/connectors/local-snapshot.js';
import { mailScopeRemoval } from './src/connectors/apple-mail.js';
import { bindConnectionAccount } from './src/external-work.js';
import { readRegularFile } from './src/local-files.js';
import { McpManager, McpConfigStore, mcpWritesWidened } from './src/mcp.js';
import { McpOAuthBroker } from './src/mcp-oauth.js';
import { SqliteStore } from './src/durable/store.js';
import { DurableRuntime } from './src/durable/runtime.js';
import { LocalWorkspaceSessions, createBootstrapToken } from './src/local-session.js';

const root = path.dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.PORT || 4173);
const host = '127.0.0.1';
const configuredBootstrapToken = process.env.UNPROMPTED_BOOTSTRAP_TOKEN;
const configuredUiBootstrapToken = process.env.UNPROMPTED_UI_BOOTSTRAP_TOKEN;
const bootstrapToken = configuredBootstrapToken || createBootstrapToken();
const bootstrapUrl = `http://${host}:${port}/?bootstrap=${encodeURIComponent(bootstrapToken)}`;
const canonicalHostnames = new Set([host, 'localhost']);
const canonicalAuthorities = new Set([...canonicalHostnames].map(hostname => `${hostname}:${port}`));
const canonicalOrigins = new Set([...canonicalHostnames].flatMap(hostname => [`http://${hostname}:${port}`, new URL(`http://${hostname}:${port}`).origin]));
const normaliseAuthority = value => {
  if (typeof value !== 'string' || value !== value.trim()) return null;
  const match = value.toLowerCase().match(/^(127\.0\.0\.1|localhost)(?::([0-9]{1,5}))?$/);
  if (!match || (match[2] && String(Number(match[2])) !== match[2])) return null;
  const authorityPort = Number(match[2] || 80);
  return `${match[1]}:${authorityPort}`;
};
const rawHeaderValues = (req, name) => {
  const values = [];
  for (let index = 0; index < (req.rawHeaders?.length || 0); index += 2) {
    if (req.rawHeaders[index].toLowerCase() === name) values.push(req.rawHeaders[index + 1]);
  }
  return values;
};
const requestAuthorityFailure = (req, url) => {
  if (Object.hasOwn(req.headers, 'x-forwarded-host')) return { status: 400, error: 'Forwarded host is not accepted.' };
  const hostHeaders = rawHeaderValues(req, 'host');
  if (hostHeaders.length !== 1) return { status: 400, error: 'Invalid request authority.' };
  const requestHost = normaliseAuthority(hostHeaders[0]);
  if (!canonicalAuthorities.has(requestHost)) return { status: 400, error: 'Invalid request authority.' };
  const absoluteForm = /^[a-z][a-z0-9+.-]*:\/\//i.test(req.url);
  if (absoluteForm) {
    const targetAuthority = req.url.match(/^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i)?.[1];
    const targetHost = normaliseAuthority(targetAuthority);
    if (url.protocol !== 'http:' || url.username || url['pass' + 'word'] || url.hash || !canonicalAuthorities.has(targetHost) || targetHost !== requestHost) {
      return { status: 400, error: 'Invalid request authority.' };
    }
    return null;
  }
  if (!req.url.startsWith('/') || req.url.startsWith('//')) return { status: 400, error: 'Invalid request authority.' };
  return null;
};
const httpLimit = (name, fallback, min, max) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value >= min && value <= max ? Math.round(value) : fallback;
};
const httpBodyLimits = {
  maxBytes: httpLimit('UNPROMPTED_HTTP_MAX_BODY_BYTES', 1024 * 1024, 1024, 16 * 1024 * 1024),
  timeoutMs: httpLimit('UNPROMPTED_HTTP_BODY_TIMEOUT_MS', 30_000, 1000, 10 * 60_000),
  idleTimeoutMs: httpLimit('UNPROMPTED_HTTP_BODY_IDLE_TIMEOUT_MS', 10_000, 500, 10 * 60_000)
};
const requestTimeoutMs = httpLimit('UNPROMPTED_HTTP_REQUEST_TIMEOUT_MS', 35_000, 1000, 10 * 60_000);
const localSetup = new LocalSetupStore({ filePath: process.env.UNPROMPTED_SETUP_FILE || null });
const mcp = new McpManager({ configStore: new McpConfigStore(localSetup.directory) });
mcp.onWriteToolsChanged = ({ id, removed }) => {
  for (const tool of removed || []) engine.durableRuntime?.ledger.cancelUndispatched({ kind: 'standing', id: `mcp:${id}:${tool}` });
};
const workspaceSessions = new LocalWorkspaceSessions({ bootstrapTokens: [bootstrapToken, configuredUiBootstrapToken].filter(Boolean) });
const nativeBridge = new NativeSourceBridge();
const currentSources = () => connectedSources(localSetup, { nativeBridge, baseUrl: `http://${host}:${port}` });
const artifactConnectionForRuntime = (targetRuntime, targetEnv, id) => {
  const connector = targetRuntime.connectors.find(item => item.id === id && item.live);
  if (!connector || workspaceChanging || shutdownPromise) return null;
  if (id === 'google') {
    const saved = localSetup.get().google;
    return { connector, accountId: process.env.GOOGLE_REFRESH_TOKEN ? targetEnv.GOOGLE_ACCOUNT_EMAIL : saved.accountId,
      accountLabel: process.env.GOOGLE_REFRESH_TOKEN ? targetEnv.GOOGLE_ACCOUNT_EMAIL : saved.accountEmail, scopes: process.env.GOOGLE_REFRESH_TOKEN
        ? (targetEnv.GOOGLE_DRAFTS_ENABLED === 'true' ? ['https://www.googleapis.com/auth/gmail.compose'] : []) : saved.grantedScopes };
  }
  if (id === 'apple_notes' || id === 'apple_reminders') return { connector, accountId: connector.scopeId, accountLabel: id === 'apple_notes' ? 'Apple Notes' : 'Apple Reminders', scopes: [] };
  const saved = localSetup.getConnection(id);
  return { connector, accountId: saved.account?.id, accountLabel: saved.account?.label, scopes: saved.scopes || [] };
};
const artifactConnectionFor = id => artifactConnectionForRuntime(runtime, runtimeEnv, id);
const publicScopeId = item => item.id || createHash('sha256').update(`${item.accountId}\0${item.folderId}`).digest('hex').slice(0, 24);
let nativeSelectionBusy = false;
let setupState = localSetup.get();
const connectionClientFile = process.env.UNPROMPTED_CONNECTOR_CLIENTS_FILE || path.join(root, 'connector-clients.json');
let provisionedConnections = {};
try { provisionedConnections = publicClientConfiguration(JSON.parse(readRegularFile(connectionClientFile, { maxBytes: 64 * 1024 }))); }
catch (error) { if (error.code !== 'ENOENT') throw error; }
// The Notion broker descriptor is public build metadata. It is applied only
// when the user has no saved owner-private client or active authorization.
const provisionedNotionBroker = (() => {
  if (process.env.UNPROMPTED_NOTION_CLIENT_SECRET) return null;
  const configured = provisionedConnections.notion;
  if (configured?.brokerUrl) {
    const brokerUrl = validBrokerOrigin(configured.brokerUrl);
    return brokerUrl ? Object.freeze({ clientId: configured.clientId, brokerUrl }) : null;
  }
  const clientId = process.env.UNPROMPTED_NOTION_CLIENT_ID;
  const brokerUrl = validBrokerOrigin(process.env.UNPROMPTED_NOTION_BROKER_URL);
  return clientId && brokerUrl ? Object.freeze({ clientId, brokerUrl }) : null;
})();
for (const provider of Object.values(CONNECTION_PROVIDERS)) {
  if (provider.flow === 'token') continue;
  const saved = localSetup.getConnection(provider.id);
  const fromFile = provisionedConnections[provider.id] || {};
  const fromEnvId = process.env[provider.clientEnv];
  const fromEnvSecret = provider.secretEnv ? process.env[provider.secretEnv] : null;
  if (provider.flow === 'code') {
    const paired = Boolean(fromEnvId && (provider.id === 'slack' || fromEnvSecret));
    if (provider.id === 'notion' && !paired && provisionedNotionBroker) {
      // Never replace complete owner-private credentials or a working grant.
      const ownerPrivate = Boolean((saved.clientId && saved.clientSecret) || (saved.pendingClientId && saved.pendingClientSecret));
      if (!ownerPrivate && !saved.accessToken) localSetup.saveConnectionBrokerClient('notion', provisionedNotionBroker);
      continue;
    }
    const clientId = paired ? fromEnvId : fromFile.clientId;
    const clientSecret = paired ? fromEnvSecret : fromFile.clientSecret;
    if (clientId && (provider.id === 'slack' || clientSecret) && !(saved.clientId && (provider.id === 'slack' || saved.clientSecret))) localSetup.saveConnectionCredentials(provider.id, { clientId, clientSecret });
  } else {
    const clientId = fromEnvId || fromFile.clientId;
    if (clientId && !saved.clientId) localSetup.saveConnectionClient(provider.id, clientId);
  }
}
const provisionedClientFile = process.env.UNPROMPTED_GOOGLE_DESKTOP_CLIENT_FILE || path.join(root, 'google-oauth-client.json');
if (!setupState.google.clientId && fs.existsSync(provisionedClientFile)) {
  localSetup.saveDesktopClientJson(fs.readFileSync(provisionedClientFile, 'utf8'));
  setupState = localSetup.get();
}
// A distribution may provision its registered Desktop client once. End users
// then use Google's consent screen directly; no per-user Cloud project is needed.
const provisionedClientId = process.env.UNPROMPTED_GOOGLE_DESKTOP_CLIENT_ID || process.env.GOOGLE_CLIENT_ID;
const provisionedClientSecret = process.env.UNPROMPTED_GOOGLE_DESKTOP_CLIENT_SECRET || process.env.GOOGLE_CLIENT_SECRET;
if (!setupState.google.clientId && provisionedClientId && provisionedClientSecret) {
  localSetup.saveDesktopClientJson(JSON.stringify({ installed: { client_id: provisionedClientId, client_secret: provisionedClientSecret } }));
  setupState = localSetup.get();
}
const legacySyncSetting = Number(process.env.UNPROMPTED_SYNC_INTERVAL_MS ?? 0);
if (!setupState.monitoring.userConfigured && Number.isFinite(legacySyncSetting) && legacySyncSetting > 0) {
  localSetup.setMonitoring({ enabled: true, intervalMs: Math.max(15000, legacySyncSetting) });
  setupState = localSetup.get();
}
const localGoogleSaved = Boolean(setupState.google.clientId && setupState.google.clientSecret && setupState.google.refreshToken);
const usingLocalGoogle = localGoogleSaved && !process.env.GOOGLE_REFRESH_TOKEN;
const explicitSimulation = process.env.UNPROMPTED_FORCE_SIMULATION === 'true' || process.env.UNPROMPTED_RULE_ONLY === 'true';
const createWorkspaceStore = (filename, options) => explicitSimulation && process.env.UNPROMPTED_STORAGE !== 'sqlite'
  ? new JsonStore(filename, options) : new SqliteStore(filename, options);
const workspaceDirectory = process.env.UNPROMPTED_STATE_FILE ? path.dirname(path.resolve(process.env.UNPROMPTED_STATE_FILE)) : localSetup.directory;
const defaultStateFile = usingLocalGoogle ? googleWorkspacePath(workspaceDirectory, setupState.google.accountId)
  : process.env.GOOGLE_REFRESH_TOKEN ? path.join(localSetup.directory, `environment-${createHash('sha256').update(process.env.GOOGLE_REFRESH_TOKEN).digest('hex').slice(0, 24)}-state.json`)
  : path.join(localSetup.directory, explicitSimulation ? 'simulation-state.json' : 'workspace-state.json');
let runtimeEnv = localSetup.runtimeEnv(process.env);
// Numeric dates follow only an explicitly configured reading; an unknown
// value counts as "not configured", and an unconfigured ambiguous `10/11`
// stays ambiguous instead of being guessed.
const dateLocale = normaliseDateLocale(process.env.UNPROMPTED_DATE_LOCALE);
let store;
try {
  store = createWorkspaceStore(usingLocalGoogle && setupState.google.accountId ? defaultStateFile : process.env.UNPROMPTED_STATE_FILE || defaultStateFile, { dateLocale });
} catch (error) {
  if (error.code === 'STATE_LOCKED') {
    console.error('The state file is already in use by another Unprompted process.');
    console.error(error.message);
    console.error('Run one instance per state file, or stop the other process before starting this one.');
    process.exit(1);
  }
  throw error;
}

for (const [id, account] of Object.entries(sourceAccountBindings(localSetup))) if (account || store.state.connectionAccounts?.[id]) bindConnectionAccount(store, id, account);
let runtime = buildRuntime(runtimeEnv, { store, extraConnectors: currentSources(), allowSimulation: explicitSimulation, allowSimulatedActions: explicitSimulation && process.env.UNPROMPTED_DESKTOP_APP === '1' });
if (runtime.live && usingLocalGoogle && setupState.google.accountId) runtime.report.workspaceId = `google:${createHash('sha256').update(setupState.google.accountId).digest('hex').slice(0, 24)}`;
if (runtime.live && !usingLocalGoogle) runtime.report.workspaceId = `environment:${createHash('sha256').update(store.filename).digest('hex').slice(0, 24)}`;
if (usingLocalGoogle && runtime.report.google.ok) localSetup.markGoogleRuntimeActive();
else if (setupState.restartRequired) localSetup.clearRestartRequired();
const sseHub = new SseHub({
  maxClients: httpLimit('UNPROMPTED_HTTP_MAX_SSE_CLIENTS', 32, 1, 1024),
  maxFrameBytes: httpLimit('UNPROMPTED_HTTP_SSE_MAX_FRAME_BYTES', 8 * 1024 * 1024, 1024, 64 * 1024 * 1024),
  maxBufferedBytes: httpLimit('UNPROMPTED_HTTP_SSE_MAX_CLIENT_BUFFER_BYTES', 10 * 1024 * 1024, 1024, 128 * 1024 * 1024),
  maxTotalBufferedBytes: httpLimit('UNPROMPTED_HTTP_SSE_MAX_TOTAL_BUFFER_BYTES', 64 * 1024 * 1024, 1024, 512 * 1024 * 1024),
  heartbeatMs: httpLimit('UNPROMPTED_HTTP_SSE_HEARTBEAT_MS', 20_000, 1000, 10 * 60_000),
  onError: () => console.error('SSE transport error; an affected client was disconnected.')
});
let googleConnector = runtime.connectors.find(connector => connector.id === 'google') || null;
let googleDisconnectedThisRun = false;
let googleValidationThisRun = null;
let documentProvider = googleConnector ? new GoogleDocsWriteProvider({
  connector: googleConnector,
  enabled: runtimeEnv.GOOGLE_DOCS_WRITE_ENABLED === 'true',
  shadow: runtime.shadow
}) : null;
const productReasoner = createReasoner(runtimeEnv);
if (!productReasoner.available() && process.env.UNPROMPTED_FORCE_SIMULATION !== 'true' && process.env.UNPROMPTED_RULE_ONLY !== 'true') {
  productReasoner.preferModelInterpretation = true;
}

let engine = new WorkEngine(store, {
  baseUrl: `http://${host}:${port}`,
  provider: runtime.provider,
  policy: runtime.policy,
  reasoner: forkReasonerConfiguration(productReasoner),
  externalTools: scope => [...mcp.tools({ ...scope, executeWrite: input => engine.durableRuntime.connectorActions.mcpWrite(input) }), ...(engine?.durableRuntime?.tools(scope) || [])],
  documentProvider,
  mode: runtime.mode,
  dateLocale,
  // How long a waiting request may go without observable progress before
  // the decision reaches the user. Default 24h; 0 raises it at the next sweep.
  stallAfterMs: process.env.UNPROMPTED_STALL_AFTER_MS != null ? Number(process.env.UNPROMPTED_STALL_AFTER_MS) : undefined,
  onChange(state) {
    sseHub.publish(state);
  }
});
let durableRuntime = store.durable ? new DurableRuntime(engine, { connectorFor: id => runtime.connectors.find(connector => connector.id === id) || null, artifactConnectionFor }) : null;
durableRuntime?.start();

// Record what this process is actually running so the interface can be honest
// about live versus simulated data. A restart whose report is unchanged must
// not rewrite the file or move the revision; only a genuinely different report
// is persisted, so a no-op restart stays invisible to every observer.
store.mutateIfChanged(state => { state.runtime = { ...runtime.report, dateLocale: dateLocale || null }; });

let simulation = new SimulationController(store, engine);
// A live workspace must never have simulated events injected into it, and a
// state that holds real recorded events is never run over by the simulation
// either: it is the user's only record of what was actually observed.
let stateHoldsRealEvents = hasRealEvents(store.state);
// The override is a demo/test opt-in, never a way to inject simulated events
// into a process configured for a live provider. Live and simulated workspaces
// stay distinct even when an inherited environment variable is present.
let runSimulation = runtime.mode === 'simulation' && !stateHoldsRealEvents;
// The disposable first-run demo waits for a viewer. Health probes and time
// spent reading the terminal must not consume its story before it is visible.
const demoMode = runSimulation && process.env.UNPROMPTED_FORCE_SIMULATION === 'true' && process.env.UNPROMPTED_DEMO_MODE === 'true';
const demoMemoryCount = Number(process.env.UNPROMPTED_DEMO_MEMORY_COUNT || 0);
if (seedDemoMemories(store, { count: demoMemoryCount, demo: demoMode })) engine.changed();
const guidedSimulation = runSimulation && (demoMode || process.env.UNPROMPTED_DESKTOP_APP === '1');
let demoStarted = false;
let modelSetupBusy = false;
const ruleDemoEnabled = process.env.UNPROMPTED_FORCE_SIMULATION === 'true';
const simulationCanStart = () => runSimulation && explicitSimulation;
const hasGuidedSimulation = () => guidedSimulation;
// Why the simulation entry points are refused, when they are.
const simulationDisabledReason = stateHoldsRealEvents
  ? 'Simulation is disabled for a state that holds real events.'
  : 'Simulation is disabled in live mode.';

const browserSecurityHeaders = {
  'content-security-policy': "frame-ancestors 'none'; object-src 'none'; base-uri 'self'",
  'x-frame-options': 'DENY'
};
const json = (res, status, value) => {
  if (res.destroyed || res.writableEnded || res.headersSent) return false;
  try {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...browserSecurityHeaders });
    res.end(JSON.stringify(value));
    return true;
  } catch {
    if (!res.destroyed) res.destroy();
    return false;
  }
};
const requireWorkspaceSession = (req, res, { mutate = false } = {}) => {
  const session = workspaceSessions.authorized(req);
  if (!session) {
    json(res, 401, { error: 'A local workspace session is required.' });
    return null;
  }
  if (mutate && !workspaceSessions.csrfValid(req, session)) {
    json(res, 403, { error: 'A valid workspace request token is required.' });
    return null;
  }
  return session;
};
const escapeHtml = text => String(text).replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);

/**
 * Pull new events from configured connectors.
 *
 * Incremental and cursor-based, never a full re-read. The runner records
 * failures and surfaces them; a failed sync never produces synthetic events and
 * never marks the connector healthy.
 */
const syncTimeoutSetting = Number(process.env.UNPROMPTED_SYNC_TIMEOUT_MS ?? 0);
const syncTimeoutMs = Number.isFinite(syncTimeoutSetting) && syncTimeoutSetting > 0 ? syncTimeoutSetting : null;
let sync = new ConnectorSync({
  connectors: runtime.connectors,
  cursors: runtime.cursors,
  engine,
  ...(syncTimeoutMs ? { timeoutMs: syncTimeoutMs } : {})
});
let monitoring = new MonitoringService({ sync, setup: localSetup, connectors: runtime.connectors });
const realtimeSettings = new RealtimeSettings({ directory: localSetup.directory, connectors: () => runtime.connectors });
let workspaceChanging = false;

// A non-current store remains owned until its handle is actually closed. The
// set is retried only during an existing fail-closed activation drain or
// shutdown; there is no background retry timer. The current store and a
// same-store candidate are never added or closed here.
const retiredWorkspaceStores = new Set();

function retainRetiredWorkspaceStore(retired) {
  if (retired && retired !== store) retiredWorkspaceStores.add(retired);
}

function closeRetiredWorkspaceStores() {
  const unresolved = [];
  for (const retired of [...retiredWorkspaceStores]) {
    if (retired === store) continue;
    try { retired.close(); retiredWorkspaceStores.delete(retired); }
    catch (error) { unresolved.push({ store: retired, error }); }
  }
  return unresolved;
}
const googleOAuth = new GoogleOAuthSetup(localSetup, { onAuthorized: options => activateGoogleWorkspace(options) });
let connectionActivationQueue = Promise.resolve();
const onConnectionAuthorized = (id, options) => {
  const activation = connectionActivationQueue.catch(() => {}).then(() => applyConnectedSources({ ...options, refreshSource: id }));
  connectionActivationQueue = activation; return activation;
};
const deviceOAuth = new DeviceOAuth(localSetup, { onConnected: onConnectionAuthorized });
const codeOAuth = new CodeOAuth(localSetup, { onConnected: onConnectionAuthorized,
  slackPublicClient: provisionedConnections.slack?.redirectUri ? provisionedConnections.slack : null,
  notionPublicClient: provisionedNotionBroker });
const microsoftOAuth = new CodeOAuth(localSetup, { onConnected: onConnectionAuthorized, port: 0 });
const mcpOAuth = new McpOAuthBroker({ manager: mcp, onAuthorized: () => { if (!shutdownPromise) engine.investigateWithTools(); } });
mcp.attachOAuth(mcpOAuth);
const connectionOAuth = id => id === 'microsoft' ? microsoftOAuth : connectionProvider(id).flow === 'code' ? codeOAuth : deviceOAuth;
// Local forget never waits for the broker. The captured grant is the only one
// this call can revoke, so a reconnect completed later is never affected.
const bestEffortBrokerRevoke = authorization => {
  try {
    if (!authorization?.broker || !validBrokerOrigin(authorization.broker.issuer)) return;
    const client = new NotionBrokerClient({ clientId: authorization.clientId, brokerUrl: authorization.broker.issuer });
    void client.revoke({ authorization, signal: AbortSignal.timeout(5_000) }).catch(() => {});
  } catch { /* disconnect stays local and immediate */ }
};
const publicSetupStatus = () => {
  const status = localSetup.publicStatus({
    runtime,
    monitoring: monitoring.describe(),
    connectorStatus: store.state.connectorStatus?.google || null
  });
  const modelRuntime = engine.reasoner.status();
  status.realtime = realtimeSettings.describe();
  status.model = { ...status.model, active: modelRuntime.available === true,
    runtime: modelRuntime, externallyConfigured: Boolean(process.env.UNPROMPTED_MODEL_BASE_URL || process.env.UNPROMPTED_MODEL_NAME) };
  status.mcp = mcp.describe();
  status.connectorActions = durableRuntime?.connectorActions.describe() || { available: false, platforms: [], grants: [] };
  status.artifacts = durableRuntime?.artifacts.describe() || { available: false, grants: [], targets: [] };
  const canCreateArtifact = id => status.artifacts.enabled && status.artifacts.grants.some(grant => grant.connectorId === id && grant.status === 'active' && grant.available);
  if (durableRuntime) status.durable = durableRuntime.describe();
  status.connections = Object.fromEntries(Object.values(CONNECTION_PROVIDERS).map(provider => {
    const saved = localSetup.getConnection(provider.id), connector = runtime.connectors.find(connector => connector.id === provider.id && connector.live);
    const recorded = store.state.connectorStatus?.[provider.id];
    return [provider.id, { id: provider.id, name: provider.name, flow: provider.flow, ...localSetup.publicConnection(provider.id),
      authorized: Boolean(saved.accessToken), connected: Boolean(connector && connector.account?.id === saved.account?.id),
      account: saved.account ? { label: saved.account.label } : null, readOnly: !canCreateArtifact(provider.id) && !(status.connectorActions.enabled && status.connectorActions.grants.some(grant => grant.connectorId === provider.id && grant.status === 'active' && grant.available)), capabilities: connector?.capabilities() || null,
      oauth: provider.flow === 'token' ? { phase: 'idle' } : connectionOAuth(provider.id).describe(provider.id), lastSyncAt: recorded?.lastSyncAt || null,
      lastSuccessAt: recorded?.lastSuccessAt || null,
      ...publicSourceHealth(recorded, { connected: Boolean(connector && connector.account?.id === saved.account?.id) }),
      counts: sourceCounts(store.state, provider.id) }];
  }));
  status.platform = nativeBridge.platform === 'darwin' ? 'macos' : nativeBridge.platform === 'win32' ? 'windows' : nativeBridge.platform === 'linux' ? 'linux' : 'other';
  status.localSources = Object.fromEntries(NATIVE_SOURCE_IDS.map(id => {
    const saved = localSetup.getNativeSource(id), entries = id === 'local_files' ? saved.roots : saved.folders;
    const recorded = store.state.connectorStatus?.[id];
    return [id, { id, available: id === 'local_files' || nativeBridge.platform === 'darwin', nativePicker: nativeBridge.platform === 'darwin',
      connected: runtime.connectors.some(connector => connector.id === id && connector.live), readOnly: !canCreateArtifact(id) && !(status.connectorActions.enabled && status.connectorActions.grants.some(grant => grant.connectorId === id && grant.status === 'active' && grant.available)),
      capabilities: runtime.connectors.find(connector => connector.id === id && connector.live)?.capabilities() || null,
      scopes: entries.map((item, index) => ({ id: publicScopeId(item), index, label: item.label, ...(item.accountLabel ? { account: item.accountLabel } : {}) })),
      ...publicSourceHealth(recorded, { connected: runtime.connectors.some(connector => connector.id === id && connector.live) }), lastSyncAt: recorded?.lastSyncAt || null,
      lastSuccessAt: recorded?.lastSuccessAt || null,
      counts: sourceCounts(store.state, id) }];
  }));
  status.google.configuredThisRun = Boolean(runtime.connectors.some(connector => connector.id === 'google' && connector.live));
  status.google.capabilities = runtime.connectors.find(connector => connector.id === 'google' && connector.live)?.capabilities() || null;
  status.google.credentialsConfiguredExternally = Boolean(process.env.GOOGLE_REFRESH_TOKEN);
  if (status.google.credentialsConfiguredExternally) {
    status.google.accountEmail = runtimeEnv.GOOGLE_ACCOUNT_EMAIL || null;
    status.google.hasClient = Boolean(runtimeEnv.GOOGLE_CLIENT_ID && runtimeEnv.GOOGLE_CLIENT_SECRET);
    status.google.hasRefreshToken = Boolean(runtimeEnv.GOOGLE_REFRESH_TOKEN);
    status.google.restartRequired = false;
    status.google.requestedScopes = { readGmail: runtimeEnv.GOOGLE_READ_GMAIL !== 'false', readDrive: runtimeEnv.GOOGLE_READ_DRIVE !== 'false',
      docsWrite: runtimeEnv.GOOGLE_DOCS_WRITE_ENABLED === 'true', gmailSend: runtimeEnv.GOOGLE_SEND_ENABLED === 'true', gmailDrafts: runtimeEnv.GOOGLE_DRAFTS_ENABLED === 'true' };
    status.google.lastValidationStatus = googleValidationThisRun?.status || null;
    status.google.lastValidationError = googleValidationThisRun?.error || null;
    status.google.connectionStatus = store.state.connectorStatus?.google?.lastError ? 'sync_failed'
      : store.state.connectorStatus?.google?.ok && store.state.connectorStatus?.google?.complete !== false ? 'sync_ok' : 'configured_unverified';
  }
  Object.assign(status.google, publicSourceHealth(store.state.connectorStatus?.google, { connected: status.google.configuredThisRun && !googleDisconnectedThisRun }));
  status.google.activating = workspaceChanging;
  status.google.issue = googleConnectionIssue(status.monitoring.lastError || status.google.lastValidationError);
  status.workspace = { mode: runtime.mode, id: runtime.report.workspaceId || runtime.mode, ready: runtime.connectors.some(connector => connector.live),
    observation: monitoring.describe(),
    observed: { emails: store.state.inbox.length, documents: Object.keys(store.state.documents).length,
      tasks: Object.keys(store.state.tasks).length },
    reasoning: { pending: engine.pendingReasoning.size + engine.pendingDiscovery.size,
      failed: Object.values(store.state.tasks).filter(task => task.reasoningWork?.status === 'failed').length } };
  if (googleDisconnectedThisRun) {
    status.google.runtimeDisabled = true;
    status.google.authorizationState = 'disconnected_this_run';
    status.google.connectionStatus = 'disconnected_this_run';
    status.google.configuredThisRun = false;
    status.google.hasRefreshToken = false;
    status.google.allowExternalWrites = false;
    status.google.issue = null;
    status.google.credentialsConfiguredExternally = runtime.report.google.credentialsConfiguredExternally;
  }
  return status;
};

async function activateGoogleWorkspace({ observe = localSetup.get().monitoring.enabled, allowExternalWrites = null, request = null } = {}) {
  if (workspaceChanging || modelSetupBusy) throw new Error('A connection update is already running.');
  if (process.env.GOOGLE_REFRESH_TOKEN) throw new Error('The launch environment controls the Google connection.');
  const credentials = localSetup.get().google;
  if (!credentials.clientId || !credentials.clientSecret || !credentials.refreshToken || !credentials.accountId) throw new Error('Authorize your Google account first.');
  workspaceChanging = true;
  const previous = { store, engine, runtime, runtimeEnv, monitoring, durable: durableRuntime,
    googleConnector, documentProvider, simulation, sync };
  if (previous.durable) previous.durable.suspended = true;
  const previousWebhooks = githubWebhooks;
  githubWebhooks = null;
  const previousWebhooksStopped = previousWebhooks?.stop() ?? Promise.resolve();
  let nextStore = null, applied = false, candidate = null;
  try {
    simulation.stop();
    previous.monitoring.stop();
    // The old workspace stays paused and fail-closed while the replacement is
    // built. Its receiver and worker are stopped before anything is drained.
    previous.engine.policy.shadow = true;
    if (previous.engine.taskServices?.policy) previous.engine.taskServices.policy.shadow = true;
    if (previous.documentProvider) previous.documentProvider.shadow = true;
    if (previous.googleConnector) previous.googleConnector.shadow = true;
    // New mutations are refused below while the old requests, sync and model
    // calls drain. Nothing may write into a closed or different account store.
    await Promise.allSettled([...activeHttpHandlers].filter(handler => handler !== request?.workspaceHandler));
    await previousWebhooksStopped;
    await previous.monitoring.whenIdle();
    await previous.engine.whenSettled();
    await previous.durable?.close();
    if (shutdownPromise) throw new Error('The application is shutting down.');
    // The old workspace is already fail-closed and drained above. Only now is
    // it safe to retry cleanup of a store retained by an earlier failure. A
    // persistent failure refuses the new allocation instead of accumulating
    // more open stores or reopening writes.
    const unresolvedRetired = closeRetiredWorkspaceStores();
    if (unresolvedRetired.length) {
      console.error(`Workspace activation blocked: ${unresolvedRetired.length} retired workspace store(s) could not be closed.`);
      throw Object.assign(new Error('A previous workspace is still open. Retry or restart to finish cleanup.'), {
        code: 'GOOGLE_ACTIVATION_CLEANUP_REQUIRED', cleanupUnresolved: unresolvedRetired.length
      });
    }
    if (allowExternalWrites != null) localSetup.setExternalWrites(allowExternalWrites);
    const filename = googleWorkspacePath(workspaceDirectory, credentials.accountId);
    nextStore = path.resolve(filename) === path.resolve(previous.store.filename) ? previous.store : createWorkspaceStore(filename, { dateLocale });
    const nextEnv = localSetup.runtimeEnv(process.env);
    for (const [id, account] of Object.entries(sourceAccountBindings(localSetup))) bindConnectionAccount(nextStore, id, account);
    const nextRuntime = buildRuntime(nextEnv, { store: nextStore, allowSimulation: false, extraConnectors: currentSources() });
    if (!nextRuntime.report.google.ok) throw new Error('The Google connection is incomplete.');
    nextRuntime.report.workspaceId = `google:${createHash('sha256').update(credentials.accountId).digest('hex').slice(0, 24)}`;
    const nextGoogle = nextRuntime.connectors.find(connector => connector.id === 'google');
    const nextDocumentProvider = new GoogleDocsWriteProvider({ connector: nextGoogle,
      enabled: nextEnv.GOOGLE_DOCS_WRITE_ENABLED === 'true', shadow: nextRuntime.shadow });
    // Everything the services observe is bound to this candidate. No getter
    // may read the old globals after the old receiver has been stopped.
    candidate = { store: nextStore, runtime: nextRuntime, runtimeEnv: nextEnv, engine: null, durableRuntime: null,
      googleConnector: nextGoogle, documentProvider: nextDocumentProvider, simulation: null, sync: null, monitoring: null, webhooks: null };
    const nextEngine = new WorkEngine(nextStore, {
      baseUrl: `http://${host}:${port}`, provider: nextRuntime.provider, policy: nextRuntime.policy,
      reasoner: forkReasonerConfiguration(previous.engine.reasoner), documentProvider: nextDocumentProvider, mode: 'live', dateLocale,
      externalTools: scope => {
        const target = candidate?.engine;
        return [...mcp.tools({ ...scope, executeWrite: input => target?.durableRuntime?.connectorActions.mcpWrite(input) }),
          ...(target?.durableRuntime?.tools(scope) || [])];
      },
      stallAfterMs: previous.engine.stallAfterMs,
      onChange(state) { if (applied) sseHub.publish(state); }
    });
    candidate.engine = nextEngine;
    candidate.durableRuntime = nextStore.durable ? new DurableRuntime(nextEngine, {
      connectorFor: id => nextRuntime.connectors.find(connector => connector.id === id) || null,
      artifactConnectionFor: id => artifactConnectionForRuntime(nextRuntime, nextEnv, id)
    }) : null;
    candidate.simulation = new SimulationController(nextStore, nextEngine);
    candidate.sync = new ConnectorSync({ connectors: nextRuntime.connectors, cursors: nextRuntime.cursors, engine: nextEngine, ...(syncTimeoutMs ? { timeoutMs: syncTimeoutMs } : {}) });
    candidate.monitoring = new MonitoringService({ sync: candidate.sync, setup: localSetup, connectors: nextRuntime.connectors });
    candidate.webhooks = createGitHubWebhookService({ targetStore: nextStore, runtimeFor: () => candidate.runtime, syncFor: () => candidate.sync });
    if (nextStore !== previous.store) localSetup.resetObservationHistory();
    const nextStateHoldsRealEvents = hasRealEvents(nextStore.state);
    // Starting the receiver is still inside the candidate phase: its lifecycle
    // is blocked, so it records no work and calls no provider. If any candidate
    // step fails it is stopped/drained in the catch below.
    candidate.webhooks.start();
    nextStore.mutateIfChanged(state => { state.runtime = { ...nextRuntime.report, dateLocale: dateLocale || null }; });
    localSetup.markGoogleRuntimeActive();
    // Commit boundary. Every module-level owner is switched together, and
    // applied is set before the old store is closed. A cleanup failure after
    // this point must keep this open store and this single receiver.
    store = candidate.store; runtime = candidate.runtime; runtimeEnv = candidate.runtimeEnv; engine = candidate.engine;
    durableRuntime = candidate.durableRuntime; googleConnector = candidate.googleConnector; documentProvider = candidate.documentProvider;
    simulation = candidate.simulation; sync = candidate.sync; monitoring = candidate.monitoring; githubWebhooks = candidate.webhooks;
    googleDisconnectedThisRun = false; runSimulation = false; stateHoldsRealEvents = nextStateHoldsRealEvents;
    applied = true;
    let postCommitError = null;
    try {
      if (durableRuntime?.privacy.permissionRevoked('google')) durableRuntime.privacy.restorePermission('google');
      durableRuntime?.start();
      sseHub.publish(engine.publicState());
      await monitoring.setSettings({ enabled: observe === true });
      if (!observe) void monitoring.runNow();
    } catch (error) { postCommitError = error; }
    let cleanupError = null;
    if (nextStore !== previous.store) {
      try { previous.store.close(); }
      catch (error) {
        // The new workspace is committed and stays open. The old store is now
        // owned by the retired set and is retried by the next activation drain
        // or shutdown; cleanup failure never rolls the published state back.
        retainRetiredWorkspaceStore(previous.store);
        console.error('Workspace activation cleanup failed:', error?.message);
        if (postCommitError) console.error('Workspace activation also failed before cleanup:', postCommitError?.message);
        cleanupError = Object.assign(new Error('The previous workspace could not be cleaned up.'), {
          code: 'GOOGLE_ACTIVATION_CLEANUP_FAILED', workspaceApplied: true, cause: postCommitError || error
        });
      }
    }
    if (cleanupError) throw cleanupError;
    if (postCommitError) {
      // Publication already happened, so this is recovery of a live workspace,
      // not an authorization/activation rollback. The original provider detail
      // stays in the cause and out of the user response.
      throw Object.assign(new Error('The workspace was switched, but a background service needs recovery.'), {
        code: 'GOOGLE_ACTIVATION_RECOVERY_REQUIRED', workspaceApplied: true, cause: postCommitError
      });
    }
    return publicSetupStatus();
  } catch (error) {
    if (!applied) {
      // Tear down every unowned candidate: receiver first, then its worker,
      // monitoring and store. None of these may outlive a failed commit.
      try { await candidate?.webhooks?.stop(); } catch { /* already stopped */ }
      try { await candidate?.durableRuntime?.close(); } catch { /* already closed */ }
      try { candidate?.monitoring?.stop(); } catch { /* already stopped */ }
      try { candidate?.simulation?.stop(); } catch { /* already stopped */ }
      // nextStore is the lexical owner even if the failure landed after its
      // allocation but before the candidate object was assembled.
      const rejectedStore = candidate?.store || nextStore;
      if (rejectedStore && rejectedStore !== previous.store && rejectedStore !== store) {
        try { rejectedStore.close(); }
        catch (error) {
          // A rejected candidate is never published, but its failed close is
          // still an owned resource. Retain it for a later drain/shutdown.
          retainRetiredWorkspaceStore(rejectedStore);
          console.error('Rejected workspace cleanup deferred:', error?.message);
        }
      }
      store = previous.store; runtime = previous.runtime; runtimeEnv = previous.runtimeEnv; engine = previous.engine;
      durableRuntime = previous.durable; googleConnector = previous.googleConnector; documentProvider = previous.documentProvider;
      simulation = previous.simulation; sync = previous.sync; monitoring = previous.monitoring;
      previous.engine.policy.shadow = true;
      if (previous.engine.taskServices?.policy) previous.engine.taskServices.policy.shadow = true;
      if (previous.documentProvider) previous.documentProvider.shadow = true;
      if (previous.googleConnector) previous.googleConnector.shadow = true;
      if (previous.durable?.closed) {
        // Rebuild the previous owner without starting it. The old workspace
        // remains paused; a retry uses the newly saved authorization.
        durableRuntime = new DurableRuntime(previous.engine, {
          connectorFor: id => previous.runtime.connectors.find(connector => connector.id === id) || null,
          artifactConnectionFor: id => artifactConnectionForRuntime(previous.runtime, previous.runtimeEnv, id)
        });
        durableRuntime.suspended = true;
      }
      githubWebhooks = createGitHubWebhookService({ targetStore: previous.store, runtimeFor: () => previous.runtime, syncFor: () => previous.sync });
      githubWebhooks.start();
    }
    throw error;
  } finally {
    workspaceChanging = false;
    // The worker exists from construction, but admission was blocked for the
    // whole rebuild. Reconcile and wake it only after the lifecycle is open so
    // a retained receipt drains without a process restart.
    try { githubWebhooks?.refresh(); } catch { /* the next reconcile retries */ }
    void githubWebhooks?.kick();
  }
}

let sourceRefreshGeneration = 0;

function failClosedForRefresh() {
  engine.policy.shadow = true;
  if (engine.taskServices?.policy) engine.taskServices.policy.shadow = true;
  if (documentProvider) documentProvider.shadow = true;
  if (googleConnector) googleConnector.shadow = true;
}

async function applyConnectedSources({ observe = localSetup.get().monitoring.enabled, request = null, disconnected = null, initialRead = true, refreshSource = null, reassess = true, widening = false } = {}) {
  if (workspaceChanging || modelSetupBusy) throw new Error('A connection update is already running.');
  workspaceChanging = true;
  if (durableRuntime) durableRuntime.suspended = true;
  const previousWebhooks = githubWebhooks;
  githubWebhooks = null;
  const previousWebhooksStopped = previousWebhooks?.stop() ?? Promise.resolve();
  const heldPolicy = engine.policy;
  const previousShadow = heldPolicy.shadow;
  const previousTaskShadow = engine.taskServices?.policy?.shadow;
  const previousDocShadow = documentProvider?.shadow;
  const previousConnectorShadow = googleConnector?.shadow;
  const previousEngine = { provider: engine.provider, policy: engine.policy, mode: engine.mode, documentProvider: engine.documentProvider,
    taskPolicy: engine.taskServices?.policy, taskProvider: engine.taskServices?.provider,
    taskMode: engine.taskServices?.mode, taskDocumentProvider: engine.taskServices?.documentProvider };
  let installed = false, candidateWebhooks = null, candidateMonitoring = null;
  try {
    sourceRefreshGeneration += 1;
    monitoring.stop(); simulation.stop();
    // Disconnects and scope removals must refuse new writes before the drain.
    // Only a widening grant may let an already authorized action finish first.
    if (!widening) failClosedForRefresh();
    await Promise.allSettled([...activeHttpHandlers].filter(handler => handler !== request?.workspaceHandler));
    await previousWebhooksStopped;
    await monitoring.whenIdle(); await engine.whenSettled();
    await durableRuntime?.whenIdle();
    if (shutdownPromise) throw new Error('The application is shutting down.');
    if (widening) failClosedForRefresh();
    // Remove revoked local evidence before rebuilding the active sources.
    for (const id of NATIVE_SOURCE_IDS) {
      const saved = localSetup.getNativeSource(id), cursor = store.state.cursors?.[id];
      if (!cursor) continue;
      if (id === 'apple_mail') {
        const removed = mailScopeRemoval(saved, cursor);
        if (!removed.events.length) continue;
        for (const event of removed.events) engine.ingest(event);
        store.mutate(state => { state.cursors[id] = removed.cursor; });
        continue;
      }
      const allowed = new Set((id === 'local_files' ? saved.roots : saved.folders).map(item => item.id || item.folderId));
      const unavailable = Object.entries(cursor.documents || {}).filter(([, doc]) => !saved.scopeId || !allowed.has(doc.rootId || doc.folderId)).map(([documentId]) => ({ id: documentId, reason: 'scope_removed' }));
      if (!unavailable.length) continue;
      const result = nativeSnapshot({ connectorId: id, scopeId: store.state.connectionAccounts?.[id], cursor, unavailable, complete: false, baseUrl: `http://${host}:${port}` });
      for (const event of result.events) engine.ingest(event);
      store.mutate(state => { state.cursors[id] = result.cursor; });
    }
    for (const [id, account] of Object.entries(sourceAccountBindings(localSetup))) if (account || store.state.connectionAccounts?.[id]) bindConnectionAccount(store, id, account);
    // A fresh authorization ends an earlier revocation; otherwise every event
    // from the reconnected account would still be dropped as revoked.
    if (refreshSource && durableRuntime?.privacy.permissionRevoked(refreshSource)) durableRuntime.privacy.restorePermission(refreshSource);
    if (refreshSource) store.mutate(state => {
      const previous = state.cursors?.[refreshSource];
      if (refreshSource === 'github' && previous?.tracked) state.cursors[refreshSource] = { tracked: previous.tracked };
      else delete state.cursors?.[refreshSource];
      delete state.connectorStatus?.[refreshSource];
      // A wiped cursor restarts observation revisions at 1. Any task still marked
      // permission_revoked, including a non-purge revoke that only paused it, would
      // then treat the same item and its mirror document as stale. Restore only that
      // disconnection, and only un-cancel the forget path's exact dismissal.
      const disconnected = 'This source account was disconnected or changed. Its historical work is no longer actively observed.';
      for (const task of Object.values(state.tasks || {})) {
        if (task.sourceConnectorId !== refreshSource || task.privacyInvalidated || task.privacyRedacted || task.action) continue;
        const revoked = task.control?.pauseReason === 'permission_revoked';
        const unbound = task.userDismissed === true && task.reason === disconnected;
        if (!revoked) continue;
        if (task.externalSource) task.externalSource.sourceObservationRevision = 0;
        const mirrored = task.documentId ? state.documents?.[task.documentId] : null;
        if (mirrored) mirrored.sourceObservationRevision = 0;
        if (unbound) {
          task.userDismissed = false;
          if (task.status === 'cancelled') task.status = 'waiting_for_information';
          task.reason = 'Following an explicit to-do in a selected local source.';
        }
        task.control = { ...(task.control || {}), paused: false, pauseReason: null, updatedAt: new Date().toISOString() };
      }
    });
    const nextEnv = localSetup.runtimeEnv(process.env);
    if (googleDisconnectedThisRun) for (const key of ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_REFRESH_TOKEN']) delete nextEnv[key];
    const next = buildRuntime(nextEnv, { store, allowSimulation: false, extraConnectors: currentSources() });
    next.report.workspaceId = runtime.report.workspaceId || `workspace:${createHash('sha256').update(store.filename).digest('hex').slice(0, 24)}`;
    if (googleDisconnectedThisRun) next.report.google.disconnectedThisRun = true;
    const nextGoogleConnector = next.connectors.find(connector => connector.id === 'google') || null;
    const nextDocumentProvider = nextGoogleConnector ? new GoogleDocsWriteProvider({ connector: nextGoogleConnector,
      enabled: nextEnv.GOOGLE_DOCS_WRITE_ENABLED === 'true', shadow: next.shadow }) : null;
    // Task services captured the policy object at startup. Replacing only
    // engine.policy left Google Docs writes on the drained read-only policy.
    next.policy.temporaryAuthorization = heldPolicy.temporaryAuthorization;
    // Build the replacement services before publishing any of them. Their
    // getters are bound to this candidate rather than to globals that may
    // still describe the old authorization.
    const nextSync = new ConnectorSync({ connectors: next.connectors, cursors: next.cursors, engine, ...(syncTimeoutMs ? { timeoutMs: syncTimeoutMs } : {}) });
    const nextMonitoring = new MonitoringService({ sync: nextSync, setup: localSetup, connectors: next.connectors });
    candidateMonitoring = nextMonitoring;
    const nextWebhooks = createGitHubWebhookService({ targetStore: store, runtimeFor: () => next, syncFor: () => nextSync });
    candidateWebhooks = nextWebhooks;
    nextWebhooks.start();
    store.mutateIfChanged(state => { state.runtime = { ...next.report, dateLocale: dateLocale || null }; });
    // Commit boundary: the engine wiring and every module-level owner switch
    // together. installed is set last, so a failure above is still pre-commit.
    engine.provider = next.provider; engine.policy = next.policy; engine.mode = next.mode;
    engine.documentProvider = nextDocumentProvider;
    engine.taskServices.policy = next.policy;
    engine.taskServices.provider = next.provider;
    engine.taskServices.mode = next.mode;
    engine.taskServices.documentProvider = nextDocumentProvider;
    runtime = next; runtimeEnv = nextEnv;
    googleConnector = nextGoogleConnector; documentProvider = nextDocumentProvider;
    sync = nextSync; monitoring = nextMonitoring; githubWebhooks = nextWebhooks;
    installed = true;
    runSimulation = false;
    // A permission refresh must not rebuild a reply that is already prepared.
    // That new object cancels the draft request queued for the new destination.
    if (reassess) for (const task of Object.values(store.state.tasks)) if (!task.action && !['completed', 'cancelled'].includes(task.status)) engine.assess(task.id, null, { force: true, allowAutomation: false });
    engine.changed();
    if (runtime.live) {
      await monitoring.setSettings({ enabled: observe === true });
      if (!observe && initialRead) void monitoring.runNow();
    } else await monitoring.setSettings({ enabled: false });
    return publicSetupStatus();
  } catch (error) {
    if (!installed) {
      // Stop every candidate before restoring the old owner. The candidate
      // receiver has its own timers and worker; leaving either alive after a
      // failed commit leaks a receiver that still points at the old target.
      try { await candidateWebhooks?.stop(); } catch { /* already stopped */ }
      try { candidateMonitoring?.stop(); } catch { /* already stopped */ }
      // Engine fields are restored only if the commit did not happen. The
      // fail-closed narrowing behaviour below is unchanged.
      engine.provider = previousEngine.provider; engine.policy = previousEngine.policy; engine.mode = previousEngine.mode;
      engine.documentProvider = previousEngine.documentProvider;
      if (engine.taskServices) {
        engine.taskServices.policy = previousEngine.taskPolicy;
        engine.taskServices.provider = previousEngine.taskProvider;
        engine.taskServices.mode = previousEngine.taskMode;
        engine.taskServices.documentProvider = previousEngine.taskDocumentProvider;
      }
      // A narrowing refresh already failed closed. Do not put the previous
      // writable flags back. A widening grant may restore the flags it had.
      const shadow = shadowAfterFailedSourceRefresh({ widening, previousShadow });
      heldPolicy.shadow = shadow;
      if (engine.taskServices?.policy) engine.taskServices.policy.shadow = widening ? previousTaskShadow : true;
      if (documentProvider) documentProvider.shadow = widening ? previousDocShadow : true;
      if (googleConnector) googleConnector.shadow = widening ? previousConnectorShadow : true;
      githubWebhooks = createGitHubWebhookService();
      githubWebhooks.start();
    }
    throw error;
  } finally {
    workspaceChanging = false;
    if (durableRuntime) { durableRuntime.suspended = false; durableRuntime.kick(); }
    // The worker exists from construction, but admission was blocked for the
    // whole rebuild. Reconcile and wake it only after the lifecycle is open so
    // a retained receipt drains without a process restart.
    try { githubWebhooks?.refresh(); } catch { /* the next reconcile retries */ }
    void githubWebhooks?.kick();
  }
}

function draftStillDispatching() {
  return Object.values(store.state.tasks).some(task => (task.artifactRequests || []).some(request => request.family === 'email.draft' && (request.status === 'queued' || request.status === 'executing')));
}

function investigateAfterGrant() {
  const generation = sourceRefreshGeneration;
  const wait = async (round = 0) => {
    let timer;
    const bounded = new Promise(resolve => { timer = setTimeout(resolve, 10_000); timer.unref?.(); });
    try { await Promise.race([durableRuntime.whenIdle(), bounded]); }
    finally { clearTimeout(timer); }
    if (generation !== sourceRefreshGeneration || shutdownPromise) return;
    const decision = grantInvestigationDecision({ draftExecuting: draftStillDispatching(), round });
    if (decision === 'defer') return wait(round + 1);
    if (decision === 'investigate') engine.investigateWithTools();
  };
  void wait().catch(() => {});
}

function disconnectGoogleForThisRun() {
  googleDisconnectedThisRun = true;
  // The engine and both Google write paths share this policy/connector. Make
  // every future operation fail closed before awaiting an in-flight sync.
  runtime.live = false;
  runtime.shadow = true;
  runtime.policy.shadow = true;
  engine.policy.shadow = true;
  if (googleConnector) {
    googleConnector.live = false;
    googleConnector.config.readGmail = false;
    googleConnector.config.readDrive = false;
    googleConnector.config.sendEnabled = false;
    googleConnector.sendEnabled = false;
    googleConnector.shadow = true;
    if (googleConnector.auth) {
      googleConnector.auth.clientId = null;
      googleConnector.auth.clientSecret = null;
      googleConnector.auth.refreshToken = null;
      googleConnector.auth.cached = null;
    }
  }
  if (documentProvider) {
    documentProvider.enabled = false;
    documentProvider.shadow = true;
    if (documentProvider.connector?.auth) {
      documentProvider.connector.auth.clientId = null;
      documentProvider.connector.auth.clientSecret = null;
      documentProvider.connector.auth.refreshToken = null;
      documentProvider.connector.auth.cached = null;
    }
  }
  runtime.report.shadow = true;
  runtime.report.eventSource = 'disconnected';
  runtime.report.note = 'Google is disconnected. Reconnect your account in the interface to resume; existing work records are retained.';
  runtime.report.mailProvider = 'disabled';
  runtime.report.google = {
    ...runtime.report.google,
    ok: false,
    disconnectedThisRun: true,
    detail: runtime.report.note,
    readGmail: false,
    readDrive: false,
    sendEnabled: false,
    credentialsConfiguredExternally: Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET && process.env.GOOGLE_REFRESH_TOKEN)
  };
  store.mutateIfChanged(state => { state.runtime = { ...runtime.report, dateLocale: dateLocale || null }; });
}

const activeHttpHandlers = new Set();
const server = http.createServer((req, res) => {
  const handler = handleHttpRequest(req, res);
  req.workspaceHandler = handler;
  activeHttpHandlers.add(handler);
  handler.then(() => activeHttpHandlers.delete(handler), () => activeHttpHandlers.delete(handler));
});
server.requestTimeout = requestTimeoutMs;
server.headersTimeout = Math.min(15_000, requestTimeoutMs);
server.keepAliveTimeout = 5_000;
server.maxHeadersCount = 100;
let shutdownPromise = null;

// The webhook receiver is rebuilt wherever the store, runtime or sync runner is
// replaced. Getters keep the worker on the current account instead of a
// captured startup closure; stop() aborts and drains the old receiver first.
let githubWebhooks = null;
function createGitHubWebhookService({ targetStore = store, runtimeFor = () => runtime, syncFor = () => sync } = {}) {
  return new GitHubWebhookService({
    store: targetStore,
    setup: localSetup,
    getRuntime: runtimeFor,
    getSync: syncFor,
    getLifecycle: () => (workspaceChanging || shutdownPromise ? 'blocked' : 'running')
  });
}
githubWebhooks = createGitHubWebhookService();
githubWebhooks.start();

function googleActivationFailure(res, error) {
  // Post-publication failures must not claim the saved authorization was
  // rejected: the workspace is already switched. Provider/prose detail stays
  // in the internal cause and out of the response.
  if (error?.code === 'GOOGLE_ACTIVATION_CLEANUP_FAILED') {
    return json(res, 500, { error: 'Google is active, but the previous workspace could not be closed. Retry or restart to finish cleanup.',
      code: error.code, workspaceApplied: true });
  }
  if (error?.code === 'GOOGLE_ACTIVATION_CLEANUP_REQUIRED') {
    return json(res, 500, { error: 'The saved Google authorization was not applied because a previous workspace is still open. Retry or restart to finish cleanup.',
      code: error.code, workspaceApplied: false });
  }
  if (error?.code === 'GOOGLE_ACTIVATION_RECOVERY_REQUIRED') {
    return json(res, 500, { error: 'The workspace was switched, but a background service needs recovery. Retry to finish activation.',
      code: error.code, workspaceApplied: true });
  }
  return json(res, 409, { error: 'Your saved Google authorization could not be applied. Check the connection and retry.', code: 'GOOGLE_ACTIVATION_FAILED' });
}

async function handleHttpRequest(req, res) {
  let url;
  try { url = new URL(req.url, `http://${host}:${port}`); }
  catch { return json(res, 400, { error: 'Invalid request target.' }); }
  const authorityFailure = requestAuthorityFailure(req, url);
  if (authorityFailure) {
    res.setHeader('connection', 'close');
    return json(res, authorityFailure.status, { error: authorityFailure.error });
  }
  try {
    if (url.pathname === GITHUB_WEBHOOK_PATH) {
      // The only externally POSTable route. It authenticates the raw body
      // before parsing and never shares the general JSON/origin boundary.
      if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed.', code: 'METHOD_NOT_ALLOWED' });
      if (!githubWebhooks) return json(res, 503, { error: 'GitHub webhooks are not available.', code: 'WEBHOOK_UNAVAILABLE' });
      // Await inside the surrounding try so HttpRequestError from the strict
      // headers or the bounded raw-body read reaches the 400/413/408 mapping
      // below. Returning the bare promise would bypass that catch.
      return await githubWebhooks.handle(req, res);
    }
    if (req.method === 'GET' && url.pathname.startsWith('/api/') && req.headers.origin && !canonicalOrigins.has(req.headers.origin.toLowerCase())) return json(res, 403, { error: 'Cross-origin requests are not allowed' });
    if (req.method === 'GET' && (url.pathname.startsWith('/api/') && url.pathname !== '/api/health' || url.pathname.startsWith('/documents/')) && !requireWorkspaceSession(req, res)) return;
    if (req.method === 'GET' && url.pathname === '/api/health') {
      return json(res, 200, {
        ok: true,
        processId: process.pid,
        mode: runtime.mode,
        shadow: runtime.shadow,
        revision: store.state.revision,
        schemaVersion: store.state.schemaVersion,
        mailProvider: googleDisconnectedThisRun ? 'disabled' : runtime.provider.kind,
        eventSource: googleDisconnectedThisRun ? 'disconnected' : runtime.report.eventSource,
        googleRuntimeDisabled: googleDisconnectedThisRun,
        reasoner: engine.reasoner.status ? engine.reasoner.status() : { id: 'none' }
      });
    }
    if (req.method === 'GET' && url.pathname === '/api/setup/realtime/guide') {
      res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8', 'content-disposition': 'attachment; filename="realtime-setup.md"', 'cache-control': 'no-store' });
      return res.end(fs.readFileSync(new URL(url.searchParams.get('lang') === 'en' ? './docs/REALTIME.md' : './docs/REALTIME_RELAY.zh-CN.md', import.meta.url)));
    }
    if (req.method === 'GET' && url.pathname === '/api/setup') {
      return json(res, 200, {
        ...publicSetupStatus(),
        oauth: googleOAuth.describe(),
        desktopApp: process.env.UNPROMPTED_DESKTOP_APP === '1'
      });
    }
    if (req.method === 'GET' && url.pathname === '/api/mcp') return json(res, 200, mcp.describe());
    if (req.method === 'GET' && url.pathname === '/api/connector-grants') return json(res, 200, durableRuntime?.connectorActions.describe() || { available: false, platforms: [], grants: [] });
    if (req.method === 'GET' && url.pathname === '/api/artifact-grants') return json(res, 200, durableRuntime?.artifacts.describe() || { available: false, grants: [], targets: [] });
    if (req.method === 'GET' && url.pathname === '/api/durable') return json(res, 200, durableRuntime?.describe() || { version: 'legacy-demo', available: false });
    if (req.method === 'GET' && url.pathname === '/api/situations') return json(res, 200, { situations: durableRuntime?.tasks.situations.listActive() || [], available: Boolean(durableRuntime) });
    if (req.method === 'GET' && url.pathname === '/api/standing-intents') return json(res, 200, { intents: durableRuntime?.intents.list() || [], available: Boolean(durableRuntime) });
    if (req.method === 'GET' && url.pathname === '/api/activation/metrics') return json(res, 200, durableRuntime ? durableRuntime.activationMetrics() : { available: false });
    if (req.method === 'GET' && url.pathname === '/api/model-controls/routing') {
      if (!durableRuntime || demoMode) return json(res, 409, { error: 'Open a persistent workspace to configure model routing.', code: 'DURABLE_WORKSPACE_REQUIRED' });
      return json(res, 200, { ...new ModelRoutingService(durableRuntime.database).get(), measurements:(engine.reasoner?.modelRoutingMetrics || new ModelRoutingMetrics(durableRuntime.database)).summary(), workspaceToken:new ModelControlsService(durableRuntime, localSetup).workspaceToken(), maxCallsPerRequest: engine.reasoner?.budget?.limits?.maxCallsPerRequest || 1 });
    }
    if (req.method === 'GET' && url.pathname === '/api/model-controls') {
      if (!durableRuntime || demoMode) return json(res, 409, { error: 'Open a persistent workspace to configure model budgets.', code: 'DURABLE_WORKSPACE_REQUIRED' });
      try { return json(res, 200, new ModelControlsService(durableRuntime, localSetup).describe(url.searchParams.get('taskId'))); }
      catch (error) { return json(res, error.status || 400, { error: error.message, code: error.code }); }
    }
    if (req.method === 'GET' && url.pathname === '/api/model-usage') return json(res, 200, durableRuntime ? { available: true, ...durableRuntime.usage.summary() } : { available: false });
    if (req.method === 'GET' && url.pathname === '/api/experiences') {
      if (durableRuntime) durableRuntime.experiences.refreshStaleness();
      const experiences = durableRuntime ? durableRuntime.experiences.list().map(experience => ({
        ...experience, latestTrial: durableRuntime.trials.latest(experience.id), caseSet: durableRuntime.trials.caseSetSummary(experience.id),
        authorization: durableRuntime.experiences.authorizationFor(experience), contentVersions: durableRuntime.experiences.contentVersions(experience.id, { limit: 8 })
      })) : [];
      return json(res, 200, { experiences, evaluation: durableRuntime?.trials.describe() || null, available: Boolean(durableRuntime) });
    }
    const experienceDetail = url.pathname.match(/^\/api\/experiences\/([^/]+)$/);
    if (req.method === 'GET' && experienceDetail) {
      if (!durableRuntime) return json(res, 409, { error: 'Open the persistent workspace to inspect Experience evaluations.', code: 'DURABLE_WORKSPACE_REQUIRED' });
      durableRuntime.experiences.refreshStaleness();
      const id = decodeURIComponent(experienceDetail[1]), experience = durableRuntime.experiences.get(id);
      if (!experience) return json(res, 404, { error: 'This Experience no longer exists.', code: 'EXPERIENCE_NOT_FOUND' });
      return json(res, 200, { experience: { ...experience, latestTrial: durableRuntime.trials.latest(id), caseSet: durableRuntime.trials.caseSet(id),
        authorization: durableRuntime.experiences.authorizationFor(experience), contentVersions: durableRuntime.experiences.contentVersions(id) },
        trials: durableRuntime.trials.list(id, { includeDifferences: true }), evaluation: durableRuntime.trials.describe() });
    }
    if (req.method === 'GET' && url.pathname === '/api/memory-space') {
      const options = Object.fromEntries(url.searchParams);
      return json(res, 200, durableRuntime ? await durableRuntime.memorySpace.browse(options) : demoMemorySpace(store.state, options));
    }
    const memorySpaceDetail = url.pathname.match(/^\/api\/memory-space\/([^/]+)$/);
    if (req.method === 'GET' && memorySpaceDetail) {
      const id = decodeURIComponent(memorySpaceDetail[1]);
      if (!durableRuntime) {
        const detail = demoMemoryDetail(store.state, id);
        return json(res, detail ? 200 : 404, detail || { error: 'This memory no longer exists.' });
      }
      return json(res, 200, durableRuntime.memorySpace.get(id, { depth: url.searchParams.get('depth') }));
    }
    const artifactLifecycle = url.pathname.match(/^\/api\/tasks\/([^/]+)\/artifacts$/);
    if (req.method === 'GET' && artifactLifecycle) {
      if (!durableRuntime) return json(res, 409, { error: 'Open the persistent workspace to view artifact history.', code: 'DURABLE_WORKSPACE_REQUIRED' });
      try { return json(res, 200, durableRuntime.artifactLifecycle(decodeURIComponent(artifactLifecycle[1]))); }
      catch (error) { return json(res, error.status || 500, { error: error.status ? error.message : 'Artifact history is unavailable.', code: error.code }); }
    }
    if (req.method === 'GET' && url.pathname === '/api/policies') return json(res, 200, { policies: durableRuntime?.policies.list() || [] });
    const privacyStatus = url.pathname.match(/^\/api\/privacy\/requests\/([^/]+)$/);
    if (req.method === 'GET' && privacyStatus) {
      const result = durableRuntime?.privacy.get(decodeURIComponent(privacyStatus[1]));
      return json(res, result ? 200 : 404, result || { error: 'Deletion request not found.' });
    }
    if (req.method === 'GET' && url.pathname === '/api/state') return json(res, 200, engine.publicState());
    const localDocumentRoute = url.pathname.match(/^\/api\/local-sources\/documents\/([^/]+)$/);
    if (req.method === 'GET' && localDocumentRoute) {
      if (workspaceChanging) return json(res, 409, { error: 'The workspace connection is being updated.' });
      const id = decodeURIComponent(localDocumentRoute[1]), doc = store.state.documents[id];
      const source = doc?.source;
      if (!NATIVE_SOURCE_IDS.includes(source) || source === 'apple_mail' || doc.available === false) return json(res, 404, { error: 'This local document is no longer available.' });
      const grant = localSetup.getNativeSource(source);
      const reminderId = source === 'apple_reminders' ? id.split(':document:')[1] : null;
      const known = source === 'apple_reminders' ? store.state.cursors?.[source]?.items?.[reminderId] : store.state.cursors?.[source]?.documents?.[id];
      if (!grant.scopeId || !id.startsWith(`${source}:${grant.scopeId}:`) || !known) return json(res, 404, { error: 'This local document is outside the connected scope.' });
      try {
        let content;
        if (source === 'local_files') {
          const selected = grant.roots.find(item => item.id === known.rootId);
          if (!selected || canonicalLocalRoot(selected.path) !== selected.path) throw new Error('Unavailable');
          content = readScopedText(selected.path, known.relative);
        } else if (source === 'apple_calendar' || source === 'apple_contacts') {
          const selected = grant.folders.find(item => item.folderId === known.folderId && item.accountId === known.accountId);
          if (!selected || typeof doc.content !== 'string') throw new Error('Unavailable');
          content = doc.content;
        } else if (source === 'apple_reminders') {
          const selected = grant.folders.find(item => item.folderId === known.folderId && item.accountId === known.accountId);
          if (!selected) throw new Error('Unavailable');
          const result = await nativeBridge.readReminders([selected]);
          const record = result.records?.find(item => item.id === reminderId && item.folderId === selected.folderId && item.accountId === selected.accountId);
          if (!record) throw new Error('Unavailable');
          content = `${record.title}\n${record.body || ''}`;
        } else {
          const selected = grant.folders.find(item => item.folderId === known.folderId && item.accountId === known.accountId);
          if (!selected) throw new Error('Unavailable');
          const result = await nativeBridge.readNotes([selected], {});
          const record = result.records?.find(item => item.providerId === known.providerId && item.folderId === selected.folderId && item.accountId === selected.accountId);
          if (!record || record.unavailable || typeof record.content !== 'string') throw new Error('Unavailable');
          content = record.content;
        }
        // Recheck after a native read: disconnecting while it ran revokes delivery.
        if (workspaceChanging || localSetup.getNativeSource(source).scopeId !== grant.scopeId || !runtime.connectors.some(item => item.id === source && item.live)) throw new Error('Unavailable');
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...browserSecurityHeaders, 'content-security-policy': "default-src 'none'; frame-ancestors 'none'" });
        return res.end(content);
      } catch { return json(res, 409, { error: 'The selected document could not be read. Check its current access and observe again.', code: 'LOCAL_DOCUMENT_UNAVAILABLE' }); }
    }
    if (req.method === 'GET' && url.pathname === '/api/metrics') return json(res, 200, engine.publicState().metrics);
    if (req.method === 'GET' && url.pathname === '/api/trace') {
      // One task's whole decision chain, or the most recent entries overall.
      const taskId = url.searchParams.get('taskId');
      if (taskId) return json(res, 200, engine.decisionTrace(taskId));
      return json(res, 200, { entries: (store.state.trace || []).slice(-100) });
    }
    if (req.method === 'GET' && url.pathname === '/api/runtime') {
      return json(res, 200, {
        ...runtime.report,
        simulationRunning: simulationCanStart(),
        demo: { enabled: hasGuidedSimulation() && simulationCanStart(), disposable: demoMode, startsOnConnection: hasGuidedSimulation(), ruleBased: (ruleDemoEnabled || process.env.UNPROMPTED_RULE_ONLY === 'true') && !engine.reasoner.available() },
        reasoner: engine.reasoner.status(),
        googleRuntimeDisabled: googleDisconnectedThisRun,
        scenarios: simulation.describe(),
        connectors: runtime.connectors.map(connector => connector.describe()),
        artifacts: durableRuntime?.artifacts.describe() || { available: false, targets: [], grants: [] },
        monitoring: monitoring.describe(),
        sync: sync.describe(),
        webhooks: githubWebhooks?.describe() || { provider: 'github', enabled: false, configured: false, available: false, paused: true, pending: 0, lastReceivedAt: null, lastPullAt: null, lastErrorCode: 'WEBHOOK_UNAVAILABLE' },
        ...runtime.cursors.describe()
      });
    }
    if (req.method === 'GET' && url.pathname === '/api/stream') {
      for (const [name, value] of Object.entries(browserSecurityHeaders)) res.setHeader(name, value);
      const accepted = sseHub.add(req, res, engine.publicState());
      if (accepted && hasGuidedSimulation() && simulationCanStart() && !demoStarted) {
        demoStarted = true;
        simulation.start();
      }
      return;
    }
    if (req.method === 'GET' && url.pathname === '/favicon.ico') {
      // Browsers request this automatically. Answer it so the console stays clean
      // and a real failure is not hidden behind expected noise.
      res.writeHead(204, { 'cache-control': 'public, max-age=86400' });
      return res.end();
    }
    if (req.method === 'GET' && /^\/documents\/[a-z0-9-]+$/i.test(url.pathname)) {
      const id = url.pathname.split('/')[2];
      const doc = store.state.documents[id];
      if (!doc) return json(res, 404, { error: 'Document not found' });
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...browserSecurityHeaders });
      return res.end(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(doc.title)} · simulated document</title><style>body{max-width:780px;margin:60px auto;padding:0 24px;background:#f7f7f3;color:#192528;font:16px/1.7 ui-sans-serif,system-ui}a{color:#146b66}header{font-size:12px;letter-spacing:.1em;text-transform:uppercase;color:#657878}pre{white-space:pre-wrap;font:inherit;background:white;border:1px solid #e3e6e0;border-radius:16px;padding:35px}small{color:#657878}</style><header>Local simulation · document version ${doc.version}</header><p><a href="/">← Back to Unprompted</a></p><pre>${escapeHtml(doc.content)}</pre><small>This is a locally simulated document. It is not a shared cloud document.</small></html>`);
    }
    if (req.method === 'POST') {
      const origin = req.headers.origin;
      if (origin && !canonicalOrigins.has(origin.toLowerCase())) return json(res, 403, { error: 'Cross-origin requests are not allowed' });
      if (!requireWorkspaceSession(req, res, { mutate: true })) return;
      const body = await readJsonBody(req, httpBodyLimits);
      if (workspaceChanging) return json(res, 409, { error: 'Your workspace connection is being updated. Try again shortly.', code: 'WORKSPACE_CONNECTING' });

      if (url.pathname === '/api/connectors/google/search') {
        if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !['source', 'query', 'limit', 'pageToken'].includes(key))) return json(res, 400, { error: 'Choose a valid source, search query and page.', code: 'SEARCH_FAILED' });
        const connector = googleConnector, activeEngine = engine;
        if (!connector?.live || !runtime.connectors.includes(connector)) return json(res, 409, { error: 'Connect Google before searching.', code: 'CONNECTOR_UNAVAILABLE' });
        const guard = () => {
          if (workspaceChanging || engine !== activeEngine || googleConnector !== connector || !connector.live)
            throw Object.assign(new Error('The connection changed during search.'), { code: 'AUTHORIZATION_REQUIRED', status: 403 });
          activeEngine.toolGateway.authorizeRead();
        };
        try {
          guard();
          const result = await activeEngine.toolGateway.read(signal => connector.search(body, { signal, beforeRequest: guard }));
          guard();
          return json(res, 200, result);
        } catch (error) {
          const status = [400, 401, 403, 429, 504].includes(Number(error.status)) ? Number(error.status) : 502;
          return json(res, status, { error: status === 400 ? 'Choose a valid source, search query and page.' : 'Search could not complete. Check the connection and try again.', code: status === 403 ? 'SEARCH_NOT_AUTHORIZED' : 'SEARCH_FAILED' });
        }
      }

      if (url.pathname === '/api/autonomy') {
        const grant = engine.autonomy.create(body);
        return json(res, 200, { grant, state: engine.publicState() });
      }
      const autonomyRevoke = url.pathname.match(/^\/api\/autonomy\/([^/]+)\/revoke$/);
      if (autonomyRevoke) {
        engine.autonomy.revoke(decodeURIComponent(autonomyRevoke[1]));
        return json(res, 200, { state: engine.publicState() });
      }

      const artifactUndo = url.pathname.match(/^\/api\/tasks\/([^/]+)\/artifacts\/([^/]+)\/undo$/);
      if (artifactUndo) {
        if (!durableRuntime || demoMode) return json(res, 409, { error: 'Open the persistent workspace to undo artifacts.', code: 'DURABLE_WORKSPACE_REQUIRED' });
        try {
          const artifact = await durableRuntime.artifacts.undo(decodeURIComponent(artifactUndo[1]), decodeURIComponent(artifactUndo[2]), { actor: 'user' });
          return json(res, 200, { artifact, state: engine.publicState() });
        } catch (error) { return json(res, error.status || 409, { error: error.message, code: error.code }); }
      }
      if (/^\/api\/artifact-grants(?:\/|$)/.test(url.pathname) || /^\/api\/tasks\/[^/]+\/artifacts$/.test(url.pathname)) {
        if (!durableRuntime || demoMode) return json(res, 409, { error: 'Open the persistent workspace to authorize artifact creation.', code: 'DURABLE_WORKSPACE_REQUIRED' });
        if (!body || typeof body !== 'object' || Array.isArray(body)) return json(res, 400, { error: 'Invalid artifact request.' });
        if (url.pathname === '/api/artifact-grants') {
          if (process.env.UNPROMPTED_SHADOW_MODE === 'true') return json(res, 403, { error: 'The launch environment explicitly requires read-only mode.', code: 'SHADOW_MODE' });
          if (durableRuntime) durableRuntime.suspended = true;
          try {
            await durableRuntime.whenIdle();
            await engine.whenSettled();
            const grant = await durableRuntime.artifacts.createGrant(body, { actor: 'user', confirmed: body.confirmed === true });
            localSetup.setArtifactWrites(true);
            await applyConnectedSources({ request: req, initialRead: false, reassess: false, widening: true });
            for (const task of Object.values(store.state.tasks)) durableRuntime.artifacts.schedulePrepared(task, { retryInterrupted: true });
            // The response does not wait for Gmail. Investigation starts after
            // the draft dispatch, and a later refresh cancels a stale one.
            investigateAfterGrant();
            return json(res, 200, { grant, setup: publicSetupStatus(), state: engine.publicState() });
          } finally { if (durableRuntime?.suspended) { durableRuntime.suspended = false; durableRuntime.kick(); } }
        }
        const revoke = url.pathname.match(/^\/api\/artifact-grants\/([^/]+)\/revoke$/);
        if (revoke) {
          durableRuntime.artifacts.revoke(decodeURIComponent(revoke[1]));
          return json(res, 200, { setup: publicSetupStatus(), state: engine.publicState() });
        }
        const taskArtifact = url.pathname.match(/^\/api\/tasks\/([^/]+)\/artifacts$/);
        if (taskArtifact) {
          if (Object.keys(body).some(key => !['grantId', 'title', 'body', 'reviewToken'].includes(key))) return json(res, 400, { error: 'Invalid artifact request.' });
          const { reviewToken, ...input } = body;
          const artifact = durableRuntime.artifacts.request(decodeURIComponent(taskArtifact[1]), input, { actor: 'user', reviewToken });
          return json(res, 202, { artifact, state: engine.publicState() });
        }
        return json(res, 404, { error: 'Unknown artifact operation.' });
      }

      if (/^\/api\/(memory-space|privacy|policies|instructions|experiences|executions|standing-intents|activation)(?:\/|$)/.test(url.pathname) || /^\/api\/tasks\/[^/]+\/(?:draft|resume-yield|prepared-work\/(?:accept|retry))$/.test(url.pathname) || /^\/api\/situations\/[^/]+\/probe$/.test(url.pathname)) {
        if (!durableRuntime) return json(res, 409, { error: 'Open the persistent SQLite workspace for this operation.', code: 'DURABLE_WORKSPACE_REQUIRED' });
        if (!body || typeof body !== 'object' || Array.isArray(body)) return json(res, 400, { error: 'Invalid request body.' });
        const preparedAcceptance = url.pathname.match(/^\/api\/tasks\/([^/]+)\/prepared-work\/accept$/);
        if (preparedAcceptance) { durableRuntime.acceptPreparedWork(decodeURIComponent(preparedAcceptance[1]), body); return json(res, 200, { state: engine.publicState() }); }
        const preparedRetry = url.pathname.match(/^\/api\/tasks\/([^/]+)\/prepared-work\/retry$/);
        if (preparedRetry) { const job = durableRuntime.retryPreparedWork(decodeURIComponent(preparedRetry[1]), body); return json(res, 202, { jobId: job.id, state: engine.publicState() }); }
        const situationProbe = url.pathname.match(/^\/api\/situations\/([^/]+)\/probe$/);
        if (situationProbe) {
          if (Object.keys(body).some(key => !['sourceEventId', 'scheduledAt'].includes(key))) return json(res, 400, { error: 'Invalid probe configuration.', code: 'INVALID_PROBE' });
          const job = durableRuntime.configureSituationProbe(decodeURIComponent(situationProbe[1]), body);
          return json(res, 200, { jobId: job.id, situation: durableRuntime.tasks.situations.get(decodeURIComponent(situationProbe[1])) });
        }
        if (url.pathname === '/api/standing-intents') {
          if (body.confirmed !== true) return json(res, 403, { error: 'An explicit confirmation is required.', code: 'INTENT_CONFIRMATION_REQUIRED' });
          const intent = durableRuntime.intents.create(body, { actor: 'user', confirmed: true }); engine.changed();
          return json(res, 200, { intent });
        }
        const intentEdit = url.pathname.match(/^\/api\/standing-intents\/([^/]+)$/);
        if (intentEdit) { const intent = durableRuntime.syncStandingIntent(durableRuntime.intents.update(decodeURIComponent(intentEdit[1]), body.expectedVersion, body)); engine.changed(); return json(res, 200, { intent }); }
        const intentTransition = url.pathname.match(/^\/api\/standing-intents\/([^/]+)\/(pause|resume|disable)$/);
        if (intentTransition) {
          const status = intentTransition[2] === 'resume' ? 'active' : intentTransition[2] === 'pause' ? 'paused' : 'disabled';
          const intent = durableRuntime.syncStandingIntent(durableRuntime.intents.transition(decodeURIComponent(intentTransition[1]), body.expectedVersion, status)); engine.changed();
          return json(res, 200, { intent });
        }
        if (url.pathname === '/api/activation/rsi/evaluate') return json(res, 200, durableRuntime.rsi.evaluate(body));
        if (url.pathname === '/api/activation/rsi/propose') { const proposal = durableRuntime.rsi.propose(body); engine.changed(); return json(res, 200, { proposal }); }
        const rsiOperation = url.pathname.match(/^\/api\/activation\/rsi\/([^/]+)\/(apply|rollback)$/);
        if (rsiOperation) { const proposal = durableRuntime[rsiOperation[2] === 'apply' ? 'applyRsi' : 'rollbackRsi'](decodeURIComponent(rsiOperation[1]), body.expectedVersion); engine.changed(); return json(res, 200, { proposal }); }
        if (url.pathname === '/api/activation/flags') return json(res, 200, { flags: durableRuntime.setFlags(body) });
        if (url.pathname === '/api/privacy/revoke') {
          const connector = runtime.connectors.find(item => item.id === body?.connectorId);
          if (connector) { await monitoring.realtime.disconnectSource(connector.id); connector.live = false; if (connector.auth) connector.auth.disabled = true; }
          const revocation = await durableRuntime.privacy.revokePermission({ connectorId: body.connectorId, purgeLocal: body.purgeLocal === true });
          engine.changed();
          return json(res, 200, revocation);
        }
        const resumeYield = url.pathname.match(/^\/api\/tasks\/([^/]+)\/resume-yield$/);
        if (resumeYield) {
          durableRuntime.resumeYield(decodeURIComponent(resumeYield[1]), body.expectedVersion);
          return json(res, 200, { state: engine.publicState() });
        }
        if (url.pathname === '/api/privacy/preview') {
          const preview = durableRuntime.privacy.preview(body.kind, body.id);
          return json(res, 200, { counts: preview.counts });
        }
        const retryDeletion = url.pathname.match(/^\/api\/privacy\/requests\/([^/]+)\/retry$/);
        if (retryDeletion) { const deletion = await durableRuntime.privacy.finish(decodeURIComponent(retryDeletion[1])); if (!deletion) return json(res, 404, { error: 'Deletion request not found.' }); engine.changed(); return json(res, 200, { deletion, state: engine.publicState() }); }
        if (url.pathname === '/api/privacy/forget') {
          const result = await durableRuntime.privacy.forget(body);
          return json(res, 200, { deletion: result, state: engine.publicState() });
        }
        if (url.pathname === '/api/policies') {
          const policy = durableRuntime.policies.save(body); durableRuntime.contextChanged(); engine.changed();
          return json(res, 200, { policy, state: engine.publicState() });
        }
        const policyDisable = url.pathname.match(/^\/api\/policies\/([^/]+)\/disable$/);
        if (policyDisable) { const policy = durableRuntime.policies.disable(decodeURIComponent(policyDisable[1]), body.expectedVersion); durableRuntime.contextChanged(); engine.changed(); return json(res, 200, { policy, state: engine.publicState() }); }
        if (url.pathname === '/api/experiences/policy') { const policy = durableRuntime.experiences.configurePolicy(body); engine.changed(); return json(res, 200, { policy }); }
        if (url.pathname === '/api/experiences/context-policy') return json(res, 200, { policy: durableRuntime.context.configure(body) });
        if (url.pathname === '/api/experiences/replay') return json(res, 200, await durableRuntime.replayExperiences(body));
        if (url.pathname === '/api/experiences/retrieval-policy') { const policy = durableRuntime.memory.configure(body); durableRuntime.contextChanged(); return json(res, 200, { policy }); }
        if (url.pathname === '/api/experiences/attention-policy') { const attention = store.attention.configure(body); engine.changed(); return json(res, 200, { attention }); }
        const editDraft = url.pathname.match(/^\/api\/tasks\/([^/]+)\/draft$/);
        if (editDraft) { durableRuntime.editDraft(decodeURIComponent(editDraft[1]), body); return json(res, 200, { state: engine.publicState() }); }
        const promote = url.pathname.match(/^\/api\/experiences\/([^/]+)\/promote$/);
        if (promote) { const experience = durableRuntime.experiences.promote(decodeURIComponent(promote[1]), { expectedRevision: body.expectedRevision, userRequested: true }); durableRuntime.contextChangedForExperiences([experience.id]); engine.changed(); return json(res, 200, { experience }); }
        const revalidate = url.pathname.match(/^\/api\/experiences\/([^/]+)\/revalidate$/);
        if (revalidate) { const experience = durableRuntime.experiences.revalidate(decodeURIComponent(revalidate[1]), { expectedRevision: body.expectedRevision, userRequested: true }); durableRuntime.contextChangedForExperiences([experience.id]); engine.changed(); return json(res, 200, { experience }); }
        const retire = url.pathname.match(/^\/api\/experiences\/([^/]+)\/retire$/);
        if (retire) { const experience = durableRuntime.experiences.retire(decodeURIComponent(retire[1]), body.expectedRevision); durableRuntime.contextChangedForExperiences([experience.id]); engine.changed(); return json(res, 200, { experience }); }
        const evaluate = url.pathname.match(/^\/api\/experiences\/([^/]+)\/evaluate$/);
        if (evaluate) {
          if (Object.keys(body).some(key => key !== 'expectedRevision')) return json(res, 400, { error: 'An isolated evaluation only accepts expectedRevision.', code: 'INVALID_TRIAL_REQUEST' });
          const id = decodeURIComponent(evaluate[1]);
          const trial = durableRuntime.trials.evaluate(id, { expectedRevision: body.expectedRevision });
          if (trial.state === 'passed') durableRuntime.contextChangedForExperiences([id]);
          engine.changed();
          return json(res, 200, { trial });
        }
        const cases = url.pathname.match(/^\/api\/experiences\/([^/]+)\/cases$/);
        if (cases) {
          if (Object.keys(body).some(key => !['expectedRevision', 'expectedCaseSetVersion', 'cases'].includes(key))) {
            return json(res, 400, { error: 'Saving trial scenarios accepts only expectedRevision, expectedCaseSetVersion and cases.', code: 'INVALID_CASE_SET_REQUEST' });
          }
          const id = decodeURIComponent(cases[1]);
          const caseSet = durableRuntime.trials.saveCases(id, { expectedRevision: body.expectedRevision,
            expectedCaseSetVersion: body.expectedCaseSetVersion, cases: body.cases, userRequested: true });
          durableRuntime.contextChangedForExperiences([id]); engine.changed();
          return json(res, 200, { caseSet });
        }
        const adopt = url.pathname.match(/^\/api\/experiences\/([^/]+)\/adopt$/);
        if (adopt) {
          if (Object.keys(body).some(key => key !== 'expectedRevision')) return json(res, 400, { error: 'Adoption only accepts expectedRevision.', code: 'INVALID_ADOPTION_REQUEST' });
          const experience = durableRuntime.experiences.adopt(decodeURIComponent(adopt[1]), { expectedRevision: body.expectedRevision, userRequested: true });
          durableRuntime.contextChangedForExperiences([experience.id]); engine.changed();
          return json(res, 200, { experience });
        }
        const rollback = url.pathname.match(/^\/api\/experiences\/([^/]+)\/rollback$/);
        if (rollback) {
          if (Object.keys(body).some(key => !['expectedRevision', 'targetRevision'].includes(key))) return json(res, 400, { error: 'Rollback only accepts expectedRevision and targetRevision.', code: 'INVALID_ROLLBACK_REQUEST' });
          const experience = durableRuntime.experiences.rollback(decodeURIComponent(rollback[1]), { expectedRevision: body.expectedRevision, targetRevision: body.targetRevision, userRequested: true });
          durableRuntime.contextChangedForExperiences([experience.id]); engine.changed();
          return json(res, 200, { experience });
        }
        const trial = url.pathname.match(/^\/api\/experiences\/([^/]+)\/trial$/);
        if (trial) { const result = await durableRuntime.trial(decodeURIComponent(trial[1]), body); return json(res, 200, { ...result, state: engine.publicState() }); }
        const reconcileExecution = url.pathname.match(/^\/api\/executions\/([^/]+)\/reconcile$/);
        if (reconcileExecution) { await durableRuntime.reconcileExecution(decodeURIComponent(reconcileExecution[1])); return json(res, 200, { state: engine.publicState() }); }
        if (url.pathname === '/api/instructions') { const result = await durableRuntime.ingestInstruction(body); engine.changed(); return json(res, 200, { ...result, state: engine.publicState() }); }
        if (url.pathname === '/api/memory-space') {
          const result = await durableRuntime.memorySpace.create(body); engine.changed();
          return json(res, 200, { ...result, state: engine.publicState() });
        }
        const memorySpaceMutation = url.pathname.match(/^\/api\/memory-space\/([^/]+)$/);
        if (memorySpaceMutation) {
          const result = await durableRuntime.memorySpace.update(decodeURIComponent(memorySpaceMutation[1]), body); engine.changed();
          return json(res, 200, { ...result, state: engine.publicState() });
        }
        const memorySpaceRelation = url.pathname.match(/^\/api\/memory-space\/([^/]+)\/relations$/);
        if (memorySpaceRelation) {
          const relations = durableRuntime.memorySpace.changeRelation(decodeURIComponent(memorySpaceRelation[1]), body); engine.changed();
          return json(res, 200, { relations, state: engine.publicState() });
        }
      }

      if (url.pathname === '/api/connector-grants' || /^\/api\/connector-grants\/[^/]+\/revoke$/.test(url.pathname) || /^\/api\/tasks\/[^/]+\/platform-actions$/.test(url.pathname)) {
        if (!durableRuntime || demoMode) return json(res, 409, { error: 'Open the persistent workspace to authorize platform actions.' });
        try {
          if (url.pathname === '/api/connector-grants') {
            if (process.env.UNPROMPTED_SHADOW_MODE === 'true') return json(res, 403, { error: 'The launch environment requires read-only mode.' });
            if (durableRuntime) durableRuntime.suspended = true;
            try {
              await durableRuntime.whenIdle();
              await engine.whenSettled();
              const grant = durableRuntime.connectorActions.createGrant(body, { actor: 'user' });
              localSetup.setArtifactWrites(true);
              await applyConnectedSources({ request: req, initialRead: false, reassess: false, widening: true });
              engine.investigateWithTools();
              return json(res, 200, { grant, setup: publicSetupStatus() });
            } finally { if (durableRuntime?.suspended) { durableRuntime.suspended = false; durableRuntime.kick(); } }
          }
          const revoke = url.pathname.match(/^\/api\/connector-grants\/([^/]+)\/revoke$/);
          if (revoke) { durableRuntime.connectorActions.revoke(decodeURIComponent(revoke[1])); return json(res, 200, { setup: publicSetupStatus() }); }
          const taskId = decodeURIComponent(url.pathname.split('/')[3]);
          const result = await durableRuntime.connectorActions.request(taskId, body, { actor: 'user' });
          return json(res, 200, { result, state: engine.publicState() });
        } catch (error) { return json(res, error.status || 409, { error: error.message, code: error.code || 'PLATFORM_ACTION_FAILED' }); }
      }

      const mcpOAuthRoute = url.pathname.match(/^\/api\/mcp\/oauth\/([^/]+)$/);
      if (mcpOAuthRoute) {
        if (!body || typeof body !== 'object' || Array.isArray(body)) return json(res, 400, { error: 'Invalid MCP request body.' });
        if (demoMode) return json(res, 409, { error: 'Open your persistent workspace to connect MCP services.', code: 'DISPOSABLE_DEMO' });
        if (Object.hasOwn(body, 'serverUrl')) return json(res, 400, { error: 'MCP sign-in uses the built-in service address.' });
        const id = decodeURIComponent(mcpOAuthRoute[1]);
        try {
          const oauth = body.cancel === true ? await mcpOAuth.cancel(id) : await mcpOAuth.begin(id);
          return json(res, 200, { oauth, mcp: mcp.describe(), setup: publicSetupStatus() });
        } catch (error) {
          const message = error?.code === 'MCP_OAUTH' ? error.message : 'Sign-in could not start.';
          return json(res, error?.status || 400, { error: message, code: 'MCP_OAUTH' });
        }
      }

      if (url.pathname === '/api/mcp/import' || /^\/api\/mcp\/servers\/[^/]+$/.test(url.pathname)) {
        if (!body || typeof body !== 'object' || Array.isArray(body)) return json(res, 400, { error: 'Invalid MCP request body.' });
        if (demoMode) return json(res, 409, { error: 'Open your persistent workspace to connect MCP services.', code: 'DISPOSABLE_DEMO' });
        const serverId = url.pathname === '/api/mcp/import' ? null : decodeURIComponent(url.pathname.split('/').pop());
        const previousMcp = serverId ? mcp.configs[serverId] : null;
        const result = url.pathname === '/api/mcp/import'
          ? await mcp.import(body.config, { allowDeclaredRead: body.allowDeclaredRead === true })
          : await mcp.update(serverId, body);
        const writesTouched = Array.isArray(body.writeTools) || body.enabled != null || Array.isArray(body.nonfinancialTools) || body.financialTools != null;
        if (serverId && writesTouched) {
          const widening = mcpWritesWidened(previousMcp, body);
          if (widening && process.env.UNPROMPTED_SHADOW_MODE !== 'true') localSetup.setArtifactWrites(true);
          if (widening || body.enabled === false || Array.isArray(body.writeTools) || Array.isArray(body.nonfinancialTools) || body.financialTools != null) {
            await applyConnectedSources({ request: req, initialRead: false, reassess: false, widening: widening && process.env.UNPROMPTED_SHADOW_MODE !== 'true' });
          }
        }
        engine.investigateWithTools();
        return json(res, 200, { mcp: result, setup: publicSetupStatus() });
      }

      const nativeRoute = url.pathname.match(/^\/api\/setup\/local-sources\/(local_files|apple_notes|apple_reminders|apple_calendar|apple_mail|apple_contacts)\/(select|select-path|forget|remove-scope)$/);
      if (nativeRoute) {
        const [, id, operation] = nativeRoute;
        if (demoMode) return json(res, 409, { error: 'Open your persistent workspace to connect local sources.', code: 'DISPOSABLE_DEMO' });
        if (operation === 'select-path' && id !== 'local_files') return json(res, 400, { error: 'Use the native folder picker to select local files.', code: 'NATIVE_PICKER_REQUIRED' });
        if (operation === 'select-path' && nativeBridge.platform === 'darwin') return json(res, 400, { error: 'The native folder picker does not accept caller-supplied paths.', code: 'NATIVE_PICKER_REQUIRED' });
        if (operation === 'select' && id === 'local_files' && typeof body?.path === 'string') return json(res, 400, { error: 'The native folder picker does not accept caller-supplied paths.', code: 'NATIVE_PICKER_REQUIRED' });
        if (nativeSelectionBusy || modelSetupBusy) return json(res, 409, { error: 'A source selection or model update is already open.', code: 'SOURCE_BUSY' });
        if (id !== 'local_files' && nativeBridge.platform !== 'darwin') return json(res, 400, { error: 'Calendar, Mail, Contacts, Notes, and Reminders require macOS.', code: 'UNSUPPORTED' });
        const controller = new AbortController();
        const abandon = () => { if (!res.writableFinished) controller.abort(); };
        res.once('close', abandon); nativeSelectionBusy = true;
        try {
          const saved = localSetup.getNativeSource(id);
          if (operation === 'forget') {
            localSetup.clearNativeSource(id);
            if (body?.purgeLocal === true) await monitoring.whenIdle();
            if (durableRuntime) await durableRuntime.privacy.revokePermission({ connectorId: id, purgeLocal: body?.purgeLocal === true });
          } else if (operation === 'remove-scope') {
            const key = id === 'local_files' ? 'roots' : 'folders';
            const index = typeof body?.id === 'string' ? saved[key].findIndex(item => publicScopeId(item) === body.id) : body?.index;
            if (!Number.isInteger(index) || index < 0 || index >= saved[key].length) return json(res, 400, { error: 'This folder is no longer connected. Refresh and select a current folder.' });
            saved[key].splice(index, 1);
            if (saved[key].length) localSetup.saveNativeSource(id, saved); else localSetup.clearNativeSource(id);
          } else {
            let selection;
            if (id === 'local_files') {
              const paths = operation === 'select-path' ? [body?.path] : (await nativeBridge.chooseFiles({ locale: body?.locale, signal: controller.signal })).paths;
              if (!Array.isArray(paths) || !paths.length || paths.length > 10) return json(res, 400, { error: 'Select up to 10 specific local folders.' });
              let roots;
              try { roots = mergeLocalRoots(saved.roots, paths, randomUUID); }
              catch { return json(res, 400, { error: 'Select up to 10 accessible folders using their absolute paths.', code: 'FOLDER_UNAVAILABLE' }); }
              selection = { ...saved, scopeId: saved.scopeId || randomUUID(), roots };
            } else {
              const chooser = { apple_reminders: 'chooseReminders', apple_calendar: 'chooseCalendar', apple_mail: 'chooseMail', apple_contacts: 'chooseContacts', apple_notes: 'chooseNotes' }[id];
              const picked = await nativeBridge[chooser]({ locale: body?.locale, signal: controller.signal });
              if (!Array.isArray(picked.folders) || !picked.folders.length) throw new NativeAccessError('NO_FOLDERS');
              const folders = [...saved.folders];
              for (const folder of picked.folders) if (!folders.some(item => item.folderId === folder.folderId && item.accountId === folder.accountId)) folders.push({ accountId: folder.accountId, folderId: folder.folderId, label: folder.label, accountLabel: folder.accountLabel, ...(folder.accountEmail ? { accountEmail: folder.accountEmail } : {}) });
              if (folders.length > 20) return json(res, 400, { error: 'Select up to 20 calendars, mailboxes, contact groups, lists, or Notes folders.' });
              selection = { ...saved, scopeId: saved.scopeId || randomUUID(), folders };
            }
            if (controller.signal.aborted) return;
            if (workspaceChanging || modelSetupBusy) return json(res, 409, { error: 'The workspace changed while the picker was open. Select the folder again.', code: 'WORKSPACE_CONNECTING' });
            localSetup.saveNativeSource(id, selection);
            // Choosing the source again ends an earlier revocation.
            if (durableRuntime?.privacy.permissionRevoked(id)) durableRuntime.privacy.restorePermission(id);
          }
          await applyConnectedSources({ request: req, initialRead: operation === 'select', observe: operation === 'select' ? body?.observe !== false : localSetup.get().monitoring.enabled });
          return json(res, 200, { setup: publicSetupStatus(), state: engine.publicState() });
        } catch (error) {
          if (controller.signal.aborted) return;
          if (error instanceof NativeAccessError) return json(res, error.code === 'CANCELLED' ? 200 : 400, { cancelled: error.code === 'CANCELLED', error: error.code === 'CANCELLED' ? undefined : error.message, code: error.code, setup: publicSetupStatus() });
          return json(res, 500, { error: 'The local source could not be applied. Check its connection and retry.', code: 'LOCAL_SOURCE_FAILED' });
        } finally { nativeSelectionBusy = false; res.off('close', abandon); }
      }

      const connectionRoute = url.pathname.match(/^\/api\/setup\/connections\/(github|microsoft|slack|notion|todoist)\/(authorize|cancel|activate|forget)$/);
      if (connectionRoute) {
        const [, id, operation] = connectionRoute;
        const oauth = id === 'todoist' ? { cancel() {} } : connectionOAuth(id);
        if (demoMode) return json(res, 409, { error: 'Open your persistent workspace with npm start to connect accounts.', code: 'DISPOSABLE_DEMO' });
        if (operation === 'authorize') {
          try {
            if (id === 'todoist') {
              const account = await todoistIdentity(body?.token);
              localSetup.saveConnectionAuthorization(id, { accessToken: body.token, account, scopes: [] });
              await applyConnectedSources({ request: req, initialRead: true, observe: body?.observe !== false, refreshSource: id });
              return json(res, 200, { setup: publicSetupStatus(), state: engine.publicState(), oauth: { phase: 'connected' } });
            }
            const started = id === 'microsoft' || connectionProvider(id).flow === 'code'
              ? await oauth.start(id, { clientId: body?.clientId, clientSecret: body?.clientSecret, channels: body?.channels === true, drafts: body?.drafts === true, scopes: body?.scopes || [], observe: body?.observe !== false })
              : await deviceOAuth.start(id, { clientId: body?.clientId, observe: body?.observe !== false, drafts: body?.drafts === true, scopes: body?.scopes || [] });
            return json(res, 200, { oauth: started });
          }
          catch (error) { return json(res, 400, { error: error.message, code: 'AUTH_START_FAILED' }); }
        }
        if (operation === 'cancel') { oauth.cancel(id); return json(res, 200, { setup: publicSetupStatus() }); }
        if (operation === 'forget') {
          const captured = localSetup.getConnection(id);
          oauth.cancel(id);
          const connector = runtime.connectors.find(connector => connector.id === id);
          if (connector) { await monitoring.realtime.disconnectSource(connector.id); connector.live = false; if (connector.auth) connector.auth.disabled = true; }
          if (connector) monitoring.realtime.subscriptions.forgetCredentials(connector);
          realtimeSettings.forgetProvider(id);
          localSetup.clearConnection(id);
          if (id === 'notion' && captured.broker) bestEffortBrokerRevoke(captured);
          if (body?.purgeLocal === true) await monitoring.whenIdle();
          if (durableRuntime) await durableRuntime.privacy.revokePermission({ connectorId: id, purgeLocal: body?.purgeLocal === true });
          await applyConnectedSources({ request: req, disconnected: id, initialRead: false });
          return json(res, 200, { setup: publicSetupStatus(), state: engine.publicState() });
        }
        if (!localSetup.getConnection(id).accessToken) return json(res, 409, { error: 'Authorize this account first.' });
        await applyConnectedSources({ request: req, observe: body?.observe !== false });
        return json(res, 200, { setup: publicSetupStatus(), state: engine.publicState() });
      }

      if (/^\/api\/model-controls\/(token-limit|money-limit|price-profile|routing)$/.test(url.pathname)) {
        if (!durableRuntime || demoMode) return json(res, 409, { error: 'Open a persistent workspace to configure model budgets.', code: 'DURABLE_WORKSPACE_REQUIRED' });
        try {
          const controls = new ModelControlsService(durableRuntime, localSetup);
          if (req.headers['x-unprompted-model-workspace'] && req.headers['x-unprompted-model-workspace'] !== controls.workspaceToken()) return json(res, 409, { error: 'The workspace changed. Reload model controls before saving.', code: 'MODEL_CONTROLS_WORKSPACE_CHANGED' });
          const operation = url.pathname.split('/').at(-1);
          if (operation === 'routing') {
            const routingService = new ModelRoutingService(durableRuntime.database), previous = routingService.get();
            if (body?.config && engine.reasoner?.runtime) return json(res, 409, { error: 'Stage routing requires the standard model harness. Switch from Pi before enabling a group.', code: 'MODEL_ROUTING_UNSUPPORTED_HARNESS' });
            const routing = routingService.configure(body);
            if (engine.reasoner?.budget?.limits) applyModelRequestLimit(engine.reasoner, routing);
            if (routing.version !== previous.version) { durableRuntime.modelChanged(); engine.changed(); }
            return json(res, 200, { ...routing, maxCallsPerRequest: engine.reasoner?.budget?.limits?.maxCallsPerRequest || 1 });
          }
          return json(res, 200, operation === 'token-limit' ? { controls: controls.configureToken(body) }
            : operation === 'money-limit' ? { controls: controls.configureMoney(body) } : controls.configureProfile(body));
        } catch (error) { return json(res, error.status || 400, { error: error.message, code: error.code, ...(error.currentProfile ? { currentProfile: error.currentProfile } : {}) }); }
      }

      if (url.pathname === '/api/setup/model') {
        if (demoMode) return json(res, 409, { error: 'Start your persistent workspace with npm start before connecting a model.', code: 'DISPOSABLE_DEMO' });
        if (modelSetupBusy || engine.pendingReasoning.size || engine.pendingDiscovery.size) return json(res, 409, { error: 'Model reasoning is running. Wait for it to finish before changing the connection.', code: 'MODEL_BUSY' });
        if (process.env.UNPROMPTED_MODEL_BASE_URL || process.env.UNPROMPTED_MODEL_NAME) return json(res, 409, { error: 'The model is configured by the launch environment. Update those settings and restart, or remove them to use the interface.', code: 'MODEL_ENV_CONFIGURED' });
        modelSetupBusy = true;
        try {
          const settings = normalizeModelSettings(body, localSetup.get().model);
          const checked = await validateModelSettings(settings, { budgetEnv: process.env, tokenBudget: durableRuntime?.tokenBudget,
            accountingContext: durableRuntime?.modelAccountingContext() || { scope: 'workspace' } });
          if (engine.pendingReasoning.size || engine.pendingDiscovery.size) throw new ModelSetupError('MODEL_BUSY', 'Model reasoning started during the check. Wait for it to finish and try again.', 409);
          localSetup.saveModel(settings, checked.validation);
          engine.replaceReasoner(checked.reasoner);
          if (runSimulation && !runtime.live && !stateHoldsRealEvents) {
            runtime.shadow = false; runtime.policy.shadow = false; runtime.report.shadow = false;
            runtime.report.note = 'Model-connected sample workspace. Context and delivery are simulated; no real external writes are enabled.';
            store.mutateIfChanged(state => { state.runtime = { ...runtime.report, dateLocale: dateLocale || null }; });
          }
          if (simulationCanStart() && !demoStarted && !runtime.live) { demoStarted = true; simulation.start(); }
          return json(res, 200, { ok: true, setup: publicSetupStatus(), state: engine.publicState() });
        } catch (error) {
          if (['MODEL_ROUTING_UNSUPPORTED_HARNESS','TOKEN_BUDGET_UNSUPPORTED_HARNESS','MONEY_BUDGET_UNSUPPORTED_HARNESS'].includes(error?.code)) return json(res, error.status || 409, { error:error.message, code:error.code });
          if (typeof error?.code === 'string' && /^(TOKEN_|MONEY_)/.test(error.code)) return json(res, error.code.endsWith('BUDGET_EXHAUSTED') ? 429 : error.status || 409, { error: error.code === 'MONEY_PROFILE_REQUIRED' ? 'Confirm complete prices for this connection before testing it, or change the money budget.' : 'The model check is waiting for available model budget or current admission settings.', code: error.code });
          if (error instanceof ModelSetupError) return json(res, error.status, { error: error.message, code: error.code });
          return json(res, 500, { error: 'The model settings could not be fully applied. Reload to check the current connection before retrying.', code: 'MODEL_SAVE_FAILED' });
        } finally { modelSetupBusy = false; }
      }
      if (url.pathname === '/api/setup/model/forget') {
        if (modelSetupBusy || engine.pendingReasoning.size || engine.pendingDiscovery.size) return json(res, 409, { error: 'Wait for current model reasoning to finish before disconnecting.', code: 'MODEL_BUSY' });
        if (process.env.UNPROMPTED_MODEL_BASE_URL || process.env.UNPROMPTED_MODEL_NAME) return json(res, 409, { error: 'Remove the model configuration from the launch environment to disconnect it.', code: 'MODEL_ENV_CONFIGURED' });
        localSetup.clearModel();
        const disconnected = createReasoner({});
        disconnected.preferModelInterpretation = !ruleDemoEnabled && process.env.UNPROMPTED_RULE_ONLY !== 'true';
        engine.replaceReasoner(disconnected);
        if (!ruleDemoEnabled) { simulation.stop(); demoStarted = false; }
        return json(res, 200, { setup: publicSetupStatus(), state: engine.publicState() });
      }

      if (url.pathname === '/api/setup/monitoring') {
        const state = await monitoring.setSettings({ enabled: body?.enabled, intervalMs: body?.intervalMs });
        // An explicit resume also releases durable receipts retained while
        // observation was paused. An explicit pause never pulls.
        githubWebhooks?.refresh();
        return json(res, 200, { monitoring: state });
      }
      if (url.pathname === '/api/setup/realtime/connect' || url.pathname === '/api/setup/realtime/slack' || url.pathname === '/api/setup/realtime/disconnect' || url.pathname === '/api/setup/realtime/provider' || url.pathname === '/api/setup/realtime/verification') {
        if (demoMode) return json(res, 409, { error: 'Use the persistent workspace to save this connection.', code: 'REALTIME_DEMO' });
        try {
          if (url.pathname.endsWith('/verification')) {
            const record = monitoring.realtime.subscriptions.records().find(r => r.kind === 'notion' && r.route === body?.route && realtimeSettings.accounts().some(a => a.connector === 'notion' && a.binding === r.binding));
            if (!record) return json(res, 404, { code: 'REALTIME_NO_MATCH' });
            const relay = readRealtimeOptions(localSetup.directory).relayConfig;
            if (!relay) return json(res, 409, { code: 'REALTIME_NO_MATCH' });
            const response = await relayFetch(new URL('/v1/verification/' + record.route, relay.url), { headers: { authorization: `Bearer ${relay.managementToken || relay.token}` }, signal: AbortSignal.timeout(8000) });
            if (!response.ok) return json(res, 409, { code: 'REALTIME_NO_VERIFICATION' });
            return json(res, 200, await response.json());
          }
          if (url.pathname.endsWith('/provider')) {
            if (body?.enabled === false) await monitoring.realtime.disconnectSource(body.connector);
            realtimeSettings.configureProvider(body);
          } else if (url.pathname.endsWith('/disconnect')) {
            for (const connector of runtime.connectors) await monitoring.realtime.disconnectSource(connector.id);
            realtimeSettings.disconnect(body?.kind);
          }
          else if (url.pathname.endsWith('/slack')) await realtimeSettings.connectSlack(body);
          else await realtimeSettings.connectRelay(body);
          await monitoring.setSettings(url.pathname.endsWith('/disconnect') ? {} : { enabled: true });
          return json(res, 200, { realtime: realtimeSettings.describe(), setup: publicSetupStatus() });
        } catch (error) { return json(res, error.status || 500, { error: 'Realtime configuration could not be saved.', code: error.code || 'REALTIME_SAVE_FAILED' }); }
      }
      if (url.pathname === '/api/setup/google/client') {
        if (process.env.GOOGLE_REFRESH_TOKEN) return json(res, 409, { error: 'The launch environment controls this Google connection.', code: 'GOOGLE_ENV_CONFIGURED' });
        googleOAuth.cancel();
        const client = localSetup.saveDesktopClientJson(body?.clientJson);
        return json(res, 200, { setup: publicSetupStatus(), saved: Boolean(client.google.clientId) });
      }
      if (url.pathname === '/api/setup/google/authorize') {
        if (process.env.GOOGLE_REFRESH_TOKEN) return json(res, 409, { error: 'The launch environment controls this Google connection.', code: 'GOOGLE_ENV_CONFIGURED' });
        if (demoMode) return json(res, 409, { error: 'Start your persistent workspace with npm start to connect your account.', code: 'DISPOSABLE_DEMO' });
        const result = await googleOAuth.start({ scopes: body?.scopes, observe: body?.observe !== false,
          allowExternalWrites: body?.allowExternalWrites === true, locale: body?.locale, returnUrl: `http://${host}:${port}/` });
        return json(res, 200, { ...result, oauth: googleOAuth.describe() });
      }
      if (url.pathname === '/api/setup/google/cancel') {
        googleOAuth.cancel();
        return json(res, 200, { oauth: googleOAuth.describe(), setup: publicSetupStatus() });
      }
      if (url.pathname === '/api/setup/google/activate') {
        try { await activateGoogleWorkspace({ observe: body?.observe !== false, request: req }); }
        catch (error) { return googleActivationFailure(res, error); }
        return json(res, 200, { setup: publicSetupStatus(), state: engine.publicState() });
      }
      if (url.pathname === '/api/setup/google/permissions') {
        if (process.env.GOOGLE_REFRESH_TOKEN) return json(res, 409, { error: 'The launch environment controls this Google connection.', code: 'GOOGLE_ENV_CONFIGURED' });
        const result = localSetup.setExternalWrites(body?.allowExternalWrites);
        try { await activateGoogleWorkspace({ request: req }); }
        catch (error) { return googleActivationFailure(res, error); }
        return json(res, 200, { setup: publicSetupStatus(), allowExternalWrites: result.permissions.allowExternalWrites, restartRequired: false });
      }
      if (url.pathname === '/api/setup/google/validate') {
        if (googleDisconnectedThisRun) return json(res, 409, { error: 'Google is disconnected. Reconnect before validating the account.' });
        const credentials = process.env.GOOGLE_REFRESH_TOKEN ? { clientId: runtimeEnv.GOOGLE_CLIENT_ID,
          clientSecret: runtimeEnv.GOOGLE_CLIENT_SECRET, refreshToken: runtimeEnv.GOOGLE_REFRESH_TOKEN,
          accountEmail: runtimeEnv.GOOGLE_ACCOUNT_EMAIL } : localSetup.get().google;
        if (!credentials.clientId || !credentials.clientSecret || !credentials.refreshToken) {
          return json(res, 409, { error: 'Complete Google Desktop OAuth authorization first.' });
        }
        try {
          const auth = new GoogleAuth({
            clientId: credentials.clientId,
            clientSecret: credentials.clientSecret,
            refreshToken: credentials.refreshToken,
            timeoutMs: 15000
          });
          await auth.accessToken();
          if (process.env.GOOGLE_REFRESH_TOKEN) googleValidationThisRun = { status: 'validated', error: null };
          else localSetup.setGoogleValidation({ ok: true });
          return json(res, 200, { ok: true, accountEmail: credentials.accountEmail || null, status: runtime.live ? 'Google token refresh succeeded. Workspace data has not been synced by this check.' : 'Google token refresh succeeded. Apply the saved connection to activate your workspace.' });
        } catch {
          if (process.env.GOOGLE_REFRESH_TOKEN) googleValidationThisRun = { status: 'failed', error: 'Google authorization could not be validated. Reauthorize the account and try again.' };
          else localSetup.setGoogleValidation({ ok: false, error: 'Google authorization could not be validated. Reauthorize the account and try again.' });
          return json(res, 400, { error: 'Google could not validate this authorization. Reauthorize the account and try again.' });
        }
      }
      if (url.pathname === '/api/setup/google/forget') {
        const purgeLocal = body?.purgeLocal === true;
        const previousObservation = localSetup.get().monitoring.enabled;
        googleOAuth.cancel();
        await monitoring.realtime.disconnectSource('google');
        realtimeSettings.forgetProvider('google');
        localSetup.clearGoogle({ keepClient: true });
        localSetup.clearRestartRequired();
        await monitoring.setSettings({ enabled: false });
        monitoring.stop();
        disconnectGoogleForThisRun();
        if (purgeLocal) await monitoring.whenIdle();
        if (durableRuntime) await durableRuntime.privacy.revokePermission({ connectorId: 'google', purgeLocal });
        // A clear waits for the sync that was already running, deletes what it wrote,
        // then waits once more so that sync cannot append after the deletion.
        await monitoring.whenIdle();
        if (runtime.connectors.some(connector => connector.id !== 'google' && connector.live)) await applyConnectedSources({ request: req, observe: previousObservation });
        return json(res, 200, { setup: publicSetupStatus(), restartRequired: false, runtimeDisabled: true });
      }
      if (url.pathname === '/api/setup/restart') {
        if (process.env.UNPROMPTED_DESKTOP_APP !== '1') return json(res, 409, { error: 'Restart the local service with the same state file to apply saved Google credentials.' });
        json(res, 200, { restarting: true });
        setTimeout(() => { void shutdown(75); }, 100);
        return;
      }

      if (url.pathname === '/api/connectors/sync') {
        if (googleDisconnectedThisRun && !runtime.connectors.some(connector => connector.live)) return json(res, 409, { error: 'Connect an account before checking for changes.' });
        return json(res, 200, await monitoring.runNow());
      }
      if (url.pathname === '/api/reasoning/retry') {
        if (body?.taskId != null && (typeof body.taskId !== 'string' || !store.state.tasks[body.taskId])) return json(res, 400, { error: 'Unknown task' });
        engine.retryPendingReasoning(body?.taskId || null, { dueOnly: false });
        return json(res, 200, { state: engine.publicState() });
      }
      if (url.pathname === '/api/simulation/events') {
        if (!runSimulation) return json(res, 409, { error: simulationDisabledReason });
        return json(res, 200, engine.ingest({ ...body, source: 'simulated', connectorId: 'simulated' }));
      }
      if (url.pathname === '/api/demo/restart') {
        if (!runSimulation) return json(res, 409, { error: simulationDisabledReason });
        const scenario = simulation.reset(body?.scenario || null);
        if (seedDemoMemories(store, { count: demoMemoryCount, demo: demoMode })) engine.changed();
        return json(res, 200, { scenario, state: engine.publicState() });
      }
      // Calibration records what the user stated, or corrects the system's
      // understanding of it. Both are explicit user actions.
      if (url.pathname === '/api/calibrations') {
        const { key, kind, value, scope, instruction } = body || {};
        if (!key || value == null) return json(res, 400, { error: 'A calibration requires a key and a value' });
        const entry = instruction === 'correct'
          ? engine.correctCalibration({ key, kind, value, scope })
          : engine.recordCalibration({ key, kind, value, scope });
        return json(res, 200, { calibration: entry, state: engine.publicState() });
      }
      const clarificationRoute = url.pathname.match(/^\/api\/clarifications\/([^/]+)\/answer$/);
      if (clarificationRoute) {
        const value = body?.value;
        if (value == null) return json(res, 400, { error: 'An answer requires a value' });
        const entry = engine.answerClarification(decodeURIComponent(clarificationRoute[1]), value);
        return json(res, 200, { calibration: entry, state: engine.publicState() });
      }
      // Accepting an opportunity records a decision only; it never
      // starts a project or commits a resource.
      const opportunityRoute = url.pathname.match(/^\/api\/opportunities\/([^/]+)\/(accept|dismiss)$/);
      if (opportunityRoute) {
        const id = decodeURIComponent(opportunityRoute[1]);
        const opportunity = opportunityRoute[2] === 'accept'
          ? engine.acceptOpportunity(id)
          : engine.dismissOpportunity(id, body?.note || null);
        return json(res, 200, { opportunity, state: engine.publicState() });
      }
      if (url.pathname === '/api/notifications/read') {
        const marked = engine.markNotificationsRead(body?.ids || null);
        return json(res, 200, { marked, state: engine.publicState() });
      }
      const taskControlRoute = url.pathname.match(/^\/api\/tasks\/([^/]+)\/(pause|resume|direction|undo-direction)$/);
      if (taskControlRoute) {
        const id = decodeURIComponent(taskControlRoute[1]), operation = taskControlRoute[2];
        const result = operation === 'pause' || operation === 'resume'
          ? engine.setTaskPaused(id, operation === 'pause')
          : operation === 'direction' ? engine.directTask(id, body) : engine.undoTaskDirection(id, body?.id);
        return json(res, 200, { result, state: engine.publicState() });
      }
      const memoryRoute = url.pathname.match(/^\/api\/memories\/([^/]+)$/);
      if (memoryRoute) return json(res, 200, { memory: engine.updateTaskMemory(decodeURIComponent(memoryRoute[1]), body), state: engine.publicState() });
      const feedbackRoute = url.pathname.match(/^\/api\/tasks\/([^/]+)\/feedback$/);
      if (feedbackRoute) {
        const taskId = decodeURIComponent(feedbackRoute[1]);
        const corrections = ['not_mine', 'duplicate', 'already_handled', 'wrong_association'];
        if (corrections.includes(body?.label)) {
          const feedback = engine.recordTaskFeedback(taskId, {
            label: body.label,
            scope: body.scope,
            relatedTaskId: body.relatedTaskId,
            reason: body.reason
          });
          return json(res, 200, { feedback, task: store.state.tasks[taskId], state: engine.publicState() });
        }
        const task = engine.labelDiscovery(taskId, { label: body?.label, reason: body?.reason });
        return json(res, 200, { task, state: engine.publicState() });
      }
      const feedbackUndoRoute = url.pathname.match(/^\/api\/feedback\/([^/]+)\/undo$/);
      if (feedbackUndoRoute) {
        const feedback = engine.undoTaskFeedback(decodeURIComponent(feedbackUndoRoute[1]));
        return json(res, 200, { feedback, state: engine.publicState() });
      }
      const waitRoute = url.pathname.match(/^\/api\/tasks\/([^/]+)\/wait$/);
      if (waitRoute) {
        const wait = engine.waitForTask(decodeURIComponent(waitRoute[1]), body);
        return json(res, 200, { wait, state: engine.publicState() });
      }
      const patchPrepareRoute = url.pathname.match(/^\/api\/tasks\/([^/]+)\/patch\/prepare$/);
      if (patchPrepareRoute) {
        const patch = await engine.prepareDocumentPatch(decodeURIComponent(patchPrepareRoute[1]), body);
        return json(res, 200, { patch, state: engine.publicState() });
      }
      const patchApplyRoute = url.pathname.match(/^\/api\/tasks\/([^/]+)\/patch\/apply$/);
      if (patchApplyRoute) {
        const result = await engine.applyDocumentPatch(decodeURIComponent(patchApplyRoute[1]), body);
        return json(res, 200, { ...result, state: engine.publicState() });
      }
      const dependencyRoute = url.pathname.match(/^\/api\/dependencies\/([^/]+)\/resolve$/);
      if (dependencyRoute) {
        const dependency = engine.resolveDependency(decodeURIComponent(dependencyRoute[1]), body);
        return json(res, 200, { dependency, state: engine.publicState() });
      }
      if (url.pathname === '/api/misses') {
        const miss = engine.recordMiss({ note: body?.note, sourceHint: body?.sourceHint });
        return json(res, 200, { miss, state: engine.publicState() });
      }
      const route = url.pathname.match(/^\/api\/tasks\/([^/]+)\/(approve|reject|reconcile|retry|attest|cancel|reopen)$/);
      if (route) {
        const id = decodeURIComponent(route[1]);
        const operation = route[2];
        // The engine re-checks the permission policy on every one of these paths,
        // so a direct API call cannot bypass the approval boundary.
        if (operation === 'approve') return json(res, 200, await engine.approve(id,
          Object.hasOwn(body || {}, 'reviewToken') ? { reviewToken: body.reviewToken } : {}));
        if (operation === 'reject') return json(res, 200, engine.reject(id));
        if (operation === 'reconcile') return json(res, 200, await engine.reconcile(id));
        if (operation === 'retry') return json(res, 200, await engine.retry(id));
        if (operation === 'attest') return json(res, 200, engine.attestAbsent(id));
        if (operation === 'cancel') return json(res, 200, engine.cancel(id));
        if (operation === 'reopen') return json(res, 200, engine.reopen(id));
      }
      return json(res, 404, { error: 'Endpoint not found' });
    }
    if (req.method === 'GET' && (url.pathname === '/' || ['/calm-controls.js', '/calm-controls-model.js', '/observation-panel.js', '/app.js', '/realtime-panel.js', '/realtime-panel.css', '/model-controls.js', '/source-health.js', '/i18n.js', '/ux-state.js', '/dom-state.js', '/interactions.js', '/workspace.js', '/workspace-model.js', '/memory-space.js', '/memory-space-model.js', '/appearance.js', '/appearance-model.js', '/mcp.js', '/durable.js', '/artifacts.js', '/source-offers.js', '/styles.css', '/interactions.css', '/workspace.css', '/mcp.css', '/durable.css', '/redesign.css', '/workbench.css', '/page-focus.css', '/design-system.css', '/page-focus.js', '/calm-ui.js', '/memory-space.css', '/select-menu.js', '/marks/gmail.svg', '/marks/github.svg', '/marks/slack.svg', '/marks/notion.svg'].includes(url.pathname))) {
      if (url.pathname === '/') {
        const bootstrapValues = url.searchParams.getAll('bootstrap');
        if (bootstrapValues.length > 1) return json(res, 400, { error: 'The local bootstrap capability is ambiguous.' });
        const capability = bootstrapValues[0] || null;
        const session = workspaceSessions.bootstrap(req, res, { capability });
        if (!session) return json(res, 401, { error: 'A trusted local bootstrap is required.' });
        if (capability) {
          res.writeHead(303, { location: '/', 'cache-control': 'no-store', ...browserSecurityHeaders });
          return res.end();
        }
      }
      const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
      const type = file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : file.endsWith('.svg') ? 'image/svg+xml' : 'text/html';
      res.writeHead(200, { 'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...browserSecurityHeaders });
      const stream = fs.createReadStream(path.join(root, 'public', file));
      stream.once('error', () => { if (!res.destroyed) res.destroy(); });
      res.once('close', () => stream.destroy());
      return stream.pipe(res);
    }
    return json(res, 404, { error: 'Not found' });
  } catch (error) {
    if (res.destroyed || res.writableEnded) return;
    if (error instanceof HttpRequestError) {
      if (error.closeConnection) {
        res.setHeader('connection', 'close');
        res.once('finish', () => {
          if (!req.socket?.destroyed) req.socket?.destroy();
        });
      }
      return json(res, error.status, { error: error.message });
    }
    if (res.headersSent) {
      res.destroy();
      return;
    }
    if (error instanceof PermissionDeniedError) return json(res, 403, { error: error.message });
    if (error.code && Number.isInteger(error.status)) return json(res, error.status, { error: error.message, code: error.code });
    if (['MEMORY_CHANGED', 'MEMORY_SUPERSEDED', 'INVALID_MEMORY_OPERATION', 'INVALID_RELATION'].includes(error.code)) return json(res, 409, { error: error.message, code: error.code });
    if (error.code === 'MCP_ERROR') return json(res, error.status || 400, { error: error.message, code: error.code });
    if (error.code === 'REVIEW_CHANGED') return json(res, 409, { error: error.message, code: error.code });
    const status = error instanceof SyntaxError || /Invalid|Incomplete|requires|ready|waiting|closed|changed|no longer current|approval|document|provider|Expected|large|confirmed|event|Unknown task|clarification|opportunity|pre-authoris|pre_authoris/i.test(error.message) ? 400 : 500;
    console.error('Request failed:', error.message);
    return json(res, status, { error: error.message });
  }
}

// A stall must reach the user without a new event, so attention is swept
// on a timer. The sweep is read-only until a stall is actually due, so this is
// cheap; it runs regardless of connector configuration.
const sweepInterval = httpLimit('UNPROMPTED_ATTENTION_SWEEP_MS', 60_000, 15_000, 86_400_000);
const sweepTimer = setInterval(() => {
  if (workspaceChanging) return;
  try {
    engine.retryPendingReasoning(null, { dueOnly: true });
    engine.sweepAttention();
    engine.autonomy.schedule();
  } catch (error) { console.error('Work maintenance failed:', error.message); }
}, sweepInterval);

server.listen(port, host, async () => {
  await engine.whenSettled();
  if (shutdownPromise) return;
  console.log(`Unprompted listening at http://${host}:${port} (mode: ${runtime.mode}, mail provider: ${runtime.provider.kind})`);
  if (!configuredBootstrapToken) console.log(`Open ${bootstrapUrl}`);
  console.log(runtime.report.note);
  if (!demoMode) void mcp.start().then(() => { if (!shutdownPromise) engine.investigateWithTools(); }).catch(() => console.error('MCP connections could not start. Review Connections.'));
  if (runtime.report.pendingConfiguration.length) console.log(`Missing configuration: ${runtime.report.pendingConfiguration.join(', ')}`);
  if (simulationCanStart() && !hasGuidedSimulation()) simulation.start();
  void monitoring.start().catch(() => console.error('Automatic observation could not start. Review local setup status.'));
});

function shutdown(exitCode = 0) {
  shutdownPromise ||= shutdownWorkspace({ simulation, monitoring, githubWebhooks, sseHub,
    googleOAuth, deviceOAuth, codeOAuth, microsoftOAuth, mcpOAuth, sweepTimer,
    beginShutdown: () => { githubWebhooks = null; workspaceChanging = true; },
    mcp, durableRuntime, server, activeHttpHandlers, engine, closeRetiredWorkspaceStores, store }, exitCode);
  return shutdownPromise;
}
installShutdownSignals(shutdown);

// Fail with an actionable message instead of a stack trace.
server.on('error', error => {
  if (error.code === 'EADDRINUSE') {
    console.error(`Port ${port} is already in use. Another Unprompted instance may be running, or another program owns the port.`);
    console.error('One instance per state file is supported. Stop the other process, or start this one with a different PORT and UNPROMPTED_STATE_FILE, e.g. PORT=4174 UNPROMPTED_STATE_FILE=./data/state-4174.json node server.js');
  } else {
    console.error(`Server error: ${error.message}`);
  }
  process.exit(1);
});
