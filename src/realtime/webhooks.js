import { createHmac, timingSafeEqual, createPublicKey, verify } from 'node:crypto';

export const PROVIDERS = new Set(['github', 'slack', 'notion', 'todoist', 'google', 'microsoft', 'gmail']);
export function equalSecret(actual, expected) {
  if (typeof actual !== 'string' || typeof expected !== 'string' || !expected) return false;
  const a = Buffer.from(actual), b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
const hmac = (secret, body, encoding = 'hex') => createHmac('sha256', secret).update(body).digest(encoding);
const reject = () => { throw Object.assign(new Error('Webhook verification failed.'), { status: 401 }); };
let googleKeys;

async function verifyGoogleJWT(header, route, fetchImpl, now) {
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) reject();
  const parts = header.slice(7).split('.');
  if (parts.length !== 3 || parts.some(part => !/^[A-Za-z0-9_-]+$/.test(part))) reject();
  const head = JSON.parse(Buffer.from(parts[0], 'base64url'));
  const claims = JSON.parse(Buffer.from(parts[1], 'base64url'));
  if (head.alg !== 'RS256' || typeof head.kid !== 'string' ||
      !['accounts.google.com', 'https://accounts.google.com'].includes(claims.iss) ||
      !route.audience || claims.aud !== route.audience || !route.serviceAccount || claims.email !== route.serviceAccount ||
      claims.email_verified !== true || !Number.isFinite(claims.exp) || claims.exp * 1000 <= now ||
      !Number.isFinite(claims.iat) || claims.iat * 1000 > now + 60_000) reject();
  if (!googleKeys || googleKeys.until <= now) {
    const response = await fetchImpl('https://www.googleapis.com/oauth2/v3/certs', { redirect: 'error', signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw Object.assign(new Error('Identity verification unavailable.'), { status: 503 });
    const body = await response.json();
    if (!Array.isArray(body.keys)) reject();
    googleKeys = { keys: body.keys, until: now + 5 * 60_000 };
  }
  const key = googleKeys.keys.find(item => item.kid === head.kid && item.kty === 'RSA' && item.alg === 'RS256');
  if (!key || !verify('RSA-SHA256', Buffer.from(parts.slice(0, 2).join('.')), createPublicKey({ key, format: 'jwk' }), Buffer.from(parts[2], 'base64url'))) reject();
}

/** Verify raw bytes before treating a notification as a wake-up. Never return provider content. */
export async function verifyWebhook(route, headers, raw, { now = Date.now(), fetchImpl = globalThis.fetch } = {}) {
  const data = raw.length ? JSON.parse(raw.toString('utf8')) : {};
  const match = route.match || {};
  switch (route.provider) {
    case 'github':
      if (!equalSecret(headers['x-hub-signature-256'], `sha256=${hmac(route.secret, raw)}`)) reject();
      if (typeof match.repository !== 'string' || typeof data.repository?.full_name !== 'string' || data.repository.full_name.toLowerCase() !== match.repository.toLowerCase()) reject();
      if (headers['x-github-event'] === 'ping') return { handshake: true };
      break;
    case 'slack': {
      const timestamp = headers['x-slack-request-timestamp'];
      if (!/^\d+$/.test(timestamp || '') || Math.abs(now / 1000 - Number(timestamp)) > 300 ||
          !equalSecret(headers['x-slack-signature'], `v0=${hmac(route.secret, Buffer.concat([Buffer.from(`v0:${timestamp}:`), raw]))}`)) reject();
      if (data.type === 'url_verification' && typeof data.challenge === 'string') return { challenge: data.challenge };
      if (!match.teamId || data.team_id !== match.teamId) reject();
      break;
    }
    case 'notion':
      if (!equalSecret(headers['x-notion-signature'], `sha256=${hmac(route.secret, raw)}`) ||
          !match.workspaceId || data.workspace_id !== match.workspaceId) reject();
      break;
    case 'todoist':
      if (!equalSecret(headers['x-todoist-hmac-sha256'], hmac(route.secret, raw, 'base64')) ||
          !match.userId || String(data.user_id) !== String(match.userId)) reject();
      break;
    case 'google':
      if (!equalSecret(headers['x-goog-channel-token'], route.secret) ||
          !match.channelId || headers['x-goog-channel-id'] !== match.channelId ||
          !headers['x-goog-resource-id'] || match.resourceId && headers['x-goog-resource-id'] !== match.resourceId ||
          headers['x-goog-message-number'] != null && !/^[1-9][0-9]{0,39}$/.test(headers['x-goog-message-number'])) reject();
      if (headers['x-goog-resource-state'] === 'sync') return { handshake: true };
      break;
    case 'microsoft':
      if (!Array.isArray(data.value) || !data.value.length || data.value.length > 1000 || !match.subscriptionId ||
          data.value.some(item => !equalSecret(item.clientState, route.secret) || item.subscriptionId !== match.subscriptionId ||
            match.tenantId && item.tenantId !== match.tenantId || match.resource && !['reauthorizationRequired', 'subscriptionRemoved', 'missed'].includes(item.lifecycleEvent) &&
            item.resource !== match.resource && !item.resource?.startsWith(match.resource + '/'))) reject();
      return { accepted: true, lifecycle: [...new Set(data.value.map(item => item.lifecycleEvent).filter(value => ['reauthorizationRequired', 'subscriptionRemoved', 'missed'].includes(value)))] };
    case 'gmail': {
      await verifyGoogleJWT(headers.authorization, route, fetchImpl, now);
      if (!match.subscription || data.subscription !== match.subscription || typeof data.message?.data !== 'string') reject();
      const notification = JSON.parse(Buffer.from(data.message.data, 'base64'));
      if (!match.email || notification.emailAddress !== match.email || !notification.historyId) reject();
      break;
    }
    default: reject();
  }
  return { accepted: true };
}
