import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { consoleRoute } from '../src/routes-console.mjs';
import { createShutdown } from '../src/shutdown.mjs';

async function request(method, { headers = { 'x-cdp-console': '1' }, restart } = {}) {
  const res = Object.assign(new EventEmitter(), {
    writeHead(status) { this.status = status; },
    end(body) { this.body = JSON.parse(body); },
  });
  await consoleRoute({ method, headers }, res, new URL('http://gateway/console/api/restart'), restart);
  return res;
}

test('restart advertises availability and requires a POST with the console header', async () => {
  assert.deepEqual((await request('GET')).body, { enabled: true });
  assert.equal((await request('POST', { headers: {} })).status, 403);
  assert.equal((await request('DELETE')).status, 405);
  assert.equal((await request('POST')).status, 503);
});

test('restart is requested only after the accepted response finishes', async () => {
  let called = 0;
  const res = await request('POST', { restart: () => { called++; } });
  assert.equal(res.status, 202);
  assert.deepEqual(res.body, { ok: true });
  assert.equal(called, 0);
  res.emit('finish');
  await new Promise((resolve) => setImmediate(resolve));
  res.emit('finish');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(called, 1);
});

test('disabled restart advertises no button and rejects the write', () => {
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { consoleRoute } from ${JSON.stringify(new URL('../src/routes-console.mjs', import.meta.url).href)};
    for (const method of ['GET', 'POST']) {
      const res = { writeHead(status) { assert.equal(status, method === 'GET' ? 200 : 403); }, end(body) {
        if (method === 'GET') assert.equal(JSON.parse(body).enabled, false);
      } };
      await consoleRoute({ method, headers: { 'x-cdp-console': '1' } }, res,
        new URL('http://gateway/console/api/restart'), () => assert.fail('must not restart'));
    }
  `], { env: { ...process.env, CDP_CONSOLE_RESTART: 'false' } });
});

test('concurrent shutdowns drain connections once and wait for every browser', async () => {
  const calls = [];
  let finishMain, finishContext;
  const main = new Promise((r) => { finishMain = r; });
  const context = new Promise((r) => { finishContext = r; });
  const shutdown = createShutdown({
    servers: ['console', 'cdp'].map((name) => ({ listening: true, close(done) { calls.push(name); done(); } })),
    sockets: new Set([{ destroy() { calls.push('socket'); } }]),
    contexts: {
      size: 1,
      close() { calls.push('contexts'); },
      values() { return [{ destroy() { return context; } }]; },
    },
    mainBrowser: { close() { calls.push('main'); return main; } },
    exit: (code) => calls.push(code),
  });
  const first = shutdown('console restart');
  assert.equal(shutdown('SIGTERM'), first);
  assert.deepEqual(calls, ['contexts', 'main', 'console', 'cdp', 'socket']);
  finishContext();
  await Promise.resolve();
  assert.equal(calls.includes(0), false);
  finishMain();
  await first;
  assert.deepEqual(calls, ['contexts', 'main', 'console', 'cdp', 'socket', 0]);
});

test('a failed context cleanup does not skip the main browser or prevent exit', async () => {
  let mainClosed = false, exitCode;
  const shutdown = createShutdown({
    servers: [{ listening: true, close(done) { done(); } }], sockets: [],
    contexts: { size: 1, close() {}, values: () => [{ destroy: async () => { throw new Error('cleanup failed'); } }] },
    mainBrowser: { async close() { mainClosed = true; } },
    exit: (code) => { exitCode = code; },
  });
  await shutdown('console restart');
  assert.equal(mainClosed, true);
  assert.equal(exitCode, 1);
});

test('a shutdown asked for by an uncaught exception never exits cleanly, even when the cleanup does', async () => {
  const calls = [];
  const parts = { servers: [], sockets: [], contexts: { size: 0, close() {}, values: () => [] }, mainBrowser: { async close() {} }, exit: (code) => calls.push(code) };
  await createShutdown(parts)('uncaught exception', { crash: true });
  assert.deepEqual(calls, [1], 'a clean cleanup after a crash is still a failed exit');
  // one already under way for another reason is ended the same way
  const shutdown = createShutdown(parts);
  const first = shutdown('SIGTERM');
  assert.equal(shutdown('uncaught exception', { crash: true }), first);
  await first;
  assert.deepEqual(calls, [1, 1]);
});

test('the gateway survives a floating rejection (logged) and ends an uncaught exception the orderly way, non-zero', { timeout: 30000 }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cdp-gateway-'));
  try {
    // settings-only mode: the gateway needs no chromium, only its console socket
    let ended;
    try {
      execFileSync(process.execPath, ['--input-type=module', '-e', `
        import { startGateway } from ${JSON.stringify(new URL('../src/server.mjs', import.meta.url).href)};
        await startGateway();
        Promise.reject(new Error('floating in the mux')); // nobody awaits it
        setTimeout(() => process.stdout.write('STILL ALIVE\\n'), 200);
        setTimeout(() => { throw new Error('boom in a timer'); }, 400);
      `], { env: { ...process.env, CDP_GATEWAY_BROWSER_ENABLED: 'false', CONSOLE_SOCKET: path.join(dir, 'console.sock') }, encoding: 'utf8', timeout: 20000 });
      ended = null;
    } catch (err) { ended = err; }
    assert.ok(ended, 'the process exited by itself');
    assert.equal(ended.status, 1, 'non-zero, whatever its cleanup achieved');
    const out = ended.stdout;
    assert.match(out, /listening on /);
    assert.match(out, /unhandled rejection: .*floating in the mux/);
    assert.match(out, /STILL ALIVE/, 'a floating rejection did not end the process');
    assert.match(out, /uncaught exception: .*boom in a timer/);
    // the browsers are closed first, the way a signal closes them
    assert.match(out, /uncaught exception: closing the gateway and 0 context\(s\)/);
    assert.ok(out.indexOf('uncaught exception: Error: boom in a timer') < out.indexOf('uncaught exception: closing the gateway'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
