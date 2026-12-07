import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import WebSocket, { WebSocketServer } from 'ws';
import { createDesktopStreamServer } from '../src/desktop-stream.mjs';
import { closeServers, listenAll } from '../src/listeners.mjs';

async function fixture(t, upgrade) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'desktop-stream-'));
  const authPath = path.join(dir, 'auth.sock'), nativePath = path.join(dir, 'selkies.sock');
  const relayPath = path.join(dir, 'desktop-ws.sock');
  let watch;
  const auth = http.createServer((req, res) => {
    assert.equal(req.url, '/api/watch');
    assert.equal(req.headers.cookie, 'session=viewer');
    watch = res;
    res.writeHead(200);
    res.flushHeaders();
  });
  const native = http.createServer().on('upgrade', upgrade);
  const relay = createDesktopStreamServer(nativePath, authPath);
  const listeners = [{ server: auth, path: authPath }, { server: native, path: nativePath }, { server: relay, path: relayPath }];
  const sockets = new Set();
  for (const { server } of listeners) server.on('connection', socket => sockets.add(socket));
  t.after(async () => {
    await closeServers([relay, native, auth], sockets);
    await fs.rm(dir, { recursive: true, force: true });
  });
  await listenAll(listeners, sockets);
  return {
    revoke: () => watch.end(),
    connect: () => new WebSocket('ws://desktop.example/tools/desktop/api/socket?display=one:two', ['other', 'selkies'], {
      createConnection: () => net.createConnection(relayPath), autoPong: false,
      origin: 'http://desktop.example', headers: { Cookie: 'session=viewer' },
    }),
  };
}

test('the desktop relay preserves negotiated protocol, early frames, binary input and end-to-end ping/pong', { timeout: 5000 }, async t => {
  const wss = new WebSocketServer({ noServer: true, autoPong: false, handleProtocols: () => 'selkies' });
  let native;
  const relay = await fixture(t, (req, socket, head) => {
    assert.equal(req.url, '/tools/desktop/api/socket?display=one:two');
    assert.equal(req.headers.host, 'desktop.example');
    assert.equal(req.headers.origin, 'http://desktop.example');
    wss.handleUpgrade(req, socket, head, ws => { native = ws; ws.send('ready'); });
  });
  const viewer = relay.connect();
  const [greeting, binary] = await once(viewer, 'message');
  assert.equal(viewer.protocol, 'selkies');
  assert.equal(greeting.toString(), 'ready');
  assert.equal(binary, false);
  const received = once(native, 'message');
  const data = Buffer.from([0, 255, 127, 254]);
  viewer.send(data);
  assert.deepEqual(await received, [data, true]);
  const pong = once(native, 'pong');
  viewer.once('ping', payload => viewer.pong(Buffer.concat([payload, data])));
  native.ping('measure');
  assert.deepEqual(await pong, [Buffer.concat([Buffer.from('measure'), data])]);
  const closed = [once(viewer, 'close'), once(native, 'close')];
  relay.revoke();
  for (const [code] of await Promise.all(closed)) assert.equal(code, 1008);
});

test('a credential change cancels an upstream handshake before granting the viewer a 101', { timeout: 5000 }, async t => {
  const pending = Promise.withResolvers();
  const relay = await fixture(t, (_req, socket) => {
    socket.resume();
    socket.on('end', () => socket.end());
    pending.resolve(once(socket, 'close'));
    relay.revoke();
  });
  const viewer = relay.connect();
  viewer.on('error', () => {});
  const [, response] = await once(viewer, 'unexpected-response');
  assert.equal(response.statusCode, 401);
  response.resume();
  viewer.terminate();
  await pending.promise;
});

test('a native refusal preserves its status and Retry-After', { timeout: 5000 }, async t => {
  const relay = await fixture(t, (_req, socket) => {
    socket.end('HTTP/1.1 503 Service Unavailable\r\nRetry-After: 3\r\nContent-Length: 0\r\n\r\n');
  });
  const viewer = relay.connect();
  viewer.on('error', () => {});
  const [, response] = await once(viewer, 'unexpected-response');
  assert.equal(response.statusCode, 503);
  assert.equal(response.headers['retry-after'], '3');
  response.resume();
  viewer.terminate();
});
