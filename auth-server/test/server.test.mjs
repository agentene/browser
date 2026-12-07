// Exercise the auth service over its Unix socket with a disposable auth.json.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';
import { hashApiKey, hashPassword, signSession } from '../src/secrets.mjs';
import { AuthStore, SESSION_RENEW_AFTER_MS, SESSION_TTL_MS } from '../src/store.mjs';

const SERVER = path.resolve(import.meta.dirname, '../server.mjs');
const CODE = 'test-setup-code';

function request(socket, target, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: socket, path: target, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        resolve({ status: res.statusCode, headers: res.headers, text, json: () => JSON.parse(text) });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

const cookieOf = (response) => ({ Cookie: response.headers['set-cookie'][0].split(';')[0] });

// A long poll on /api/watch (what a stream owner opens): resolves with the
// response once its headers are there; it ends when the session is revoked.
function watch(socket, headers) {
  return new Promise((resolve, reject) => {
    http.get({ socketPath: socket, path: '/api/watch', headers, agent: false }, (res) => {
      res.resume();
      resolve(res);
    }).on('error', reject);
  });
}

// subdir: the credentials file goes to <tmp>/<subdir>/auth.json (created);
// capture: the service's stdout + stderr are collected (logs()).
async function service(t, { webLogin = true, seed, subdir = '', capture = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auth-server-'));
  const file = path.join(dir, subdir, 'auth.json');
  const socket = path.join(dir, 'auth.sock');
  if (subdir) fs.mkdirSync(path.dirname(file));
  if (seed) await seed(file);
  const proc = spawn(process.execPath, [SERVER], {
    env: { ...process.env, AUTH_SOCKET: socket, AUTH_FILE: file, AUTH_SETUP_CODE: CODE, ENABLE_AUTH: String(webLogin), ENABLE_CDP: 'true' },
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'ignore',
  });
  const output = [];
  if (capture) for (const stream of [proc.stdout, proc.stderr]) stream.on('data', (chunk) => output.push(chunk));
  const exited = once(proc, 'exit');
  t.after(async () => {
    proc.kill();
    await exited;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const get = (target, headers) => request(socket, target, { headers });
  const api = (method, name, body, headers) => request(socket, `/api/${name}`, {
    method, headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  for (let i = 0; i < 100; i++) {
    try {
      await get('/api/state');
      return { get, api, socket, file, dir, proc, exited, logs: () => output.join('') };
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  throw new Error('auth server did not start');
}

test('credential changes end every other live session and retain the editor across renewals', { timeout: 8000 }, async (t) => {
  const credentials = { username: 'admin', password: 'password1' };
  let editor;
  const { get, api, socket } = await service(t, { async seed(file) {
    const store = new AuthStore(file);
    await store.setup(credentials);
    const old = Date.now() - SESSION_RENEW_AFTER_MS - 1000;
    editor = { Cookie: store.cookieName + '=' + signSession(store.data.session, 'admin', SESSION_TTL_MS, old) };
  } });
  const cookie = cookieOf;
  const viewer = cookie(await api('POST', 'login', credentials));
  const [kept, desktop, consolePage] = await Promise.all([watch(socket, editor), watch(socket, viewer), watch(socket, viewer)]);
  assert.ok([kept, desktop, consolePage].every(res => res.statusCode === 200));
  const renewed = cookie(await api('POST', 'renew', {}, editor));
  const change = { username: 'admin', currentPassword: credentials.password, password: 'password2' };
  assert.equal((await api('PUT', 'credentials', { ...change, currentPassword: 'wrong' }, renewed)).status, 403);
  assert.equal((await api('PUT', 'apikey', { apiKey: 'test-api-key', currentPassword: credentials.password }, renewed)).status, 200);
  assert.equal(desktop.readableEnded, false);
  const disconnected = Promise.all([once(desktop, 'end'), once(consolePage, 'end')]);
  const saved = cookie(await api('PUT', 'credentials', change, renewed));
  await disconnected;
  assert.equal((await get('/api/watch', viewer)).status, 401);
  assert.equal((await get('/check/web', renewed)).status, 401);
  assert.equal((await get('/check/web', saved)).status, 204);
  assert.equal(kept.readableEnded, false);
  kept.destroy();
});

// A raw request target, as a client could send it past nginx.
function rawStatus(socketPath, target) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(socketPath, () => {
      socket.write(`GET ${target} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`);
    });
    let data = '';
    socket.on('data', (chunk) => { data += chunk; });
    socket.on('end', () => resolve(Number(data.split(' ')[1])));
    socket.on('error', reject);
  });
}

test('request targets that nginx would read differently are refused', async (t) => {
  const { socket } = await service(t);
  assert.equal(await rawStatus(socket, '/x/..\\check/cdp'), 400);
  assert.equal(await rawStatus(socket, '//x/check/cdp'), 400);
  assert.equal(await rawStatus(socket, '/api/state'), 200);
});

test('login pages and the shared client support a configured console prefix', async (t) => {
  const { get } = await service(t);
  const response = await get('/page', { 'X-Auth-Base': '/tools/admin/__auth/', 'X-Auth-Home': '/tools/admin/' });
  assert.equal(response.status, 401);
  assert.match(response.text, /data-base="\/tools\/admin\/__auth\/"/);
  assert.match(response.text, /data-home="\/tools\/admin\/"/);
  const client = await get('/client.js');
  assert.equal(client.status, 200);
  assert.match(client.headers['content-type'], /javascript/);
  assert.match(client.text, /AgenteneAuthClient/);
});

test('setup and account changes enforce the same inclusive character limits', async (t) => {
  const { get, api } = await service(t);
  const credentials = { username: '😀'.repeat(32), password: '🔑'.repeat(32) };
  const invalid = [{ username: '', password: '1234' }, { username: 'a'.repeat(33), password: '1234' },
    { username: 'a', password: '123' }, { username: 'a', password: '1'.repeat(33) }];
  for (const fields of invalid) {
    assert.equal((await api('POST', 'setup', { code: CODE, ...fields })).status, 400);
  }
  const setup = await api('POST', 'setup', { code: CODE, ...credentials });
  assert.equal(setup.status, 200);
  const session = { Cookie: setup.headers['set-cookie'][0].split(';')[0] };
  for (const fields of invalid) {
    assert.equal((await api('PUT', 'credentials', { currentPassword: credentials.password, ...fields }, session)).status, 400);
  }
  const update = { username: 'a', password: '四个字符' };
  assert.equal((await api('PUT', 'credentials', { currentPassword: credentials.password, ...update }, session)).status, 200);
  assert.equal((await get('/check/web', session)).status, 401);
  assert.equal((await api('POST', 'login', update)).status, 200);
});

test('an existing account over the new limits can still sign in and change credentials', async (t) => {
  const username = 'a'.repeat(64), password = 'p'.repeat(64);
  const { get, api } = await service(t, { async seed(file) {
    fs.writeFileSync(file, JSON.stringify({ instance: 'legacy', session: 'test-secret',
      web: { login: true, username, password: await hashPassword(password) } }));
  } });
  assert.match((await get('/page')).text, /data-mode="login"/);
  assert.equal((await api('POST', 'setup', { code: CODE, username: 'new', password: '1234' })).status, 409);
  const login = await api('POST', 'login', { username, password });
  assert.equal(login.status, 200);
  const session = { Cookie: login.headers['set-cookie'][0].split(';')[0] };
  assert.equal((await api('PUT', 'credentials', { currentPassword: password, username: 'new', password: '1234' }, session)).status, 200);
  assert.equal((await api('POST', 'login', { username: 'new', password: '1234' })).status, 200);
});

test('a legacy skipped login requires setup and keeps the existing CDP API key', async (t) => {
  const key = { 'X-API-Key': 'first-key-123' };
  const { get, api } = await service(t, { seed(file) {
    fs.writeFileSync(file, JSON.stringify({ web: { login: false }, cdp: { apiKey: hashApiKey(key['X-API-Key']) } }));
  } });
  const credentials = { username: 'admin', password: 'password1' };
  assert.equal((await get('/check/web', key)).status, 401);
  assert.match((await get('/page')).text, /data-mode="setup"/);
  assert.equal((await api('POST', 'setup', credentials)).status, 403);
  assert.equal((await api('POST', 'setup', { code: 'wrong', ...credentials })).status, 403);
  assert.equal((await api('POST', 'setup', { code: CODE, skip: true })).status, 400);
  assert.equal((await get('/api/state')).json().setUp, false);
  assert.equal((await get('/check/cdp')).status, 401);
  assert.equal((await get('/check/cdp', key)).status, 204);

  const login = await api('POST', 'setup', { code: CODE, ...credentials });
  assert.equal(login.status, 200);
  const session = { Cookie: login.headers['set-cookie'][0].split(';')[0] };
  assert.equal((await api('POST', 'setup', { code: CODE, ...credentials })).status, 409);
  assert.match((await get('/page')).text, /data-mode="login"/);
  assert.equal((await get('/check/web', session)).status, 204);
  assert.equal((await get('/check/cdp', session)).status, 401);
  assert.equal((await get('/check/cdp', key)).status, 204);

  assert.equal((await api('PUT', 'apikey', { apiKey: '', currentPassword: credentials.password })).status, 401);
  for (const proof of [{}, { currentPassword: 'wrong-pass' }, { currentApiKey: key['X-API-Key'] }]) {
    assert.equal((await api('PUT', 'apikey', { apiKey: '', ...proof }, session)).status, 403);
  }
  assert.equal((await api('PUT', 'credentials', credentials, session)).status, 403);
  assert.equal((await api('PUT', 'credentials', { currentPassword: credentials.password, username: '', password: '' }, session)).status, 400);
  assert.equal((await get('/check/web')).status, 401);
  assert.equal((await get('/check/web', session)).status, 204);
  assert.equal((await api('POST', 'login', credentials)).status, 200);
  assert.equal((await api('PUT', 'apikey', { apiKey: '', currentPassword: credentials.password }, session)).status, 200);
  assert.equal((await get('/check/cdp')).status, 204);
});

test('disabled web login ignores stored credentials and uses the current key to authorize key changes', async (t) => {
  const { get, api, file } = await service(t, { webLogin: false, async seed(file) {
    const store = new AuthStore(file);
    await store.setup({ username: 'admin', password: 'password1' });
    store.setApiKey('first-key-123');
  } });
  const before = JSON.parse(fs.readFileSync(file));
  assert.deepEqual((await get('/api/state')).json(), {
    setUp: false, login: false, authorized: true, username: null, apiKey: true, cdp: true,
  });
  assert.equal((await get('/check/web')).status, 204);
  assert.equal((await get('/page')).status, 404);
  assert.equal((await api('POST', 'renew', {})).json().renewIn, null);
  for (const [method, endpoint] of [['POST', 'setup'], ['POST', 'login'], ['PUT', 'credentials']]) {
    const result = await api(method, endpoint, { code: CODE, username: 'other', password: 'password2', currentPassword: 'password1' });
    assert.equal(result.status, 404);
    assert.equal(result.headers['set-cookie'], undefined);
  }
  assert.equal((await get('/check/cdp')).status, 401);
  assert.equal((await get('/check/cdp', { 'X-API-Key': 'wrong-key' })).status, 401);
  assert.equal((await get('/check/cdp', { Authorization: 'Bearer first-key-123' })).status, 204);
  for (const proof of [{}, { currentPassword: 'password1' }, { currentApiKey: 'wrong-key' }]) {
    assert.equal((await api('PUT', 'apikey', { apiKey: '', ...proof })).status, 403);
  }
  assert.equal((await api('PUT', 'apikey', { apiKey: 'second-key-123', currentApiKey: 'first-key-123' })).status, 200);
  assert.equal((await get('/check/cdp', { 'X-API-Key': 'first-key-123' })).status, 401);
  assert.equal((await get('/check/cdp', { 'X-API-Key': 'second-key-123' })).status, 204);
  assert.equal((await api('PUT', 'apikey', { apiKey: '', currentApiKey: 'second-key-123' })).status, 200);
  assert.equal((await get('/check/cdp')).status, 204);
  const after = JSON.parse(fs.readFileSync(file));
  assert.deepEqual(after.web, before.web);
  assert.equal(after.session, before.session);
});

test('disabled web login supports key management before setup and keeps corrupt key storage locked', async (t) => {
  const { get, api } = await service(t, { webLogin: false });
  assert.equal((await get('/check/web')).status, 204);
  assert.equal((await get('/check/cdp')).status, 204);
  assert.equal((await api('PUT', 'apikey', { apiKey: 'first-key-123' })).status, 200);
  assert.equal((await get('/check/cdp')).status, 401);

  const broken = await service(t, { webLogin: false, seed: (file) => fs.writeFileSync(file, '{') });
  assert.equal((await broken.get('/check/web')).status, 204);
  assert.equal((await broken.get('/check/cdp')).status, 401);
  assert.equal((await broken.api('PUT', 'apikey', { apiKey: 'first-key-123' })).status, 409);
  assert.equal(fs.readFileSync(broken.file, 'utf8'), '{');
});

test('logout ends its session — tokens renewed from it too — while the account\'s other sessions go on', { timeout: 8000 }, async (t) => {
  const credentials = { username: 'admin', password: 'password1' };
  let stale;
  const { get, api, socket, logs } = await service(t, { capture: true, async seed(file) {
    const store = new AuthStore(file);
    await store.setup(credentials);
    store.setApiKey('test-api-key'); // so that the CDP API needs a key, not a session
    // a token old enough to be renewed (same session id in the fresh one)
    stale = { Cookie: store.cookieName + '=' + signSession(store.data.session, 'admin', SESSION_TTL_MS, Date.now() - SESSION_RENEW_AFTER_MS - 1000) };
  } });
  const renewed = cookieOf(await api('POST', 'renew', {}, stale));
  const other = cookieOf(await api('POST', 'login', credentials));
  const [ended, kept] = await Promise.all([watch(socket, renewed), watch(socket, other)]);
  assert.ok([ended, kept].every(res => res.statusCode === 200));

  const loggedOut = await api('POST', 'logout', {}, renewed);
  assert.equal(loggedOut.status, 200);
  assert.match(loggedOut.headers['set-cookie'][0], /Max-Age=0/);
  if (!ended.readableEnded) await once(ended, 'end'); // the owner closes its WebSockets
  assert.match(logs(), /"admin" signed out from/);
  for (const headers of [renewed, stale]) {
    assert.equal((await get('/check/web', headers)).status, 401);
    assert.equal((await get('/', headers)).status, 401); // the login form in place
    assert.match((await get('/', headers)).text, /data-mode="login"/);
    assert.equal((await api('POST', 'renew', {}, headers)).status, 401);
    assert.equal((await get('/api/watch', headers)).status, 401);
    assert.equal((await get('/api/state', headers)).json().authorized, false);
    assert.equal((await get('/check/cdp', headers)).status, 401); // a session never opened the CDP API
  }
  assert.equal((await get('/check/cdp', { 'X-API-Key': 'test-api-key' })).status, 204);
  // the account's other session is untouched
  assert.equal((await get('/check/web', other)).status, 204);
  assert.equal((await get('/api/state', other)).json().authorized, true);
  assert.equal((await api('POST', 'renew', {}, other)).status, 200);
  assert.equal(kept.readableEnded, false);
  // a second logout, or one without a session, only clears the cookie
  for (const headers of [renewed, {}]) {
    const again = await api('POST', 'logout', {}, headers);
    assert.equal(again.status, 200);
    assert.match(again.headers['set-cookie'][0], /Max-Age=0/);
  }
  assert.equal((await get('/check/web', other)).status, 204);
  kept.destroy();
});

test('PUT api/apikey needs the apiKey field: left out it changes nothing, "" or null removes on purpose', async (t) => {
  const credentials = { username: 'admin', password: 'password1' };
  const { get, api, file } = await service(t);
  const session = cookieOf(await api('POST', 'setup', { code: CODE, ...credentials }));
  const put = (body, headers = session) => api('PUT', 'apikey', body, headers);
  const stored = () => JSON.parse(fs.readFileSync(file)).cdp;
  assert.equal((await put({ apiKey: 'first-key-123', currentPassword: credentials.password })).status, 200);
  const keyed = stored();
  assert.deepEqual(keyed, { apiKey: hashApiKey('first-key-123') });
  // without the field: refused once the password proved right; the key stays
  const missing = await put({ currentPassword: credentials.password });
  assert.equal(missing.status, 400);
  assert.equal(missing.json().code, 'apiKeyMissing');
  for (const proof of [{}, { currentPassword: 'wrong-pass' }]) assert.equal((await put(proof)).status, 403); // the proof comes first
  assert.deepEqual(stored(), keyed);
  assert.equal((await get('/check/cdp')).status, 401);
  // an anonymous request is refused before its body is looked at
  assert.equal((await put({}, {})).status, 401);
  // null removes, like ""
  assert.equal((await put({ apiKey: null, currentPassword: credentials.password })).status, 200);
  assert.equal(stored(), undefined);
  assert.equal((await get('/check/cdp')).status, 204);
  assert.equal((await put({ apiKey: 'second-key-123', currentPassword: credentials.password })).status, 200);
  assert.equal((await put({ apiKey: '', currentPassword: credentials.password })).status, 200);
  assert.equal((await get('/check/cdp')).status, 204);
});

test('without web login a key change needs the current key, and the apiKey field as well', async (t) => {
  const { get, api, file } = await service(t, { webLogin: false });
  assert.equal((await api('PUT', 'apikey', { apiKey: 'first-key-123' })).status, 200);
  const before = fs.readFileSync(file, 'utf8');
  assert.equal((await api('PUT', 'apikey', {})).status, 403);
  const missing = await api('PUT', 'apikey', { currentApiKey: 'first-key-123' });
  assert.equal(missing.status, 400);
  assert.equal(missing.json().code, 'apiKeyMissing');
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.equal((await get('/check/cdp')).status, 401);
  assert.equal((await api('PUT', 'apikey', { apiKey: null, currentApiKey: 'first-key-123' })).status, 200);
  assert.equal((await get('/check/cdp')).status, 204);
});

test('an unexpected failure is logged with its cause and answered generically, without the paths', { skip: process.getuid?.() === 0 && 'root writes into a directory without write permission' }, async (t) => {
  const credentials = { username: 'admin', password: 'password1' };
  const { get, api, dir, logs } = await service(t, { capture: true });
  fs.chmodSync(dir, 0o500); // the file cannot be written
  try {
    const result = await api('POST', 'setup', { code: CODE, ...credentials });
    assert.equal(result.status, 500);
    assert.deepEqual(result.json(), { error: 'internal error', code: 'internal' });
    for (const secret of [dir, 'EACCES', '.auth.json.tmp']) assert.equal(result.text.includes(secret), false, secret);
    assert.match(logs(), /EACCES/); // the operator gets the cause
    assert.match(logs(), /\.auth\.json\.tmp/);
    // the service goes on, and nothing half-written is in the way
    assert.equal((await get('/api/state')).json().setUp, false);
    assert.equal((await api('POST', 'login', credentials)).status, 409);
    fs.chmodSync(dir, 0o700);
    assert.equal((await api('POST', 'setup', { code: CODE, ...credentials })).status, 200);
    assert.deepEqual(fs.readdirSync(dir).sort(), ['auth.json', 'auth.sock']);
  } finally {
    fs.chmodSync(dir, 0o700);
  }
});

test('SIGTERM stops the service although connections linger: a watch on a keep-alive connection, and an idle one', { timeout: 8000 }, async (t) => {
  const credentials = { username: 'admin', password: 'password1' };
  const { api, socket, proc, exited } = await service(t, { async seed(file) {
    await new AuthStore(file).setup(credentials);
  } });
  const session = cookieOf(await api('POST', 'login', credentials));
  // What nginx and the gateway hold open: a keep-alive connection with
  // nothing in flight, and a stream owner's watch long poll on one (its
  // fetch keeps the connection once the response ended). The old handler
  // never saw server.close() finish: the watch's connection turned idle only
  // after close() had closed the idle ones, and nothing closed it after.
  const agent = new http.Agent({ keepAlive: true });
  t.after(() => agent.destroy());
  const poll = await new Promise((resolve, reject) => {
    http.get({ socketPath: socket, path: '/api/watch', headers: session, agent }, (res) => { res.resume(); resolve(res); }).on('error', reject);
  });
  assert.equal(poll.statusCode, 200);
  const idle = await new Promise((resolve, reject) => { // a second socket: the first is busy with the poll
    http.get({ socketPath: socket, path: '/api/state', agent }, (res) => { res.resume(); res.on('end', () => resolve(res)); }).on('error', reject);
  });
  assert.equal(idle.statusCode, 200);
  assert.equal(Object.values(agent.freeSockets).flat().length, 1); // the idle one, held open
  const pollClosed = new Promise((resolve) => poll.once('close', resolve));
  poll.on('error', () => {}); // the service may cut it off at the end of the grace

  const started = Date.now();
  proc.kill('SIGTERM');
  const [code, signal] = await exited;
  const waited = Date.now() - started;
  agent.destroy();
  assert.equal(code, 0, `exit code (signal ${signal}, after ${waited} ms)`);
  assert.ok(waited < 2500, `stopped after ${waited} ms`);
  await pollClosed;
});

test('the locked page names the configured credentials file, escaped, and shows errors by code', async (t) => {
  const subdir = 'a&b<c>';
  const { get, file } = await service(t, { subdir, seed: (f) => fs.writeFileSync(f, '{') });
  const page = await get('/page');
  assert.equal(page.status, 401);
  assert.match(page.text, /data-mode="broken"/);
  assert.match(page.text, new RegExp(`id="broken-msg">${file.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])}<\\/div>`));
  assert.doesNotMatch(page.text, /\/browser\/settings\/auth\.json/);
  assert.match(page.text, /<script src="\/__auth\/ui\.js"><\/script>/);
  assert.match(page.text, /data-base="\/__auth\/"/);
  // the page's own script parses, and translates by the code the API sends
  const inline = page.text.match(/<script>\n([\s\S]*?)<\/script>/)[1];
  assert.doesNotThrow(() => new vm.Script(inline));
  assert.match(inline, /AgenteneAuth\?\.errorText/);
  // a path with none of that is inserted as it is
  const plain = await get('/page', { 'X-Auth-Base': '/tools/__auth/' });
  assert.match(plain.text, /<script src="\/tools\/__auth\/ui\.js"><\/script>/);
  assert.match(plain.text, /data-base="\/tools\/__auth\/"/);
});

test('/check/cdp rate-limits repeated bad keys per IP and logs; concurrent login burst cannot bypass MAX_FAILURES', { timeout: 8000 }, async (t) => {
  const { get, api, logs } = await service(t, {
    capture: true,
    async seed(file) {
      const store = new AuthStore(file);
      await store.setup({ username: 'admin', password: 'password1' });
      store.setApiKey('secret-cdp-key');
    },
  });
  for (let i = 0; i < 10; i++) {
    assert.equal((await get('/check/cdp', { 'X-Real-IP': '10.0.0.1', 'X-API-Key': 'wrong-key' })).status, 401);
  }
  // 11th attempt from the same IP is throttled (403 -> nginx returns 429 JSON), while another IP still works
  assert.equal((await get('/check/cdp', { 'X-Real-IP': '10.0.0.1', 'X-API-Key': 'secret-cdp-key' })).status, 403);
  assert.equal((await get('/check/cdp', { 'X-Real-IP': '10.0.0.2', 'X-API-Key': 'secret-cdp-key' })).status, 204);
  assert.match(logs(), /CDP API key rate-limited/);

  // 14 concurrent bad logins from one IP: at most 10 reach scrypt (401), the rest are rejected immediately with 429
  const burst = await Promise.all(Array.from({ length: 14 }, () =>
    api('POST', 'login', { username: 'admin', password: 'wrong' }, { 'X-Real-IP': '10.0.0.3' })));
  const codes = burst.map((r) => r.status);
  assert.equal(codes.filter((c) => c === 401).length, 10);
  assert.equal(codes.filter((c) => c === 429).length, 4);
});

test('sameOrigin enforces scheme via X-Forwarded-Proto and normalizes Host casing / default ports', async (t) => {
  const { api } = await service(t, {
    async seed(file) { await new AuthStore(file).setup({ username: 'admin', password: 'password1' }); },
  });
  const login = { username: 'admin', password: 'password1' };
  // cross-scheme (HTTP origin against HTTPS request) and empty Origin are refused
  assert.equal((await api('POST', 'login', login, { Host: 'example.com', 'X-Forwarded-Proto': 'https', Origin: 'http://example.com' })).status, 403);
  assert.equal((await api('POST', 'login', login, { Host: 'example.com', 'X-Forwarded-Proto': 'https', Origin: '' })).status, 403);
  // uppercase Host and explicit default port :443 are accepted
  assert.equal((await api('POST', 'login', login, { Host: 'EXAMPLE.COM:443', 'X-Forwarded-Proto': 'https', Origin: 'https://example.com' })).status, 200);
});

test('a concurrent logout while PUT api/credentials hashes the new password prevents committing or resurrecting the session', { timeout: 8000 }, async (t) => {
  const credentials = { username: 'admin', password: 'password1' };
  const { get, api } = await service(t, {
    async seed(file) { await new AuthStore(file).setup(credentials); },
  });
  const session = cookieOf(await api('POST', 'login', credentials));
  // Fire PUT /api/credentials and an immediate logout from the same session:
  // logout runs synchronously (no scrypt), so it always lands before setLogin's
  // async scrypt finishes.
  const changePromise = api('PUT', 'credentials', {
    currentPassword: credentials.password, username: 'admin', password: 'password2',
  }, session);
  const logout = await api('POST', 'logout', {}, session);
  assert.equal(logout.status, 200);
  const change = await changePromise;
  assert.equal(change.status, 401);
  assert.equal(change.json().code, 'signInFirst');
  assert.equal(change.headers['set-cookie'], undefined);
  // Original credentials remain intact and the logged-out session stays invalid.
  assert.equal((await get('/check/web', session)).status, 401);
  assert.equal((await api('POST', 'login', credentials)).status, 200);
  assert.equal((await api('POST', 'login', { username: 'admin', password: 'password2' })).status, 401);
});
