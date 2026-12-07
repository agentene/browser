// Authentication is enforced by nginx's auth_request on the web listeners.
// Keep CSRF and WebSocket origin checks here as well.

// Every write (POST/PATCH/DELETE) needs the X-CDP-Console
// header: no cross-site form or image can send one, and a cross-site fetch
// that does needs a CORS preflight the gateway never grants.
export function consoleDenied(req) {
  if (!['GET', 'HEAD'].includes(req.method) && req.headers['x-cdp-console'] !== '1') {
    return [403, 'missing X-CDP-Console header'];
  }
  return null;
}

// WebSockets are not covered by CORS: any site the viewer has open could
// subscribe to the console with the session cookie and
// read tab titles and thumbnails. Only pages served from the same origin
// (scheme + normalized host:port) may; clients without an Origin header
// are no browser page.
export function consoleOriginDenied(req) {
  const origin = req.headers.origin;
  if (origin === undefined) return null;
  if (!origin) return [403, 'cross-origin console connection'];
  const host = req.headers.host;
  if (!host || /[\s/@\\]/.test(host)) return [403, 'cross-origin console connection'];
  try {
    const u = new URL(origin);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return [403, 'cross-origin console connection'];
    const forwarded = req.headers['x-forwarded-proto'];
    if ((forwarded === 'http' || forwarded === 'https') && u.protocol !== `${forwarded}:`) {
      return [403, 'cross-origin console connection'];
    }
    const expected = new URL(`${u.protocol}//${host}`);
    if (expected.pathname === '/' && !expected.username && !expected.password && !expected.search && !expected.hash
      && u.origin === expected.origin) {
      return null;
    }
  } catch { /* malformed: denied */ }
  return [403, 'cross-origin console connection'];
}
