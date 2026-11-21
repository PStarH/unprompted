import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { documentedRouteDrift } from '../scripts/api-doc-routes.mjs';

test('reverse docs guard accepts static and anchored dynamic routes, not phantom paths or prefixes', () => {
  const server = String.raw`
    if (url.pathname === '/api/state') {}
    const undo = url.pathname.match(/^\/api\/tasks\/([^/]+)\/artifacts\/([^/]+)\/undo$/);
    if (/^\/api\/setup\/connections\/(github|slack)\/(activate|forget)$/.test(url.pathname)) {}
    if (/^\/api\/broad(?:\/|$)/.test(url.pathname)) {}
  `;
  const doc = '`/api/state` `/api/tasks/:id/artifacts/:artifactId/undo` ' +
    '`/api/setup/connections/{github,slack}/activate` `/api/phantom` `/api/broad/unimplemented`';
  assert.deepEqual(documentedRouteDrift(server, doc), ['/api/phantom', '/api/broad/unimplemented']);
  assert.deepEqual(documentedRouteDrift(server, '`/api/tasks/:id/artifacts/:artifactId/not-undo`'),
    ['/api/tasks/:id/artifacts/:artifactId/not-undo']);
});

test('all documented API paths match explicit routes in the final combined server', () => {
  const read = p => fs.readFileSync(new URL(p, import.meta.url), 'utf8');
  assert.deepEqual(documentedRouteDrift(read('../server.js'), read('../docs/API.md')), []);
});
