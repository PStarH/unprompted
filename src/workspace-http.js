import fs from 'node:fs';
import path from 'node:path';

const WORKSPACE_ASSETS = new Set([
  '/activity-record.js', '/calm-controls.js', '/calm-controls-model.js', '/observation-panel.js', '/app.js',
  '/realtime-panel.js', '/realtime-panel.css', '/model-controls.js', '/source-health.js', '/i18n.js',
  '/ux-state.js', '/dom-state.js', '/interactions.js', '/workspace.js', '/workspace-model.js',
  '/memory-space.js', '/memory-space-model.js', '/appearance.js', '/appearance-model.js', '/mcp.js',
  '/durable.js', '/artifacts.js', '/source-offers.js', '/styles.css', '/interactions.css', '/workspace.css',
  '/mcp.css', '/durable.css', '/redesign.css', '/workbench.css', '/page-focus.css', '/design-system.css',
  '/page-focus.js', '/calm-ui.js', '/memory-space.css', '/select-menu.js', '/request-headers.js', '/marks/gmail.svg',
  '/marks/github.svg', '/marks/slack.svg', '/marks/notion.svg'
]);

export const browserSecurityHeaders = {
  'content-security-policy': "frame-ancestors 'none'; object-src 'none'; base-uri 'self'",
  'x-frame-options': 'DENY'
};
export const json = (res, status, value) => {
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

export function createWorkspaceHttpBoundary({ host, port, publicDirectory, workspaceSessions }) {
  const canonicalHostnames = new Set([host, 'localhost']);
  const canonicalAuthorities = new Set([...canonicalHostnames].map(hostname => `${hostname}:${port}`));
  const canonicalOrigins = new Set([...canonicalHostnames].flatMap(hostname => [`http://${hostname}:${port}`, new URL(`http://${hostname}:${port}`).origin]));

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

  function requestUrl(req, res) {
    let url;
    try { url = new URL(req.url, `http://${host}:${port}`); }
    catch {
      json(res, 400, { error: 'Invalid request target.' });
      return null;
    }
    const authorityFailure = requestAuthorityFailure(req, url);
    if (authorityFailure) {
      res.setHeader('connection', 'close');
      json(res, authorityFailure.status, { error: authorityFailure.error });
      return null;
    }
    return url;
  }

  const originAllowed = origin => canonicalOrigins.has(origin.toLowerCase());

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

  function serveWorkspacePage(req, res, url) {
    if (req.method === 'GET' && (url.pathname === '/' || WORKSPACE_ASSETS.has(url.pathname))) {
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
      const stream = fs.createReadStream(path.join(publicDirectory, file));
      stream.once('error', () => { if (!res.destroyed) res.destroy(); });
      res.once('close', () => stream.destroy());
      return stream.pipe(res);
    }
    return json(res, 404, { error: 'Not found' });
  }

  return { requestUrl, originAllowed, requireWorkspaceSession, serveWorkspacePage };
}
