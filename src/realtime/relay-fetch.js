import { lookup } from 'node:dns/promises';
import { isIP, BlockList } from 'node:net';
import http from 'node:http';
import https from 'node:https';

const blocked = new BlockList();
for (const [address, prefix] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3]]) blocked.addSubnet(address, prefix, 'ipv4');
blocked.addSubnet('2001::', 23, 'ipv6');
blocked.addSubnet('2001:db8::', 32, 'ipv6');
blocked.addSubnet('2002::', 16, 'ipv6');
const publicAddress = address => isIP(address) === 4 ? !blocked.check(address, 'ipv4')
  : isIP(address) === 6 && /^[23][0-9a-f]{0,3}:/i.test(address) && !blocked.check(address, 'ipv6');

/** Resolve every request and pin the approved address to its socket. Loopback is an explicit local-development exception. */
export async function relayFetch(value, { headers, signal, method = 'GET', body, lookupImpl = lookup } = {}) {
  const url = new URL(value), host = url.hostname.replace(/^\[|\]$/g, '');
  const local = ['localhost', '127.0.0.1', '::1'].includes(host);
  if (!(url.protocol === 'https:' || url.protocol === 'http:' && local) || url.username || url.password) throw new Error('Invalid relay URL.');
  signal?.throwIfAborted();
  const resolving = isIP(host) ? Promise.resolve([{ address: host, family: isIP(host) }]) : lookupImpl(host, { all: true });
  // DNS resolution must obey the same deadline as the request.
  let abort;
  const addresses = await Promise.race([resolving, new Promise((_, reject) => {
    abort = () => reject(signal.reason);
    if (signal?.aborted) abort(); else signal?.addEventListener('abort', abort, { once: true });
  })]).finally(() => signal?.removeEventListener('abort', abort));
  if (!addresses.length || addresses.some(({ address }) => local ? !['127.0.0.1', '::1'].includes(address) : !publicAddress(address))) throw new Error('Private relay addresses are unavailable.');
  signal?.throwIfAborted();
  const selected = addresses[0];
  return new Promise((resolve, reject) => {
    const request = (url.protocol === 'https:' ? https : http).request(url, { method, headers, signal, agent: false,
      lookup: (_host, options, callback) => options.all ? callback(null, [selected]) : callback(null, selected.address, selected.family) }, response => {
      if (response.statusCode >= 300 && response.statusCode < 400) { response.resume(); reject(new Error('Relay redirects are unavailable.')); return; }
      const chunks = []; let size = 0;
      response.on('data', chunk => { size += chunk.length; if (size > 256 * 1024) request.destroy(new Error('Relay response exceeded its limit.')); else chunks.push(chunk); });
      response.on('error', reject);
      response.on('end', () => {
        try { resolve(new Response([204, 205, 304].includes(response.statusCode) ? null : Buffer.concat(chunks), { status: response.statusCode })); }
        catch { reject(new Error('Invalid relay response.')); }
      });
    });
    request.on('error', reject);
    request.end(body);
  });
}
