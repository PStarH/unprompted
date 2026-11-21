// Static path-existence guard for this server's literal equality / anchored regex
// routing conventions. Not an HTTP method, authorization, or behavior proof.
export function documentedRouteDrift(serverCode, apiDoc) {
  const exact = new Set([...serverCode.matchAll(/url\.pathname\s*===\s*['"](\/api\/[^'"]+)['"]/g)].map(m => m[1]));
  const patterns = [];
  const prefix = '/^\\/api\\/';
  let start = 0;
  while ((start = serverCode.indexOf(prefix, start)) !== -1) {
    let end = start + 1, inClass = false;
    for (; end < serverCode.length; end++) {
      const ch = serverCode[end];
      if (ch === '\\') { end++; continue; }
      if (ch === '[') inClass = true;
      if (ch === ']') inClass = false;
      if (ch === '/' && !inClass) break;
      if (ch === '\n') break;
    }
    const tail = serverCode.slice(end + 1);
    const head = serverCode.slice(Math.max(0, start - 24), start);
    const source = serverCode.slice(start + 1, end);
    if (source.endsWith('$') && (head.endsWith('url.pathname.match(') || /^\.test\(url\.pathname\)/.test(tail))) {
      patterns.push(new RegExp(source));
    }
    start = end + 1;
  }
  function expand(value) {
    const group = value.match(/\{([^{}]+)\}/);
    return group ? group[1].split(',').flatMap(part => expand(value.replace(group[0], part))) : [value];
  }
  const paths = [...new Set([...apiDoc.matchAll(/`(\/api\/[^`\s]+)`/g)].map(m => m[1]))];
  return paths.filter(path => expand(path.split('?')[0]).some(value => {
    const sample = value.replace(/:[A-Za-z][A-Za-z0-9_]*/g, 'audit-id')
      .replace(/\bPROVIDER\b/g, 'github').replace(/\b[A-Z][A-Z_]*ID\b/g, 'audit-id');
    return !exact.has(sample) && !patterns.some(pattern => pattern.test(sample));
  }));
}
