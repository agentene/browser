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

async function service(t, { webLogin = true, seed } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auth-server-'));
  const file = path.join(dir, 'auth.json');
  const socket = path.join(dir, 'auth.sock');
  if (seed) await seed(file);
  const proc = spawn(process.execPath, [SERVER], {
    env: { ...process.env, AUTH_SOCKET: socket, AUTH_FILE: file, AUTH_SETUP_CODE: CODE, ENABLE_AUTH: String(webLogin), ENABLE_CDP: 'true' },
    stdio: 'ignore',
  });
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
      return { get, api, socket, file };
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
  const cookie = (response) => ({ Cookie: response.headers['set-cookie'][0].split(';')[0] });
  const viewer = cookie(await api('POST', 'login', credentials));
  const watch = (headers) => new Promise((resolve, reject) => {
    http.get({ socketPath: socket, path: '/api/watch', headers, agent: false }, (res) => {
      res.resume();
      resolve(res);
    }).on('error', reject);
  });
  const [kept, desktop, consolePage] = await Promise.all([watch(editor), watch(viewer), watch(viewer)]);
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
