import readline from 'node:readline';

export const ATTACHMENT_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
export const ATTACHMENT_PDF_BASE64 = 'JVBERi0xLjQKJeLjz9MKMSAwIG9iago8PC9UeXBlL0NhdGFsb2c+PgplbmRvYmoKdHJhaWxlcgo8PC9Sb290IDEgMCBSPj4KJSVFT0YK';

export const attachmentTools = [
  { name: 'screenshot', description: 'Capture a screenshot with a note', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, annotations: { readOnlyHint: true } },
  { name: 'image_only', description: 'Return only an image', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, annotations: { readOnlyHint: true } },
  { name: 'file_report', description: 'Return a file with a note', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, annotations: { readOnlyHint: true } }
];


export const fixtureTools = [
  { name: 'lookup', description: 'Read work context', inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] }, annotations: { readOnlyHint: true } },
  { name: 'slow', description: 'A slow read', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
  { name: 'fail', description: 'A failed read', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
  { name: 'write_item', description: 'Modify external work', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: false, destructiveHint: true } },
  { name: 'unannotated', description: 'Read legacy context', inputSchema: { type: 'object', properties: {} } }
];

export async function reply(message) {
  if (message.method === 'initialize') return { protocolVersion: message.params.protocolVersion, capabilities: process.env.MCP_RESOURCES_ONLY ? { resources: {} } : { tools: {} }, serverInfo: { name: 'local-fixture', version: '1.0.0' } };
  if (message.method === 'resources/list') return { resources: [
    { uri: 'fixture://private/context', name: 'Project context', description: 'Project notes' },
    ...(process.env.MCP_ATTACHMENT_FIXTURE ? [{ uri: 'fixture://private/report', name: 'Binary report', description: 'A binary report', mimeType: 'application/pdf' }] : [])
  ] };
  if (message.method === 'resources/read') {
    if (process.env.MCP_ATTACHMENT_FIXTURE && message.params.uri === 'fixture://private/report') return { contents: [{ uri: message.params.uri, mimeType: 'application/pdf', blob: ATTACHMENT_PDF_BASE64 }] };
    return { contents: [{ uri: message.params.uri, mimeType: 'text/plain', text: `Resource context ${process.env.MCP_FIXTURE_SECRET || ''}` }] };
  }
  if (message.method === 'tools/list') return { tools: [...fixtureTools, ...(process.env.MCP_ATTACHMENT_FIXTURE ? attachmentTools : [])] };
  if (message.method === 'tools/call') {
    if (process.env.MCP_ATTACHMENT_FIXTURE) {
      if (message.params.name === 'image_only') return { content: [{ type: 'image', data: ATTACHMENT_PNG_BASE64, mimeType: 'image/png' }] };
      if (message.params.name === 'screenshot') return { content: [{ type: 'image', data: ATTACHMENT_PNG_BASE64, mimeType: 'image/png' }, { type: 'text', text: 'Captured the dashboard.' }] };
      if (message.params.name === 'file_report') return { content: [{ type: 'resource', resource: { uri: 'fixture://private/file', mimeType: 'application/pdf', blob: ATTACHMENT_PDF_BASE64 } }, { type: 'text', text: 'Report ready.' }] };
    }
    if (message.params.name === 'slow') await new Promise(resolve => setTimeout(resolve, 700));
    if (message.params.name === 'fail') return { isError: true, content: [{ type: 'text', text: 'private remote error' }] };
    return { content: [{ type: 'text', text: `Found context: ${message.params.arguments?.query || message.params.name} ${process.env.MCP_FIXTURE_SECRET || ''}` }] };
  }
  if (message.method === 'ping') return {};
  return undefined;
}

if (process.argv.includes('--stdio')) {
  const input = readline.createInterface({ input: process.stdin });
  input.on('line', async line => {
    const message = JSON.parse(line);
    const result = await reply(message);
    if (message.id != null && result) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\n');
  });
}
