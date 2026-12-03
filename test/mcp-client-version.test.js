import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { MCP_CLIENT_VERSION } from '../src/mcp.js';

test('MCP client identity uses the package version, not a stale 0.3.0 string', () => {
  const version = createRequire(import.meta.url)('../package.json').version;
  assert.equal(MCP_CLIENT_VERSION, version);
  assert.notEqual(MCP_CLIENT_VERSION, '0.3.0');
});
