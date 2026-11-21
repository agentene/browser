// auth-server/server.mjs — the built-in login of the web UI and the CDP
// console, and the CDP endpoint's API key (started by
// entrypoint/lib/auth.sh on a unix socket, behind nginx).
//
// nginx asks it about every request (auth_request, entrypoint/lib/nginx.sh):
//   GET /check/web   204 with web login disabled or with a valid session.
//                    On 401 nginx serves /page in place for setup or login.
//                    403 for a cookie-carrying cross-origin write or
//                    WebSocket (CSRF / cross-site WebSocket hijacking).
//   GET /check/cdp   the CDP API: 204 without an API key or with the right
//                    one (Authorization: Bearer <key> or X-API-Key), else 401
// and proxies <console prefix>/__auth/ here, with that prefix stripped:
//   GET  /                the account page (login, API key, log out)
//   GET  /ui.js           settings rows + dialogs for the console pages
//   GET  /client.js       shared account-controls bootstrap and session renewal
//                         (injected by nginx into both console interfaces)
//   GET  /api/state       {setUp, login, authorized, username, apiKey, cdp}
//   GET  /api/watch       stays open on auth.sock while a web session is valid
//   POST /api/setup       {code, username, password}
//                         (first start; code: the setup code the entrypoint
//                         prints in the container log, AUTH_SETUP_CODE)
//   POST /api/login       {username, password}
//   POST /api/logout
//   POST /api/renew       a fresh session cookie once the current one is due;
//                         {renewIn: ms until the next one is due | null = none
//                         to keep alive}, 401 without a session
//   PUT  /api/credentials {currentPassword, username, password}
//   PUT  /api/apikey      {apiKey, currentPassword | currentApiKey}; empty key removes it
// With web login enabled, both changes require a session and the current
// password. With web login disabled, stored credentials are ignored and an
// existing API key is required to change or remove it.
// The state lives in AUTH_FILE (store.mjs).

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Limiter } from './src/limiter.mjs';
import { apiKeyFrom, parseCookies, randomToken, safeEqual } from './src/secrets.mjs';
import { AuthStore, InputError, SESSION_RENEW_AFTER_MS, SESSION_TTL_MS } from './src/store.mjs';
import { extendWatches, revokeOtherSessions, watchSession } from './src/session-watches.mjs';

const env = process.env;
// A unix socket, not a loopback port: a page in the browser can open any
// loopback port's origin and would talk to this service past nginx — the
// one that names the client (X-Real-IP, for the rate limit) and decides
// which check a request gets.
const SOCKET = env.AUTH_SOCKET || '/tmp/agentene/auth.sock';
const FILE = env.AUTH_FILE || '/browser/settings/auth.json';
const WEB_LOGIN = env.ENABLE_AUTH !== 'false';
// whether this container has a CDP endpoint (the API key matters at all)
const CDP = env.ENABLE_CDP !== 'false';
const ROOT = path.dirname(fileURLToPath(import.meta.url));
// The setup code the first visitor has to know (entrypoint/lib/auth.sh
// prints it in the container log): reaching the page first is not enough to
// claim the browser. One of its own (in its log) when started without one.
const SETUP_CODE = WEB_LOGIN && (env.AUTH_SETUP_CODE || randomToken(9));

const log = (msg) => console.log(`[auth] ${new Date().toISOString()} ${msg}`);
const store = new AuthStore(FILE, log);
const limiter = new Limiter();
const PAGE = fs.readFileSync(path.join(ROOT, 'page.html'), 'utf8');
const UI = fs.readFileSync(path.join(ROOT, 'ui.js'));
const CLIENT = fs.readFileSync(path.join(ROOT, 'client.js'));

// --- request helpers -------------------------------------------------------------

function send(res, status, body, headers = {}) {
  const isText = typeof body === 'string' || Buffer.isBuffer(body);
  res.writeHead(status, {
    'Content-Type': isText ? 'text/plain; charset=UTF-8' : 'application/json; charset=UTF-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  });
  res.end(body === undefined ? undefined : isText ? body : JSON.stringify(body));
}

const clientAddress = (req) => req.headers['x-real-ip'] || req.socket.remoteAddress || '?';
const isSecure = (req) => req.headers['x-forwarded-proto'] === 'https';

// A browser page of this host:port, or no browser at all (no Origin).
function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

function sessionCookie(req, token) {
  const attrs = ['Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${token ? SESSION_TTL_MS / 1000 : 0}`];
  if (isSecure(req)) attrs.push('Secure');
  return `${store.cookieName}=${token || ''}; ${attrs.join('; ')}`;
}

const sessionOf = (req) => store.session(parseCookies(req.headers.cookie).get(store.cookieName));

function authorized(req) {
  return !WEB_LOGIN || !!sessionOf(req);
}

async function readJson(req, limit = 16 * 1024) {
  if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) throw new InputError('expected application/json', 415);
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new InputError('request body too large', 413);
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new Error();
    return body;
  } catch {
    throw new InputError('request body is not a JSON object');
  }
}

function state(req) {
  const ok = authorized(req);
  return {
    setUp: WEB_LOGIN && store.hasLogin,
    login: WEB_LOGIN,
    authorized: ok,
    username: WEB_LOGIN && ok ? store.username : null,
    apiKey: ok && !store.broken ? store.apiKeySet : null,
    cdp: CDP,
    ...(store.broken ? { broken: store.broken } : {}),
  };
}

// A URL path nginx passed in a header, if it is a plain one.
function pathHeader(req, name, fallback) {
  const v = req.headers[name] || '';
  return /^\/[A-Za-z0-9._~/-]*$/.test(v) ? v : fallback;
}

// The page in a mode, with its API base (nginx: X-Auth-Base) and the page
// it links back to (X-Auth-Home: the configured console entry path).
function page(req, res, mode, status) {
  const base = pathHeader(req, 'x-auth-base', '/__auth/');
  const client = mode === 'account' ? `<script src="${base}client.js" data-web-login="${WEB_LOGIN}"></script>` : '';
  const html = PAGE.replace('{{CLIENT}}', client).replace('{{BASE}}', base)
    .replace('{{HOME}}', pathHeader(req, 'x-auth-home', '/'))
    .replace('{{MODE}}', mode).replace('{{CDP}}', String(CDP));
  send(res, status, html, { 'Content-Type': 'text/html; charset=UTF-8' });
}

// Checks a secret the caller has to know against `ok`, rate-limited like the
// login; throws `message` (403) when it is wrong.
async function requireSecret(req, ok, message) {
  const address = clientAddress(req);
  const wait = limiter.blockedFor(address);
  if (wait) throw new InputError(`too many failed attempts, try again in ${Math.ceil(wait / 60)} min`, 429);
  if (!(await ok())) {
    limiter.fail(address);
    log(`${message} (from ${address})`);
    throw new InputError(message, 403);
  }
  limiter.succeed(address);
}

// Checks the current password for a change; throws when it is wrong.
function requirePassword(req, password) {
  return requireSecret(req, () => store.checkLogin(store.username, password), 'the current password is wrong');
}

// --- routes ----------------------------------------------------------------------

async function api(req, res, name) {
  if (name === 'state' && req.method === 'GET') return send(res, 200, state(req));
  if (name === 'watch' && req.method === 'GET' && WEB_LOGIN) {
    if (!sameOrigin(req)) return send(res, 403);
    const session = sessionOf(req);
    if (!session) return send(res, 401);
    return watchSession(session, res);
  }
  if (!['POST', 'PUT'].includes(req.method)) return send(res, 405, { error: 'method not allowed' });
  if (!sameOrigin(req)) return send(res, 403, { error: 'cross-origin request' });
  if (!WEB_LOGIN && name !== 'apikey' && name !== 'renew') {
    return send(res, 404, { error: 'web login is disabled' });
  }
  const body = await readJson(req);

  if (name === 'setup' && req.method === 'POST') {
    if (!store.hasLogin && !store.broken) {
      await requireSecret(req, () => typeof body.code === 'string' && safeEqual(body.code.trim(), SETUP_CODE), 'the setup code is wrong');
    }
    await store.setup(body);
    return send(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(req, store.newSession()) });
  }
  if (name === 'login' && req.method === 'POST') {
    if (!store.hasLogin) return send(res, 409, { error: store.broken || 'not set up yet' });
    const address = clientAddress(req);
    const wait = limiter.blockedFor(address);
    if (wait) return send(res, 429, { error: `too many failed attempts, try again in ${Math.ceil(wait / 60)} min` });
    if (!(await store.checkLogin(body.username, body.password))) {
      limiter.fail(address);
      log(`failed login for "${String(body.username).slice(0, 64)}" from ${address}`);
      return send(res, 401, { error: 'wrong user name or password' });
    }
    limiter.succeed(address);
    log(`"${store.username}" signed in from ${address}`);
    return send(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(req, store.newSession()) });
  }
  if (name === 'logout' && req.method === 'POST') {
    return send(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(req, '') });
  }
  if (name === 'renew' && req.method === 'POST') {
    if (!WEB_LOGIN) return send(res, 200, { renewIn: null });
    const session = sessionOf(req);
    if (!session) return send(res, 401, { error: 'sign in first' });
    const renewIn = AuthStore.renewIn(session);
    if (renewIn > 0) return send(res, 200, { renewIn });
    const token = store.newSession(session.sid);
    extendWatches(store.session(token));
    return send(res, 200, { renewIn: SESSION_RENEW_AFTER_MS }, { 'Set-Cookie': sessionCookie(req, token) });
  }

  if (store.broken) return send(res, 409, { error: store.broken });
  const session = WEB_LOGIN ? sessionOf(req) : null;
  if (WEB_LOGIN && !session) return send(res, 401, { error: 'sign in first' });

  if (name === 'credentials' && req.method === 'PUT') {
    await requirePassword(req, body.currentPassword);
    await store.setLogin(body.username, body.password);
    const token = store.newSession(session.sid);
    extendWatches(store.session(token));
    revokeOtherSessions(session.sid);
    return send(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(req, token) });
  }
  if (name === 'apikey' && req.method === 'PUT') {
    if (WEB_LOGIN) await requirePassword(req, body.currentPassword);
    else if (store.apiKeySet) await requireSecret(req, () => store.cdpAllowed(body.currentApiKey), 'the current API key is wrong');
    store.setApiKey(body.apiKey ?? '');
    return send(res, 200, { ok: true });
  }
  return send(res, 404, { error: `no such API: ${name}` });
}

async function route(req, res) {
  if (store.refresh()) revokeOtherSessions();
  // like the CDP gateway (respond.mjs: requestPath): only request targets
  // nginx and the WHATWG URL parser read alike (not //, which the parser
  // reads as a host; no backslash, no whitespace)
  const target = req.url || '';
  if (!target.startsWith('/') || target.startsWith('//') || /[\\\x00-\x20\x7f]/.test(target)) return send(res, 400, { error: 'malformed request path' });
  const p = new URL(req.url, 'http://auth').pathname;

  if (p === '/check/web') {
    if (!authorized(req)) return send(res, 401);
    const method = req.headers['x-original-method'] || 'GET';
    const unsafe = !['GET', 'HEAD', 'OPTIONS'].includes(method) || !!req.headers['x-original-upgrade'];
    if (unsafe && WEB_LOGIN && !sameOrigin(req)) return send(res, 403);
    return send(res, 204);
  }
  if (p === '/check/cdp') return send(res, store.cdpAllowed(apiKeyFrom(req.headers)) ? 204 : 401);

  const account = p === '/' && req.method === 'GET';
  if (account && authorized(req)) return page(req, res, 'account', 200);
  if (WEB_LOGIN && (p === '/page' || account)) {
    // what nginx serves in place of a page the visitor may not see yet
    let mode = 'login';
    if (store.broken) mode = 'broken';
    else if (!store.hasLogin) mode = 'setup';
    else if (authorized(req)) mode = 'reload'; // signed in meanwhile
    return page(req, res, mode, 401);
  }
  if ((p === '/ui.js' || p === '/client.js') && req.method === 'GET') {
    return send(res, 200, p === '/ui.js' ? UI : CLIENT, { 'Content-Type': 'text/javascript; charset=UTF-8', 'Cache-Control': 'no-cache' });
  }
  const m = p.match(/^\/api\/([a-z]+)$/);
  if (m) return api(req, res, m[1]);
  return send(res, 404, { error: `not found: ${p}` });
}

const server = http.createServer((req, res) => {
  route(req, res).catch((err) => {
    if (!(err instanceof InputError)) log(`${req.method} ${req.url}: ${err.stack || err.message}`);
    if (!res.headersSent) send(res, err.status ?? 500, { error: err.message });
  });
});
fs.rmSync(SOCKET, { force: true });
server.listen(SOCKET, () => {
  // nginx's workers connect to it: with RUN_USER=0 they are nobody, not root
  fs.chmodSync(SOCKET, 0o666);
  let web = 'web login disabled';
  if (WEB_LOGIN) {
    if (store.broken) web = 'web login locked';
    else if (store.hasLogin) web = `web login for "${store.username}"`;
    else web = 'web login requires setup';
    if (!env.AUTH_SETUP_CODE) log(`web login setup code: ${SETUP_CODE}`);
  }
  const cdp = store.broken ? 'locked' : store.apiKeySet ? 'key required' : 'open';
  log(`listening on ${SOCKET}; ${FILE}: ${web}; CDP ${cdp}`);
});
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => {
  server.close(() => process.exit(0));
  revokeOtherSessions();
});
