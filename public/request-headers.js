export function requestHeaders(headers = {}) {
  const csrf = document.cookie.split(';').map(item => item.trim().split('='))
    .find(([name]) => name === 'unprompted_csrf')?.[1];
  return { ...headers, ...(csrf ? { 'x-unprompted-csrf': decodeURIComponent(csrf) } : {}) };
}
