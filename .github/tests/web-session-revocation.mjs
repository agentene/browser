// Run inside the disposable auth smoke container, through its public nginx,
// as a file with the tests mounted at /tests:
//   node /tests/web-session-revocation.mjs <username> <password> <websockets|webrtc>
// These connections have no page script to close them on the server's behalf.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from '/usr/local/lib/cdp-gateway/node_modules/ws/wrapper.mjs';
import { endpoints } from './lib/lib.mjs';

const { origin, consolePath, desktopPath } = endpoints();
const [username, password, expectedMode] = process.argv.slice(2);
const sockets = [];
// Every wait gets a budget of its own. One shared deadline for the whole
// script let the later waits of a slow — but healthy — run fail on time the
// earlier ones had used up.
const WAIT_MS = 10000;
const budget = () => AbortSignal.timeout(WAIT_MS);

async function account(method, endpoint, data, cookie = '') {
  const res = await fetch(origin + consolePath + '/__auth/api/' + endpoint, {
    method, headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(data), signal: budget(),
  });
  assert.equal(res.status, 200);
  return res.headers.get('set-cookie').split(';')[0];
}

async function connect(path, cookie) {
  const ws = new WebSocket(origin.replace('http:', 'ws:') + path, { headers: { Cookie: cookie }, origin });
  sockets.push(ws);
  await once(ws, 'open', { signal: budget() });
  if (path.endsWith('/signaling/')) {
    const reply = once(ws, 'message', { signal: budget() });
    ws.send('HELLO client {"client_type":"viewer","client_slot":-1}');
    const [message] = await reply;
    assert.equal(message.toString(), 'HELLO');
  }
  return ws;
}

try {
  const [editor, viewer] = await Promise.all([0, 1].map(() => account('POST', 'login', { username, password })));
  const status = await fetch(origin + desktopPath + '/api/status', { headers: { Cookie: editor }, signal: budget() });
  const { current_mode: mode } = await status.json();
  assert.equal(mode, expectedMode);
  const media = desktopPath + (mode === 'webrtc' ? '/api/webrtc/signaling/' : '/api/websockets');
  const paths = [media, consolePath + '/ws', consolePath + '/ws/session'];
  if (process.env.ENABLE_CDP !== 'false') paths.push(consolePath + '/overlay');
  const revoked = await Promise.all(paths.map(path => connect(path, viewer)));
  const kept = await connect(consolePath + '/ws/session', editor);
  // Selkies debounces data connections from the same address for 500 ms.
  if (mode === 'websockets') await delay(600);
  const keptMedia = await connect(media, editor);
  const closed = Promise.all(revoked.map(ws => once(ws, 'close', { signal: budget() })));
  const saved = await account('PUT', 'credentials', { currentPassword: password, username, password }, editor);
  const [[mediaCloseCode]] = await closed;
  assert.equal(mediaCloseCode, 1008);
  for (const ws of [kept, keptMedia]) {
    const pong = once(ws, 'pong', { signal: budget() });
    ws.ping();
    await pong;
  }
  for (const [cookie, expected] of [[viewer, 401], [saved, 200]]) {
    const res = await fetch(origin + desktopPath + '/', { headers: { Cookie: cookie }, signal: budget() });
    assert.equal(res.status, expected);
    if (expected === 401) assert.match(await res.text(), /data-mode="login"/);
  }
  console.log(`Live session revocation OK (${mode})`);
} finally {
  for (const ws of sockets) ws.terminate();
}
