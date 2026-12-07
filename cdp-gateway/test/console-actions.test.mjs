import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { test } from 'node:test';
import { consoleRoute } from '../src/routes-console.mjs';
import { contexts } from '../src/contexts.mjs';
import { handleConsoleHttp } from '../src/http.mjs';
import { mainBrowser } from '../src/main-browser.mjs';

async function request(method, path, headers = { 'x-cdp-console': '1' }) {
  const res = { writeHead(status) { this.status = status; }, end(body) { this.body = JSON.parse(body); } };
  await consoleRoute({ method, headers }, res, new URL(`http://gateway/console/api/${path}`));
  return res;
}

// The whole console HTTP front (http.mjs): what a client is answered in the end.
async function http(method, url, { headers = { 'x-cdp-console': '1' }, restart } = {}) {
  const req = Object.assign(new EventEmitter(), { method, headers, url });
  const res = { status: null, headers: null, body: undefined,
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    // a JSON answer as an object, anything else (a script, a page) as it came
    end(body) { this.body = typeof body === 'string' && this.headers['Content-Type'].startsWith('application/json') ? JSON.parse(body) : body; } };
  await handleConsoleHttp(req, res, restart);
  return res;
}

test('console actions reject writes without the console header', async () => {
  assert.equal((await request('POST', 'browsers', {})).status, 403);
  assert.equal((await request('DELETE', 'main/tabs/a', {})).status, 403);
});

test('tab closure checks the named browser and page type before sending close', async () => {
  const calls = [];
  mainBrowser.state = 'running';
  mainBrowser.pipe = { async call(method, { targetId }) {
    calls.push([method, targetId]);
    if (method === 'Target.getTargetInfo') {
      if (targetId === 'missing') throw new Error('missing');
      return { targetInfo: { type: targetId === 'worker' ? 'worker' : 'page' } };
    }
    return { success: targetId !== 'refused' };
  } };
  try {
    assert.equal((await request('DELETE', 'context-missing/tabs/page')).status, 404);
    assert.equal((await request('DELETE', 'main/tabs/missing')).status, 404);
    assert.equal((await request('DELETE', 'main/tabs/worker')).status, 404);
    assert.equal((await request('DELETE', 'main/tabs/page')).status, 200);
    assert.equal((await request('DELETE', 'main/tabs/refused')).status, 409);
    assert.deepEqual(calls.filter(([m]) => m === 'Target.closeTarget'), [['Target.closeTarget', 'page'], ['Target.closeTarget', 'refused']]);
  } finally { mainBrowser.state = 'stopped'; mainBrowser.pipe = null; }
});

test('console creation opens a blank page and cleans up a failed creation', async () => {
  const original = contexts.create;
  let fail = false, destroyed = false;
  contexts.create = async (owner) => {
    assert.equal(owner, 'console');
    return { name: 'context-test', pipe: { async call(method, params) {
      assert.equal(method, 'Target.createTarget');
      assert.deepEqual(params, { url: 'about:blank' });
      if (fail) throw new Error('startup failed');
    } }, async destroy() { destroyed = true; } };
  };
  try {
    assert.equal((await request('POST', 'browsers')).status, 201);
    assert.equal(destroyed, false);
    fail = true;
    await assert.rejects(request('POST', 'browsers'), /startup failed/);
    assert.equal(destroyed, true);
    assert.equal((await request('PUT', 'browsers')).status, 405);
  } finally { contexts.create = original; }
});

test('disabled console actions advertise no controls and refuse both writes', () => {
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { consoleRoute } from ${JSON.stringify(new URL('../src/routes-console.mjs', import.meta.url).href)};
    for (const [method, path, expected] of [['GET', 'browsers', 200], ['POST', 'browsers', 403], ['DELETE', 'main/tabs/a', 403]]) {
      const res = { writeHead(status) { assert.equal(status, expected); }, end(body) {
        if (method === 'GET') assert.equal(JSON.parse(body).enabled, false);
      } };
      await consoleRoute({ method, headers: { 'x-cdp-console': '1' } }, res, new URL('http://gateway/console/api/' + path));
    }
  `], { env: { ...process.env, CDP_CONSOLE_ACTIONS: 'false' } });
});

test('an action that cannot happen is a 409 carrying its reason; a fault of the gateway stays a 502', async (t) => {
  const reason = 'CDP context limit reached (4); no hibernatable browser: context-1: a direct page connection is attached';
  let mock = t.mock.method(contexts, 'create', async () => { throw new Error(reason); });
  let res = await http('POST', '/console/api/browsers');
  assert.equal(res.status, 409);
  assert.deepEqual(res.body, { error: reason });
  mock.mock.restore();

  mock = t.mock.method(mainBrowser, 'ensure', async () => { throw new Error('chromium did not answer on its DevTools pipe within 15s, see /tmp/chromium.log'); });
  res = await http('POST', '/console/api/main/start');
  assert.equal(res.status, 409);
  assert.match(res.body.error, /did not answer on its DevTools pipe within 15s/);
  mock.mock.restore();

  // a focus whose wake fails (its page did not come back)
  mock = t.mock.method(contexts, 'get', (name) => (name === 'context-2' ? { async wake() { throw new Error('restored page did not become ready'); } } : undefined));
  res = await http('POST', '/console/api/context-2/focus');
  assert.equal(res.status, 409);
  assert.equal(res.body.error, 'restored page did not become ready');
  mock.mock.restore();

  // not a reason but a bug: nothing of it reaches the client as if it were one
  mock = t.mock.method(contexts, 'create', async () => { throw new TypeError('undefined is not a function'); });
  res = await http('POST', '/console/api/browsers');
  assert.equal(res.status, 502);
  assert.deepEqual(res.body, { error: 'the browser did not answer' });
  mock.mock.restore();
});

test('a tab id that is not URI text is a 400, one the browser no longer knows a 404 — neither a 502', async (t) => {
  let res = await http('DELETE', '/console/api/main/tabs/%E0%A4%A');
  assert.equal(res.status, 400);
  assert.equal(res.body.error, 'malformed tab id');
  // the id a console kept from before a wake: the gateway cannot translate it
  const mock = t.mock.method(contexts, 'get', (name) => (name === 'context-2'
    ? { state: 'running', physicalTarget() { throw new Error('stale or unknown target id after context restoration'); } } : undefined));
  res = await http('DELETE', '/console/api/context-2/tabs/old-tab');
  assert.equal(res.status, 404);
  assert.equal(res.body.error, 'tab not found in this browser');
  mock.mock.restore();
});

test('static scripts are stored but validated: no-cache with a strong ETag, and a 304 when it matches', async () => {
  const first = await http('GET', '/console/panel.js', { headers: {} });
  assert.equal(first.status, 200);
  assert.equal(first.headers['Content-Type'], 'text/javascript; charset=UTF-8');
  assert.equal(first.headers['Cache-Control'], 'no-cache');
  assert.match(first.headers.ETag, /^"[0-9a-f]{64}"$/);
  assert.deepEqual(first.body, fs.readFileSync(new URL('../panel.js', import.meta.url)));
  const tag = first.headers.ETag;
  // the same tag, the weak one nginx sends once it compressed, in a list, or *
  for (const candidate of [tag, `W/${tag}`, `"other", ${tag}`, '*']) {
    const again = await http('GET', '/console/panel.js', { headers: { 'if-none-match': candidate } });
    assert.equal(again.status, 304, candidate);
    assert.equal(again.body, undefined, 'no body with a 304');
    assert.equal(again.headers.ETag, tag);
  }
  assert.equal((await http('GET', '/console/panel.js', { headers: { 'if-none-match': '"something else"' } })).status, 200, 'another script: sent again');
  // only a GET or a HEAD is answered with a 304
  assert.equal((await http('POST', '/console/panel.js', { headers: { 'x-cdp-console': '1', 'if-none-match': tag } })).status, 200);
  // every other script of the list the same way: its own bytes under its own tag
  for (const file of ['i18n.js', 'settings-ui.js', 'console-ui.js', 'overlay.js']) {
    const script = await http('GET', `/console/${file}`, { headers: {} });
    assert.equal(script.status, 200, file);
    assert.equal(script.headers['Content-Type'], 'text/javascript; charset=UTF-8', file);
    assert.equal(script.headers['Cache-Control'], 'no-cache', file);
    assert.match(script.headers.ETag, /^"[0-9a-f]{64}"$/, file);
    assert.deepEqual(script.body, fs.readFileSync(new URL(`../${file}`, import.meta.url)), file);
    assert.equal((await http('GET', `/console/${file}`, { headers: { 'if-none-match': script.headers.ETag } })).status, 304, file);
  }
  // the console itself is one script, which both of its surfaces load: the dashboard with a
  // tag, the sidebar (injected by nginx next to the shared scripts only) from beside itself
  assert.match(fs.readFileSync(new URL('../dashboard.html', import.meta.url), 'utf8'), /<script src="console-ui\.js"><\/script>/);
  assert.match(fs.readFileSync(new URL('../panel.js', import.meta.url), 'utf8'), /new URL\('console-ui\.js', BASE\)/);
  // API answers are still never stored
  const api = await http('GET', '/console/api/settings', { headers: {} });
  assert.equal(api.headers['Cache-Control'], 'no-store');
  assert.equal(api.headers.ETag, undefined);
  // and the entry page keeps what it had
  const page = await http('GET', '/console/', { headers: {} });
  assert.equal(page.headers['Cache-Control'], 'no-store');
  assert.equal(page.headers.ETag, undefined);
});
