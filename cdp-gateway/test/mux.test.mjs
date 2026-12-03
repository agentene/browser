// Mux pass-through against a fake main chromium (node --test), reached the
// way the Mux reaches a browser's pipe (fake-upstream.mjs). Isolated
// contexts need a real chromium; the e2e smoke tests in ci.yaml cover those.

import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { after, before, test } from 'node:test';
import WebSocket, { WebSocketServer } from 'ws';
import { REFUSED_MESSAGE } from '../src/browser-exit.mjs';
import { INTERNAL_ID_BASE } from '../src/config.mjs';
import { contexts } from '../src/contexts.mjs';
import { contextWindowId, Mux, openMuxes } from '../src/mux.mjs';
import { fromJsonVersion, rememberVersion } from '../src/version.mjs';
import { wsConnection } from './fake-upstream.mjs';

// The fake main browser: answers every command, fails disposals of unknown
// contexts like chromium does, and records what it got.
let server;
let mainUrl;
const received = [];
const rawReceived = []; // the frames as they came, for re-serialization checks
const arrivals = []; // [upstream, method, sessionId] across both fake chromiums, in arrival order

// What the fake main answers the list commands with (its "own" targets).
// Each fake chromium's only window: id 1 in both, told apart by its bounds.
const MAIN_BOUNDS = { left: 0, top: 0, width: 1920, height: 1080, windowState: 'normal' };
const CTX_BOUNDS = { left: 0, top: 0, width: 1280, height: 720, windowState: 'normal' };

const MAIN_TARGET_INFOS = [{ targetId: 'MT1', type: 'page', url: 'about:main', attached: false, browserContextId: 'MAINCTX' }];

before(async () => {
  server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await once(server, 'listening');
  mainUrl = `ws://127.0.0.1:${server.address().port}/devtools/browser/fake`;
  server.on('connection', (ws) => {
    ws.on('message', (data) => {
      rawReceived.push(data.toString());
      const msg = JSON.parse(data.toString());
      received.push(msg);
      arrivals.push(['main', msg.method, msg.sessionId]);
      if (msg.method === 'Test.hang') {
        // never answered: a command in flight when the browser goes
      } else if (msg.method === 'Test.delayed') {
        // answered late: after anything asked of it meanwhile
        setTimeout(() => ws.send(JSON.stringify({ id: msg.id, result: { delayed: true } })), 30);
      } else if (msg.method === 'Target.disposeBrowserContext') {
        ws.send(JSON.stringify({ id: msg.id, error: { code: -32602, message: 'Failed to find context with id' } }));
      } else if (msg.method === 'Target.attachToTarget') {
        ws.send(JSON.stringify({ method: 'Target.attachedToTarget', params: { sessionId: 'S1', targetInfo: { targetId: msg.params.targetId, type: 'page' } } }));
        ws.send(JSON.stringify({ id: msg.id, result: { sessionId: 'S1' } }));
      } else if (msg.method === 'Target.attachToBrowserTarget') {
        ws.send(JSON.stringify({ id: msg.id, sessionId: msg.sessionId, result: { sessionId: 'MAINB' } }));
      } else if (msg.method === 'Target.getTargets') {
        ws.send(JSON.stringify({ id: msg.id, result: { targetInfos: MAIN_TARGET_INFOS } }));
      } else if (msg.method === 'Target.getBrowserContexts') {
        ws.send(JSON.stringify({ id: msg.id, result: { browserContextIds: ['MAINCTX'], defaultBrowserContextId: 'MAINDEFAULT' } }));
      } else if (msg.method === 'Browser.getWindowForTarget') {
        // chromium numbers its windows from 1: the main's first is 1, like the context's
        ws.send(JSON.stringify({ id: msg.id, sessionId: msg.sessionId, result: { windowId: 1, bounds: MAIN_BOUNDS } }));
      } else if (msg.method === 'Browser.getWindowBounds') {
        ws.send(JSON.stringify(msg.params.windowId === 1
          ? { id: msg.id, sessionId: msg.sessionId, result: { bounds: MAIN_BOUNDS } }
          : { id: msg.id, sessionId: msg.sessionId, error: { code: -32000, message: 'Browser window not found' } }));
      } else {
        ws.send(JSON.stringify({ id: msg.id, sessionId: msg.sessionId, result: { echo: msg.method } }));
      }
    });
  });
});

after(() => server.close());

// A client WebSocket as the Mux sees it.
class FakeClient extends EventEmitter {
  readyState = WebSocket.OPEN;
  inbox = [];
  waiters = [];

  send(text) {
    const msg = JSON.parse(text);
    const i = this.waiters.findIndex((w) => w.match(msg));
    if (i >= 0) this.waiters.splice(i, 1)[0].resolve(msg);
    else this.inbox.push(msg);
  }

  next(match) {
    const i = this.inbox.findIndex(match);
    if (i >= 0) return Promise.resolve(this.inbox.splice(i, 1)[0]);
    return new Promise((resolve) => this.waiters.push({ match, resolve }));
  }

  command(msg) {
    this.emit('message', Buffer.from(JSON.stringify(msg)));
    return this.next((m) => m.id === msg.id);
  }

  close() {
    this.readyState = WebSocket.CLOSED;
    this.emit('close');
  }
}

test('default-context traffic goes to main as the command the check read', async () => {
  const client = new FakeClient();
  new Mux(client, 'test', await wsConnection(mainUrl));
  assert.deepEqual(await client.command({ id: 1, method: 'Browser.getVersion', params: {} }), { id: 1, result: { echo: 'Browser.getVersion' } });
  assert.deepEqual(received.find((m) => m.id === 1), { id: 1, method: 'Browser.getVersion', params: {} });
  client.close();
});

test('sessions attached on main stay on main', async () => {
  const client = new FakeClient();
  const mux = new Mux(client, 'test', await wsConnection(mainUrl));
  try {
    const attached = client.next((m) => m.method === 'Target.attachedToTarget');
    assert.equal((await client.command({ id: 2, method: 'Target.attachToTarget', params: { targetId: 'T1', flatten: true } })).result.sessionId, 'S1');
    await attached;
    // only context sessions are tracked; anything else is main's
    assert.equal(mux.sessionTarget.size, 0);
    const ev = await client.command({ id: 3, sessionId: 'S1', method: 'Runtime.evaluate', params: { expression: '1' } });
    assert.deepEqual(ev, { id: 3, sessionId: 'S1', result: { echo: 'Runtime.evaluate' } });
  } finally {
    client.close();
  }
});

test('client ids in the gateway\'s own id range still get their replies', async () => {
  const client = new FakeClient();
  new Mux(client, 'test', await wsConnection(mainUrl));
  try {
    const id = INTERNAL_ID_BASE + 5;
    assert.deepEqual(await client.command({ id, method: 'Browser.getVersion', params: {} }), { id, result: { echo: 'Browser.getVersion' } });
  } finally {
    client.close();
  }
});

test('main chromium replies are passed on as they came while nothing is awaited', async () => {
  const client = new FakeClient();
  const mux = new Mux(client, 'test', await wsConnection(mainUrl));
  try {
    const big = 'x'.repeat(1024 * 1024);
    const reply = await client.command({ id: 8, method: 'Runtime.evaluate', params: { expression: big } });
    assert.deepEqual(reply, { id: 8, result: { echo: 'Runtime.evaluate' } });
    assert.equal(received.find((m) => m.id === 8).params.expression.length, big.length);
    assert.equal(mux.mainPending.size + mux.contextPending.size, 0);
  } finally {
    client.close();
  }
});

// --- isolated contexts, with contexts.create() stubbed: a fake context
// chromium instead of a real one -------------------------------------------
let contextServer;
let contextUrl;
const contextReceived = []; // what the fake context chromium got

// What the fake context answers with: its default context's page, under the
// id the gateway must never let a client see (CTXDEFAULT).
const CTX_TARGET_INFOS = [{ targetId: 'CT1', type: 'page', url: 'about:ctx', attached: true, browserContextId: 'CTXDEFAULT' }];
const CTX_RESULTS = {
  'Target.createBrowserContext': { browserContextId: 'INNER1' },
  'Target.createTarget': { targetId: 'CT1' },
  'Target.attachToBrowserTarget': { sessionId: 'CTXB' },
  'Target.getTargets': { targetInfos: CTX_TARGET_INFOS },
  'Target.getTargetInfo': { targetInfo: CTX_TARGET_INFOS[0] },
  'Browser.getWindowForTarget': { windowId: 1, bounds: CTX_BOUNDS },
};

before(async () => {
  contextServer = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await once(contextServer, 'listening');
  contextUrl = `ws://127.0.0.1:${contextServer.address().port}/devtools/browser/ctx`;
  contextServer.on('connection', (ws) => {
    ws.on('message', (data) => {
      const msg = JSON.parse(data.toString());
      contextReceived.push(msg);
      arrivals.push(['context', msg.method, msg.sessionId]);
      // like chromium: a detach reports the session gone before its reply
      if (msg.method === 'Target.detachFromTarget') {
        ws.send(JSON.stringify({ method: 'Target.detachedFromTarget', params: { sessionId: msg.params.sessionId } }));
      }
      // a page session attached on the root connection, as chromium reports it
      if (msg.method === 'Target.attachToTarget' && !msg.sessionId) {
        ws.send(JSON.stringify({ method: 'Target.attachedToTarget', params: { sessionId: 'CS1', targetInfo: { ...CTX_TARGET_INFOS[0] }, waitingForDebugger: false } }));
        ws.send(JSON.stringify({ id: msg.id, result: { sessionId: 'CS1' } }));
        return;
      }
      if (msg.method === 'Browser.getWindowBounds') {
        ws.send(JSON.stringify(msg.params.windowId === 1
          ? { id: msg.id, sessionId: msg.sessionId, result: { bounds: CTX_BOUNDS } }
          : { id: msg.id, sessionId: msg.sessionId, error: { code: -32000, message: 'Browser window not found' } }));
        return;
      }
      ws.send(JSON.stringify({ id: msg.id, sessionId: msg.sessionId, result: CTX_RESULTS[msg.method] ?? {} }));
    });
  });
});
after(() => contextServer.close());

function stubContexts(onCreate = () => {}) {
  const made = [];
  const realCreate = contexts.create;
  contexts.create = async (clientAddr, options) => {
    const context = {
      name: `context-${made.length + 1}`,
      options,
      destroyed: false,
      mux: null,
      pipe: { connect: () => wsConnection(contextUrl) },
      async destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        this.mux?.contextGone(this);
      },
    };
    made.push(context);
    await new Promise((resolve) => setTimeout(resolve, 20)); // a startup takes a while
    onCreate(context);
    return context;
  };
  return { made, restore: () => { contexts.create = realCreate; } };
}

test('concurrent createBrowserContext: one context chromium, the second inside it', async () => {
  const stub = stubContexts();
  const client = new FakeClient();
  new Mux(client, 'test', await wsConnection(mainUrl));
  try {
    const [first, second] = await Promise.all([
      client.command({ id: 20, method: 'Target.createBrowserContext', params: {} }),
      client.command({ id: 21, method: 'Target.createBrowserContext', params: {} }),
    ]);
    assert.equal(stub.made.length, 1, 'only one context chromium started');
    assert.match(first.result.browserContextId, /^CONTEXT1/);
    assert.deepEqual(second.result, { browserContextId: 'INNER1' });
  } finally {
    client.close();
    stub.restore();
  }
  assert.equal(stub.made[0].destroyed, true, 'destroyed with its client');
});

test('the proxy of a createBrowserContext goes to the context chromium it starts', async () => {
  const stub = stubContexts();
  const client = new FakeClient();
  new Mux(client, 'test', await wsConnection(mainUrl));
  try {
    const answer = await client.command({ id: 25, method: 'Target.createBrowserContext', params: { proxyServer: 'http://proxy:3128', proxyBypassList: '<-loopback>' } });
    assert.match(answer.result.browserContextId, /^CONTEXT1/);
    assert.deepEqual(stub.made[0].options, { proxyServer: 'http://proxy:3128', proxyBypassList: '<-loopback>' });
  } finally {
    client.close();
    stub.restore();
  }
});

test('a client leaving while its context starts leaves no context behind', async () => {
  const client = new FakeClient();
  // the client goes away right after the chromium is up, while the gateway
  // still opens its connection to it
  const stub = stubContexts(() => setImmediate(() => client.close()));
  const mux = new Mux(client, 'test', await wsConnection(mainUrl));
  try {
    client.emit('message', Buffer.from(JSON.stringify({ id: 30, method: 'Target.createBrowserContext', params: {} })));
    while (mux.attaching || !stub.made.length) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(stub.made.length, 1);
    assert.equal(stub.made[0].destroyed, true);
    assert.equal(mux.context, null);
  } finally {
    stub.restore();
  }
});

test('disposing an unknown context succeeds instead of failing', async () => {
  const client = new FakeClient();
  new Mux(client, 'test', await wsConnection(mainUrl));
  assert.deepEqual(await client.command({ id: 4, method: 'Target.disposeBrowserContext', params: { browserContextId: 'GONE' } }), { id: 4, result: {} });
  client.close();
});

test('setAutoAttach / setDiscoverTargets are remembered for a later context', async () => {
  const client = new FakeClient();
  const mux = new Mux(client, 'test', await wsConnection(mainUrl));
  const auto = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true };
  await client.command({ id: 5, method: 'Target.setAutoAttach', params: auto });
  await client.command({ id: 6, method: 'Target.setDiscoverTargets', params: { discover: true } });
  assert.deepEqual(mux.autoAttach, auto);
  assert.deepEqual(mux.discover, { discover: true });
  client.close();
});

test('a closed client closes its mux and the upstream connection', async () => {
  const client = new FakeClient();
  const before = openMuxes();
  const mux = new Mux(client, 'test', await wsConnection(mainUrl));
  assert.equal(openMuxes(), before + 1);
  await client.command({ id: 7, method: 'Browser.getVersion', params: {} });
  const upstreamGone = once(mux.main, 'close');
  client.close();
  await upstreamGone;
  assert.equal(mux.closed, true);
  assert.equal(openMuxes(), before);
});

test('Browser.close ends only this client\'s connection; the crash commands are refused', async () => {
  const client = new FakeClient();
  const mux = new Mux(client, 'test', await wsConnection(mainUrl));
  await client.command({ id: 40, method: 'Browser.getVersion', params: {} });
  assert.deepEqual(await client.command({ id: 41, method: 'Browser.crash', params: {} }),
    { id: 41, error: { code: -32000, message: `Browser.crash ${REFUSED_MESSAGE}` } });
  assert.equal(mux.closed, false);
  const closed = once(client, 'close');
  // on a browser-target session too
  assert.deepEqual(await client.command({ id: 42, sessionId: 'S9', method: 'Browser.close', params: {} }),
    { id: 42, sessionId: 'S9', result: {} });
  await closed;
  assert.equal(mux.closed, true);
  assert.ok(!received.some((m) => m.method === 'Browser.close' || m.method === 'Browser.crash'), 'never reached chromium');
});

test('Target.exposeDevToolsProtocol is refused and never reaches chromium', async () => {
  const client = new FakeClient();
  new Mux(client, 'test', await wsConnection(mainUrl));
  try {
    const answer = await client.command({ id: 45, method: 'Target.exposeDevToolsProtocol', params: { targetId: 'T', bindingName: 'cdp' } });
    assert.equal(answer.error.code, -32000);
    assert.match(answer.error.message, /exposeDevToolsProtocol refused/);
    assert.ok(!received.some((m) => m.method === 'Target.exposeDevToolsProtocol'), 'never reached chromium');
  } finally {
    client.close();
  }
});

test('a browser-target session keeps its command order while its stand-in opens', async () => {
  const stub = stubContexts();
  const client = new FakeClient();
  new Mux(client, 'test', await wsConnection(mainUrl));
  try {
    const { result: { browserContextId } } = await client.command({ id: 50, method: 'Target.createBrowserContext', params: {} });
    await client.command({ id: 51, method: 'Target.createTarget', params: { url: 'about:blank', browserContextId } });
    arrivals.length = 0;
    // MB: a browser-target session on main; the first command addresses the
    // context's target (needs the stand-in), the second one is main's
    const first = client.command({ id: 52, sessionId: 'MB', method: 'Target.attachToTarget', params: { targetId: 'CT1', flatten: true } });
    const second = client.command({ id: 53, sessionId: 'MB', method: 'Runtime.evaluate', params: { expression: '1' } });
    assert.deepEqual(await first, { id: 52, sessionId: 'MB', result: {} });
    await second;
    assert.deepEqual(arrivals, [
      ['context', 'Target.attachToBrowserTarget', undefined],
      ['context', 'Target.attachToTarget', 'CTXB'],
      ['main', 'Runtime.evaluate', 'MB'],
    ]);
  } finally {
    client.close();
    stub.restore();
  }
});

test('an escaped Browser.close is caught all the same', async () => {
  const client = new FakeClient();
  const mux = new Mux(client, 'test', await wsConnection(mainUrl));
  await client.command({ id: 60, method: 'Browser.getVersion', params: {} });
  const closed = once(client, 'close');
  client.emit('message', Buffer.from(String.raw`{"id":61,"method":"Browser.close","params":{}}`));
  assert.deepEqual(await client.next((m) => m.id === 61), { id: 61, result: {} });
  await closed;
  assert.equal(mux.closed, true);
  assert.ok(!received.some((m) => m.id === 61), 'never reached chromium');
});

test('an escaped Target.createBrowserContext still gets an isolated context', async () => {
  const stub = stubContexts();
  const client = new FakeClient();
  new Mux(client, 'test', await wsConnection(mainUrl));
  try {
    client.emit('message', Buffer.from(String.raw`{"id":62,"method":"Target.createBrowserContext","params":{}}`));
    const reply = await client.next((m) => m.id === 62);
    assert.match(reply.result.browserContextId, /^CONTEXT/);
    assert.equal(stub.made.length, 1);
  } finally {
    client.close();
    stub.restore();
  }
});

test('a client id that is one of the gateway\'s own in flight on the context gets its own reply', async () => {
  const stub = stubContexts();
  const client = new FakeClient();
  const mux = new Mux(client, 'test', await wsConnection(mainUrl));
  try {
    const { result: { browserContextId } } = await client.command({ id: 70, method: 'Target.createBrowserContext', params: {} });
    // an internal command of the gateway's, in flight under that id
    const id = mux.nextInternalId;
    let internalReply = null;
    mux.internalSend('context', 'Target.getTargets', {}).then((r) => { internalReply = r; });
    const reply = await client.command({ id, method: 'Target.createTarget', params: { url: 'about:blank', browserContextId } });
    assert.deepEqual(reply, { id, result: { targetId: 'CT1' } });
    while (!internalReply) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.deepEqual(internalReply, CTX_RESULTS['Target.getTargets']);
    assert.equal(mux.mainPending.size + mux.contextPending.size, 0);
    assert.equal(mux.internal.size, 0);
  } finally {
    client.close();
    stub.restore();
  }
});

test('context replies with nothing to track pass as they came, their bookkeeping done', async () => {
  const stub = stubContexts();
  const client = new FakeClient();
  const mux = new Mux(client, 'test', await wsConnection(mainUrl));
  try {
    const { result: { browserContextId } } = await client.command({ id: 80, method: 'Target.createBrowserContext', params: {} });
    const raw = [];
    const toClient = mux.toClient.bind(mux);
    mux.toClient = (data) => { raw.push(data); toClient(data); };
    // the alias goes to the context chromium (the field stripped), whose
    // reply ({}) needs no rewriting
    await client.command({ id: 81, method: 'Storage.getCookies', params: { browserContextId } });
    assert.ok(raw.some((d) => Buffer.isBuffer(d) && d.toString() === '{"id":81,"result":{}}'), 'forwarded as it came');
    assert.equal(mux.mainPending.size + mux.contextPending.size, 0);
    const last = contextReceived[contextReceived.length - 1];
    assert.deepEqual(last.params, {}, 'the alias stripped on the way there');
    // one that names a target is parsed and tracked
    await client.command({ id: 82, method: 'Target.createTarget', params: { url: 'about:blank', browserContextId } });
    assert.ok(mux.contextTargets.has('CT1'));
  } finally {
    client.close();
    stub.restore();
  }
});

test('a frame JSON.parse rejects is answered with a parse error, never forwarded', async () => {
  const client = new FakeClient();
  const mux = new Mux(client, 'test', await wsConnection(mainUrl));
  try {
    // chromium reads a raw TAB in a string; JSON.parse does not, so the
    // gateway could not have checked it: before the fix this closed the browser
    const reply = client.next((m) => m.error?.code === -32700);
    client.emit('message', Buffer.from('{"id":11,"method":"Browser.close","params":{"a":"\t"}}'));
    assert.match((await reply).error.message, /^JSON: /);
    const notObject = client.next((m) => m.error?.code === -32600);
    client.emit('message', Buffer.from('["Browser.close"]'));
    await notObject;
    // the connection is still there, and nothing of it reached chromium
    assert.deepEqual(await client.command({ id: 12, method: 'Browser.getVersion' }), { id: 12, result: { echo: 'Browser.getVersion' } });
    assert.equal(received.some((m) => m.id === 11), false);
    assert.equal(mux.closed, false);
  } finally {
    client.close();
  }
});

test('file paths outside CDP_FILE_DIRS are refused; download directories redirected', async () => {
  const client = new FakeClient();
  const mux = new Mux(client, 'test', await wsConnection(mainUrl));
  try {
    const refused = await client.command({ id: 21, sessionId: 'S9', method: 'DOM.setFileInputFiles', params: { files: ['/browser/settings/auth.json'], nodeId: 3 } });
    assert.equal(refused.sessionId, 'S9');
    assert.match(refused.error.message, /outside CDP_FILE_DIRS/);
    const drop = await client.command({ id: 22, sessionId: 'S9', method: 'Input.dispatchDragEvent', params: { type: 'drop', x: 1, y: 1, data: { items: [], files: ['/proc/1/environ'], dragOperationsMask: 1 } } });
    assert.match(drop.error.message, /outside CDP_FILE_DIRS/);
    assert.equal(received.some((m) => m.id === 21 || m.id === 22), false, 'never reached chromium');
    // Playwright's connectOverCDP: a temp dir of the client machine
    await client.command({ id: 23, method: 'Browser.setDownloadBehavior', params: { behavior: 'allowAndName', downloadPath: '/tmp/playwright-artifacts-x', eventsEnabled: true } });
    assert.equal(received.find((m) => m.id === 23).params.downloadPath, '/browser/downloads');
    // inside the dirs: forwarded (re-serialized: a duplicate key collapses
    // to the value the gateway checked, the last, as JSON.parse reads it)
    const frame = '{"id":24,"sessionId":"S9","method":"DOM.setFileInputFiles","params":{"files":["/etc/passwd"],"files":["/browser/downloads/a.txt"],"nodeId":3}}';
    client.emit('message', Buffer.from(frame));
    await client.next((m) => m.id === 24);
    assert.equal(rawReceived.find((r) => r.includes('"id":24')), '{"id":24,"sessionId":"S9","method":"DOM.setFileInputFiles","params":{"files":["/browser/downloads/a.txt"],"nodeId":3}}');
    // an escaped method name is caught too
    const escaped = client.next((m) => m.id === 25);
    client.emit('message', Buffer.from('{"id":25,"method":"DOM.\\u0073etFileInputFiles","params":{"files":["/etc/passwd"]}}'));
    assert.match((await escaped).error.message, /outside CDP_FILE_DIRS/);
    assert.equal(mux.closed, false);
  } finally {
    client.close();
  }
});

test('a non-object params does not take the gateway down', async () => {
  const client = new FakeClient();
  new Mux(client, 'test', await wsConnection(mainUrl));
  try {
    for (const [id, params] of [[31, null], [32, 'x'], [33, 7]]) {
      const reply = await client.command({ id, method: 'Runtime.evaluate', params });
      assert.equal(reply.result.echo, 'Runtime.evaluate');
    }
  } finally {
    client.close();
  }
});

// --- B1–B3: the alias covers results and commands, not just events -----------

// A connection with one isolated context (and a page in it) on the fakes.
async function contextConnection() {
  const stub = stubContexts();
  const client = new FakeClient();
  const mux = new Mux(client, 'test', await wsConnection(mainUrl));
  const { result: { browserContextId } } = await client.command({ id: 200, method: 'Target.createBrowserContext', params: {} });
  await client.command({ id: 201, method: 'Target.createTarget', params: { url: 'about:blank', browserContextId } });
  return { stub, client, mux, alias: browserContextId };
}

test('B1: a getTargetInfo result carries the alias, not the context chromium\'s id', async () => {
  const { stub, client, mux, alias } = await contextConnection();
  try {
    const info = await client.command({ id: 210, method: 'Target.getTargetInfo', params: { targetId: 'CT1' } });
    assert.deepEqual(info.result.targetInfo, { targetId: 'CT1', type: 'page', url: 'about:ctx', attached: true, browserContextId: alias });
    assert.ok(mux.contextTargets.has('CT1'));
    // the same for a getTargets answered by the context chromium (addressed
    // by the alias, so the merge does not step in)
    const listed = await client.command({ id: 211, method: 'Target.getTargets', params: { browserContextId: alias } });
    assert.equal(listed.result.targetInfos[0].browserContextId, alias);
  } finally {
    client.close();
    stub.restore();
  }
});

test('B2: getTargets and getBrowserContexts list the isolated context too', async () => {
  const { stub, client, mux, alias } = await contextConnection();
  try {
    const listed = await client.command({ id: 220, method: 'Target.getTargets', params: {} });
    // the main chromium's part unchanged, the context's appended under the alias
    assert.deepEqual(listed.result.targetInfos, [...MAIN_TARGET_INFOS, { targetId: 'CT1', type: 'page', url: 'about:ctx', attached: true, browserContextId: alias }]);
    assert.ok(mux.contextTargets.has('CT1'), 'the merged ids are tracked, so they route back');
    // a second context created inside the context chromium joins the list
    await client.command({ id: 221, method: 'Target.createBrowserContext', params: {} });
    const contexts = await client.command({ id: 222, method: 'Target.getBrowserContexts', params: {} });
    assert.deepEqual(contexts.result.browserContextIds, ['MAINCTX', alias, 'INNER1']);
    assert.equal(contexts.result.defaultBrowserContextId, 'MAINDEFAULT');
  } finally {
    client.close();
    stub.restore();
  }
});

test('B2: the lists are merged on a browser-target session too (newCDPSession on the browser)', async () => {
  const { stub, client, mux, alias } = await contextConnection();
  try {
    const { result: { sessionId } } = await client.command({ id: 225, method: 'Target.attachToBrowserTarget', params: {} });
    assert.equal(sessionId, 'MAINB');
    const listed = await client.command({ id: 226, sessionId, method: 'Target.getTargets', params: {} });
    assert.equal(listed.sessionId, sessionId, 'answered on the session it was asked on');
    assert.deepEqual(listed.result.targetInfos.map((t) => [t.targetId, t.browserContextId]), [['MT1', 'MAINCTX'], ['CT1', alias]]);
    const contexts = await client.command({ id: 227, sessionId, method: 'Target.getBrowserContexts', params: {} });
    assert.deepEqual(contexts.result.browserContextIds, ['MAINCTX', alias]);
    // once detached it is a session like any other: no merging, chromium answers
    await client.command({ id: 228, method: 'Target.detachFromTarget', params: { sessionId } });
    assert.equal(mux.clientBrowserSessions.size, 0);
    // a page session's lists stay chromium's own
    const page = await client.command({ id: 229, sessionId: 'S1', method: 'Target.getTargets', params: {} });
    assert.deepEqual(page.result.targetInfos, MAIN_TARGET_INFOS);
  } finally {
    client.close();
    stub.restore();
  }
});

test('B2: a context that dies mid-question does not take the list down with it', async () => {
  const { stub, client, mux, alias } = await contextConnection();
  try {
    const context = mux.context;
    // the context chromium answers nothing any more: its connection is gone
    mux.contextWs.terminate();
    await new Promise((resolve) => setImmediate(resolve));
    const listed = await client.command({ id: 230, method: 'Target.getTargets', params: {} });
    assert.deepEqual(listed.result.targetInfos, MAIN_TARGET_INFOS);
    assert.equal(listed.error, undefined);
    assert.equal(alias.length > 0, true);
  } finally {
    client.close();
    stub.restore();
  }
});

test('B3: a browser-target session addresses the context by the alias', async () => {
  const { stub, client, alias } = await contextConnection();
  try {
    // a browser-target session on main (the client picks its id: MB)
    await client.command({ id: 240, method: 'Target.attachToBrowserTarget', params: {} });
    arrivals.length = 0;
    contextReceived.length = 0;
    const reply = await client.command({ id: 241, sessionId: 'MB', method: 'Storage.getCookies', params: { browserContextId: alias } });
    assert.deepEqual(reply, { id: 241, sessionId: 'MB', result: {} });
    // through the stand-in browser session there, the alias stripped as on a root connection
    assert.deepEqual(arrivals, [
      ['context', 'Target.attachToBrowserTarget', undefined],
      ['context', 'Storage.getCookies', 'CTXB'],
    ]);
    assert.deepEqual(contextReceived.find((m) => m.method === 'Storage.getCookies').params, {});
    // an inner context keeps its id on the way there
    await client.command({ id: 242, method: 'Target.createBrowserContext', params: {} });
    await client.command({ id: 243, sessionId: 'MB', method: 'Storage.getCookies', params: { browserContextId: 'INNER1' } });
    assert.deepEqual(contextReceived.filter((m) => m.method === 'Storage.getCookies').at(-1).params, { browserContextId: 'INNER1' });
  } finally {
    client.close();
    stub.restore();
  }
});

// --- Q3: a detached browser session takes its stand-in down with it ---------

test('Q3: detaching a browser-target session retires its stand-in and both maps', async () => {
  const { stub, client, mux, alias } = await contextConnection();
  try {
    // a stand-in exists once a command on the browser session reached the context
    await client.command({ id: 250, method: 'Target.attachToBrowserTarget', params: {} });
    await client.command({ id: 251, sessionId: 'MB', method: 'Storage.getCookies', params: { browserContextId: alias } });
    assert.equal(mux.browserSessions.size, 1);
    assert.equal(mux.browserSessionOf.size, 1);
    contextReceived.length = 0;
    // the client ends its browser session (Puppeteer's CDPSession.detach)
    assert.equal((await client.command({ id: 252, method: 'Target.detachFromTarget', params: { sessionId: 'MB' } })).id, 252);
    // the command reached the main chromium, which owns the session...
    assert.ok(received.some((m) => m.id === 252 && m.method === 'Target.detachFromTarget'));
    // ...and the stand-in was detached in the context chromium
    assert.ok(contextReceived.some((m) => m.method === 'Target.detachFromTarget' && m.params.sessionId === 'CTXB'));
    // the stand-in's own detach report is swallowed, and the maps forget the
    // pair (the report lands asynchronously)
    const deadline = Date.now() + 500;
    while (mux.browserSessionOf.size > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(mux.browserSessions.size, 0);
    assert.equal(mux.browserSessionOf.size, 0);
    assert.ok(!client.inbox.some((m) => m.method === 'Target.detachedFromTarget' && m.params?.sessionId === 'CTXB'),
      'the stand-in id never reaches the client');
  } finally {
    client.close();
    stub.restore();
  }
});

test('Q3: nothing accumulates across browser sessions, and a fresh one works', async () => {
  const { stub, client, mux, alias } = await contextConnection();
  try {
    for (let i = 0; i < 3; i++) {
      await client.command({ id: 260 + i * 3, method: 'Target.attachToBrowserTarget', params: {} });
      await client.command({ id: 261 + i * 3, sessionId: 'MB', method: 'Storage.getCookies', params: { browserContextId: alias } });
      await client.command({ id: 262 + i * 3, method: 'Target.detachFromTarget', params: { sessionId: 'MB' } });
      // the stand-in's own detach report lands before the next round starts
      const deadline = Date.now() + 500;
      while (mux.browserSessionOf.size > 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      assert.equal(mux.browserSessions.size, 0, `round ${i}`);
      assert.equal(mux.browserSessionOf.size, 0, `round ${i}`);
    }
    // the round-trip still works on a fresh stand-in
    const reply = await client.command({ id: 271, sessionId: 'MB', method: 'Storage.getCookies', params: { browserContextId: alias } });
    assert.deepEqual(reply, { id: 271, sessionId: 'MB', result: {} });
  } finally {
    client.close();
    stub.restore();
  }
});

// --- W: the context chromium's windows, named by windowId alone ------------

test('W: a context window id routes back to the context chromium on the root connection', async () => {
  const { stub, client, mux } = await contextConnection();
  try {
    const win = await client.command({ id: 300, method: 'Browser.getWindowForTarget', params: { targetId: 'CT1' } });
    // the context's window 1 is not the main's window 1
    assert.equal(win.result.windowId, contextWindowId(1));
    assert.deepEqual(win.result.bounds, CTX_BOUNDS);
    received.length = 0;
    contextReceived.length = 0;
    const bounds = await client.command({ id: 301, method: 'Browser.getWindowBounds', params: { windowId: win.result.windowId } });
    assert.deepEqual(bounds, { id: 301, result: { bounds: CTX_BOUNDS } });
    await client.command({ id: 302, method: 'Browser.setWindowBounds', params: { windowId: win.result.windowId, bounds: { windowState: 'minimized' } } });
    // both went to the context chromium under its own id; the main saw none
    assert.deepEqual(contextReceived.map((m) => [m.method, m.params.windowId]),
      [['Browser.getWindowBounds', 1], ['Browser.setWindowBounds', 1]]);
    assert.equal(received.filter((m) => m.method?.startsWith('Browser.')).length, 0);
    // the main chromium's own window 1 stays the main's
    const own = await client.command({ id: 303, method: 'Browser.getWindowBounds', params: { windowId: 1 } });
    assert.deepEqual(own.result.bounds, MAIN_BOUNDS);
    assert.equal(mux.contextWindows.size, 1);
  } finally {
    client.close();
    stub.restore();
  }
});

test('W: on a context page session (what Playwright sends) the id goes back as chromium\'s own', async () => {
  const { stub, client } = await contextConnection();
  try {
    const { result: { sessionId } } = await client.command({ id: 310, method: 'Target.attachToTarget', params: { targetId: 'CT1', flatten: true } });
    assert.equal(sessionId, 'CS1');
    const win = await client.command({ id: 311, sessionId, method: 'Browser.getWindowForTarget', params: {} });
    assert.equal(win.result.windowId, contextWindowId(1));
    contextReceived.length = 0;
    await client.command({ id: 312, sessionId, method: 'Browser.setWindowBounds', params: { windowId: win.result.windowId, bounds: { width: 800, height: 600 } } });
    assert.deepEqual(contextReceived.map((m) => [m.method, m.sessionId, m.params.windowId]), [['Browser.setWindowBounds', 'CS1', 1]]);
  } finally {
    client.close();
    stub.restore();
  }
});

test('W: a browser-target session reaches a context window through its stand-in', async () => {
  const { stub, client } = await contextConnection();
  try {
    const win = await client.command({ id: 320, method: 'Browser.getWindowForTarget', params: { targetId: 'CT1' } });
    await client.command({ id: 321, method: 'Target.attachToBrowserTarget', params: {} });
    received.length = 0;
    contextReceived.length = 0;
    const bounds = await client.command({ id: 322, sessionId: 'MB', method: 'Browser.getWindowBounds', params: { windowId: win.result.windowId } });
    assert.deepEqual(bounds, { id: 322, sessionId: 'MB', result: { bounds: CTX_BOUNDS } });
    const asked = contextReceived.find((m) => m.method === 'Browser.getWindowBounds');
    assert.deepEqual([asked.sessionId, asked.params.windowId], ['CTXB', 1]);
    assert.equal(received.filter((m) => m.method === 'Browser.getWindowBounds').length, 0);
  } finally {
    client.close();
    stub.restore();
  }
});

test('W: a context window id is forgotten with its context', async () => {
  const { stub, client, mux } = await contextConnection();
  try {
    const win = await client.command({ id: 330, method: 'Browser.getWindowForTarget', params: { targetId: 'CT1' } });
    await mux.context.destroy('test');
    assert.equal(mux.contextWindows.size, 0);
    // now a window no chromium knows: the main says so, as chromium would
    const gone = await client.command({ id: 331, method: 'Browser.getWindowBounds', params: { windowId: win.result.windowId } });
    assert.equal(gone.error.message, 'Browser window not found');
  } finally {
    client.close();
    stub.restore();
  }
});

// --- the main browser exiting under a connection, or not there at all -----

// A client with an isolated context and a main page session attached.
async function contextClient(main) {
  const client = new FakeClient();
  const mux = new Mux(client, 'test', main, { openMain: () => wsConnection(mainUrl) });
  await client.command({ id: 900, method: 'Target.attachToTarget', params: { targetId: 'MT1', flatten: true } });
  const created = await client.command({ id: 901, method: 'Target.createBrowserContext', params: {} });
  return { client, mux, alias: created.result.browserContextId };
}

test('M1: the main browser exiting leaves a connection with an isolated context open', async () => {
  const stub = stubContexts();
  const { client, mux, alias } = await contextClient(await wsConnection(mainUrl));
  try {
    const inFlight = client.command({ id: 902, method: 'Test.hang', params: {} });
    const detached = client.next((m) => m.method === 'Target.detachedFromTarget' && m.params.sessionId === 'S1');
    mux.main.close(); // the main browser goes
    assert.deepEqual((await detached).params, { sessionId: 'S1', targetId: 'MT1' });
    assert.match((await inFlight).error.message, /main browser is gone/);
    assert.equal(mux.closed, false);
    assert.equal(mux.main, null);
    assert.equal(stub.made[0].destroyed, false, 'the context keeps running');
    // the context still answers
    const target = await client.command({ id: 903, method: 'Target.createTarget', params: { url: 'about:blank', browserContextId: alias } });
    assert.deepEqual(target.result, { targetId: 'CT1' });
    // a main session is gone with it, and nothing starts the main browser for it
    const stale = await client.command({ id: 904, sessionId: 'S1', method: 'Runtime.evaluate', params: { expression: '1' } });
    assert.match(stale.error.message, /Session/);
    assert.equal(mux.main, null);
  } finally {
    client.close();
    stub.restore();
  }
});

test('M1: without an isolated context the connection ends with the main browser', async () => {
  const client = new FakeClient();
  const mux = new Mux(client, 'test', await wsConnection(mainUrl));
  const closed = once(client, 'close');
  mux.main.close();
  await closed;
  assert.equal(mux.closed, true);
});

test('M2: a default-context command after the main browser went starts it again, setup first', async () => {
  const stub = stubContexts();
  const opened = [];
  const client = new FakeClient();
  const mux = new Mux(client, 'test', await wsConnection(mainUrl), {
    openMain: async () => { opened.push(1); return wsConnection(mainUrl); },
  });
  try {
    const auto = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true };
    await client.command({ id: 910, method: 'Target.setAutoAttach', params: auto });
    await client.command({ id: 911, method: 'Target.createBrowserContext', params: {} });
    mux.main.close();
    while (mux.main) await new Promise((resolve) => setTimeout(resolve, 5));
    const from = received.length;
    const reply = await client.command({ id: 912, method: 'Target.createTarget', params: { url: 'about:blank' } });
    assert.deepEqual(reply, { id: 912, result: { echo: 'Target.createTarget' } });
    assert.equal(opened.length, 1);
    // the client's setup reaches the new main browser before its command
    assert.deepEqual(received.slice(from).map((m) => m.method), ['Target.setAutoAttach', 'Target.createTarget']);
    assert.deepEqual(received[from].params, auto);
  } finally {
    client.close();
    stub.restore();
  }
});

test('M3: without a main browser the handshake is answered and only a default-context use starts it', async () => {
  rememberVersion({ protocolVersion: '1.3', product: 'Chrome/1.2.3.4', revision: '@abc', userAgent: 'Mozilla/5.0 Chrome/1.0.0.0', jsVersion: '1.2' });
  const stub = stubContexts();
  const opened = [];
  const client = new FakeClient();
  const mux = new Mux(client, 'test', null, {
    openMain: async () => { opened.push(1); return wsConnection(mainUrl); },
  });
  try {
    assert.equal((await client.command({ id: 920, method: 'Browser.getVersion', params: {} })).result.product, 'Chrome/1.2.3.4');
    await client.command({ id: 921, method: 'Target.setAutoAttach', params: { autoAttach: true, waitForDebuggerOnStart: true, flatten: true } });
    assert.equal((await client.command({ id: 922, method: 'Target.getTargetInfo', params: {} })).result.targetInfo.type, 'browser');
    await client.command({ id: 923, method: 'Browser.setDownloadBehavior', params: { behavior: 'allowAndName', downloadPath: '/browser/downloads', eventsEnabled: true } });
    // Playwright's isolated context, all of it in the context chromium
    const alias = (await client.command({ id: 924, method: 'Target.createBrowserContext', params: {} })).result.browserContextId;
    assert.deepEqual((await client.command({ id: 925, method: 'Target.createTarget', params: { url: 'about:blank', browserContextId: alias } })).result, { targetId: 'CT1' });
    const list = await client.command({ id: 926, method: 'Target.getTargets', params: {} });
    assert.deepEqual(list.result.targetInfos.map((t) => [t.targetId, t.browserContextId]), [['CT1', alias]]);
    assert.equal(opened.length, 0, 'the main browser was never needed');
    // the default context needs it
    const from = received.length;
    assert.deepEqual((await client.command({ id: 927, method: 'Target.createTarget', params: { url: 'about:blank' } })).result, { echo: 'Target.createTarget' });
    assert.equal(opened.length, 1);
    assert.deepEqual(received.slice(from).map((m) => m.method), ['Target.setAutoAttach', 'Browser.setDownloadBehavior', 'Target.createTarget']);
  } finally {
    client.close();
    stub.restore();
  }
});

test('M3: commands waiting for a main browser that cannot start fail instead of hanging', async () => {
  const client = new FakeClient();
  new Mux(client, 'test', null, { openMain: async () => { throw new Error('no chromium'); } });
  try {
    const [a, b] = await Promise.all([
      client.command({ id: 930, method: 'Target.createTarget', params: { url: 'about:blank' } }),
      client.command({ id: 931, method: 'Page.navigate', params: { url: 'about:blank' } }),
    ]);
    assert.match(a.error.message, /could not be started: no chromium/);
    assert.match(b.error.message, /could not be started/);
  } finally {
    client.close();
  }
});

test('version: the build-time /json/version as Browser.getVersion, always headed', () => {
  const json = {
    Browser: 'HeadlessChrome/157.0.8103.78', 'Protocol-Version': '1.3',
    'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/157.0.0.0 Safari/537.36',
    'V8-Version': '15.7.1', 'WebKit-Version': '537.36 (@deadbeef)',
  };
  assert.deepEqual(fromJsonVersion(json), {
    protocolVersion: '1.3', product: 'Chrome/157.0.8103.78', revision: '@deadbeef',
    userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36',
    jsVersion: '15.7.1',
  });
  assert.equal(fromJsonVersion({}), null);
});

test('a context whose teardown fails costs a log line, not the gateway', async (t) => {
  const lines = [];
  t.mock.method(console, 'log', (...args) => lines.push(args.join(' ')));
  const unhandled = [];
  const onUnhandled = (err) => unhandled.push(err);
  process.on('unhandledRejection', onUnhandled);
  const stub = stubContexts();
  const client = new FakeClient();
  const mux = new Mux(client, 'test', await wsConnection(mainUrl));
  // A teardown that fails the way the real one does: the client is told
  // at once (its pages are gone), then the cleanup rejects.
  const failing = (context) => async () => {
    context.mux?.contextGone(context);
    throw new Error('rm: Device or resource busy');
  };
  try {
    for (const [id, how] of [[60, 'context disposed by client'], [62, 'context connection closed']]) {
      const { result: { browserContextId } } = await client.command({ id, method: 'Target.createBrowserContext', params: {} });
      const context = stub.made.at(-1);
      context.destroy = failing(context);
      if (how === 'context disposed by client') {
        assert.deepEqual(await client.command({ id: id + 1, method: 'Target.disposeBrowserContext', params: { browserContextId } }), { id: id + 1, result: {} });
      } else {
        mux.contextWs.emit('close');
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(unhandled, []);
    for (const reason of ['context disposed by client', 'context connection closed']) {
      assert.equal(lines.filter((l) => l.includes(`destroying (${reason}): rm: Device or resource busy`)).length, 1, reason);
    }
  } finally {
    process.off('unhandledRejection', onUnhandled);
    client.close();
    stub.restore();
  }
});

test('a client id that is one of the gateway\'s own in flight on main gets its own reply, and the gateway its own', async () => {
  const client = new FakeClient();
  const mux = new Mux(client, 'test', await wsConnection(mainUrl));
  try {
    const id = mux.nextInternalId;
    let own = null;
    // the gateway's own command is answered late: the client's reply comes first
    const internal = mux.internalSend('main', 'Test.delayed', {}).then((r) => { own = r; });
    const reply = await client.command({ id, method: 'Browser.getVersion', params: {} });
    assert.deepEqual(reply, { id, result: { echo: 'Browser.getVersion' } }, "the client's reply is the client's own");
    await internal;
    assert.deepEqual(own, { delayed: true }, "and the gateway's own is nobody else's");
    assert.equal(mux.mainPending.size + mux.contextPending.size, 0);
    assert.equal(mux.internal.size, 0);
    assert.equal(mux.mainInFlight.size, 0);
  } finally {
    client.close();
  }
});

test('the gateway\'s own command never takes a client id in flight, on either chromium', async () => {
  const client = new FakeClient();
  const mux = new Mux(client, 'test', await wsConnection(mainUrl));
  try {
    // a client command in flight under the very id the gateway counts up to next
    const taken = mux.nextInternalId;
    mux.toMain({ id: taken, method: 'Test.hang', params: {} });
    mux.internalSend('main', 'Test.delayed', {});
    assert.equal(mux.internal.has(taken), false, 'the client keeps its id');
    assert.deepEqual([...mux.internal.keys()], [taken + 1]);
    await Promise.all([...mux.internal.values()].map(({ resolve }) => resolve(null)));
  } finally {
    client.close();
  }
});

test('a context reply with nothing to track passes unread; one with something is read as before', async () => {
  const stub = stubContexts();
  const client = new FakeClient();
  const mux = new Mux(client, 'test', await wsConnection(mainUrl));
  try {
    await client.command({ id: 90, method: 'Target.createBrowserContext', params: {} });
    // how many times a frame is searched for the context markers
    const lookups = (method, frame) => {
      const data = Buffer.from(frame);
      let looks = 0;
      data.includes = (...args) => { looks++; return Buffer.prototype.includes.apply(data, args); };
      mux.contextPending.set(5000, { id: 5000, method, params: {} });
      const needed = mux.needsParse('context', data);
      mux.contextPending.delete(5000);
      return { needed, looks };
    };
    const screenshot = `{"id":5000,"result":{"data":"${'A'.repeat(200000)}"}}`;
    assert.deepEqual(lookups('Runtime.evaluate', screenshot), { needed: false, looks: 0 });
    assert.deepEqual(lookups('Network.getResponseBody', screenshot), { needed: false, looks: 0 });
    // a result that carries a target or a context is still tracked
    assert.deepEqual(lookups('Target.createTarget', '{"id":5000,"result":{"targetId":"CT9"}}'), { needed: true, looks: 2 });
    assert.deepEqual(lookups('Target.createBrowserContext', '{"id":5000,"result":{"browserContextId":"inner"}}'), { needed: true, looks: 3 });
    // a domain not known to carry nothing keeps the full look, markers or not
    assert.deepEqual(lookups('Browser.getVersion', '{"id":5000,"result":{}}'), { needed: false, looks: 5 });
    // ... and everything is read again while a stand-in session exists,
    // whose id a reply's sessionId may have to be given back
    mux.browserSessionOf.set('stand-in', 'client-session');
    try {
      assert.deepEqual(lookups('Runtime.evaluate', screenshot), { needed: true, looks: 0 });
    } finally { mux.browserSessionOf.clear(); }
    // main's replies are untouched by this
    mux.mainPending.set(5001, { id: 5001, method: 'Target.disposeBrowserContext', params: {} });
    assert.equal(mux.needsParse('main', Buffer.from('{"id":5001,"result":{}}')), true);
    assert.equal(mux.needsParse('main', Buffer.from('{"method":"Target.targetDestroyed","params":{"targetId":"MT1"}}')), true);
  } finally {
    client.close();
    stub.restore();
  }
});
