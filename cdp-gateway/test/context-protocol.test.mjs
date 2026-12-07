import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ProtocolIds } from '../src/context-protocol.mjs';
import { ContextJournal, helperScript } from '../src/context-journal.mjs';
import { EventEmitter } from 'node:events';
import { ContextSession } from '../src/context-session.mjs';

const fetchReplies = ['continueRequest', 'continueResponse', 'fulfillRequest', 'failRequest', 'continueWithAuth'];
const schema = { domains: [
  { domain: 'Target', types: [{ id: 'TargetID', type: 'string' }, { id: 'SessionID', type: 'string' }] },
  { domain: 'Fetch', types: [{ id: 'RequestId', type: 'string' }],
    commands: fetchReplies.map((name) => ({ name, parameters: [{ name: 'requestId', $ref: 'RequestId' }] })),
    events: ['requestPaused', 'authRequired'].map((name) => ({ name, parameters: [{ name: 'requestId', $ref: 'RequestId' }] })) },
  { domain: 'Page', types: [{ id: 'FrameId', type: 'string' }] },
  { domain: 'Network', types: [{ id: 'RequestId', type: 'string' }, { id: 'LoaderId', type: 'string' }],
    events: [{ name: 'requestWillBeSent', parameters: [{ name: 'requestId', $ref: 'RequestId' }, { name: 'loaderId', $ref: 'LoaderId' }] }] },
  { domain: 'Runtime', types: [
    { id: 'ExecutionContextId', type: 'integer' }, { id: 'RemoteObjectId', type: 'string' },
    { id: 'RemoteObject', type: 'object', properties: [{ name: 'objectId', $ref: 'RemoteObjectId' }, { name: 'value', type: 'any' }] },
    { id: 'ExecutionContextDescription', type: 'object', properties: [{ name: 'id', $ref: 'ExecutionContextId' }, { name: 'uniqueId', type: 'string' }, { name: 'auxData', type: 'object' }] },
  ], commands: [
    { name: 'evaluate', parameters: [{ name: 'contextId', $ref: 'ExecutionContextId' }], returns: [{ name: 'result', $ref: 'RemoteObject' }] },
    { name: 'callFunctionOn', parameters: [{ name: 'objectId', $ref: 'RemoteObjectId' }, { name: 'arguments', type: 'array', items: { type: 'object', properties: [{ name: 'objectId', $ref: 'RemoteObjectId' }, { name: 'value', type: 'any' }] } }] },
  ], events: [{ name: 'executionContextCreated', parameters: [{ name: 'context', $ref: 'ExecutionContextDescription' }] }] },
] };

test('closing retires logical pages and windows but preserves browser configuration for reopening', () => {
  const upstream = new EventEmitter();
  upstream.close = () => upstream.emit('close');
  const context = { snapshot: { tabs: [] } };
  const session = new ContextSession(context, upstream, schema);
  const events = [];
  session.on('message', (data) => events.push(JSON.parse(data)));
  session.entry('page-session', 'page', 'page', '');
  session.targets.set('page', { targetId: 'page', type: 'page' });
  session.windowTargets.set(1, 'page');
  session.root.journal.record({ method: 'Target.setDiscoverTargets', params: { discover: true } }, {});
  session.suspend({ keepPages: false });
  assert.equal(session.readyState, 1);
  assert.equal(session.mode, 'suspended');
  assert.deepEqual([...session.sessions.keys()], ['']);
  assert.equal(session.targets.size, 0);
  assert.equal(session.windowTargets.size, 0);
  assert.ok(session.root.journal.states.has('Target.setDiscoverTargets'));
  assert.deepEqual(events.map((e) => e.method), ['Target.detachedFromTarget', 'Target.targetDestroyed']);
});

test('typed rewrites leave application objectId/sessionId/frameId properties untouched', () => {
  const ids = new ProtocolIds(schema);
  ids.restart();
  ids.bind('object', 'physical', 'logical', 'page');
  const payload = { objectId: 'logical', sessionId: 's', frameId: 'f' };
  const out = ids.translate('Runtime.callFunctionOn', { objectId: 'logical', arguments: [{ objectId: 'logical' }, { value: payload }] }, 'params', 'in', 'page');
  assert.equal(out.objectId, 'physical');
  assert.equal(out.arguments[0].objectId, 'physical');
  assert.deepEqual(out.arguments[1].value, payload);
  const result = ids.translate('Runtime.evaluate', { result: { objectId: 'physical', value: payload } }, 'result', 'out', 'page');
  assert.equal(result.result.objectId, 'logical');
  assert.deepEqual(result.result.value, payload);
});

test('new pages after a restart advertise the logical frame in Runtime auxData', () => {
  const ids = new ProtocolIds(schema);
  ids.restart();
  const frame = ids.id('target', 'physical-frame', 'out');
  const event = ids.translate('Runtime.executionContextCreated', { context: { id: 1, uniqueId: 'world', auxData: { frameId: 'physical-frame', isDefault: true } } }, 'event', 'out', 'page');
  assert.equal(event.context.auxData.frameId, frame);
  assert.equal(event.context.auxData.isDefault, true);
  assert.equal(ids.id('world', event.context.id, 'in', 'page'), 1);
});

test('document request and loader identity remains equal after translation', () => {
  const ids = new ProtocolIds(schema);
  ids.restart();
  const event = ids.translate('Network.requestWillBeSent', { requestId: 'document', loaderId: 'document' }, 'event', 'out', 'page');
  assert.equal(event.requestId, event.loaderId);
});

test('detaching a sleeping browser session retires its children without waking', () => {
  const upstream = new EventEmitter();
  upstream.close = () => upstream.emit('close');
  const context = { wake() { throw new Error('must not wake for detach'); } };
  const session = new ContextSession(context, upstream, schema);
  session.entry('browser-session', 'browser-target', 'browser', '');
  session.entry('page-session', 'page-target', 'page', 'browser-session');
  session.mode = 'suspended';
  const replies = [];
  session.on('message', (data) => replies.push(JSON.parse(data)));
  session.send({ id: 1, method: 'Target.detachFromTarget', params: { sessionId: 'browser-session' } });
  assert.equal(session.sessions.size, 1); // root only
  assert.deepEqual(replies.filter((m) => m.method).map((m) => m.params.sessionId), ['browser-session', 'page-session']);
  assert.deepEqual(replies.at(-1).result, {});
  session.close();
});

test('a sleeping page serves discovery and cleanup, and wakes only for handles it can restore', () => {
  const upstream = new EventEmitter();
  upstream.close = () => upstream.emit('close');
  const wakes = [];
  const tab = { id: 'tab', title: 'Saved', url: 'about:blank' };
  const session = new ContextSession({ snapshot: { tabs: [tab] }, wake: async (reason) => { wakes.push(reason); } }, upstream, schema);
  const page = session.entry('page', tab.id, 'page', '');
  for (const group of ['keep', 'release']) page.journal.helpers.set(group, { msg: { params: { objectGroup: group } } });
  session.suspend();
  const replies = [];
  session.on('message', (data) => replies.push(JSON.parse(data)));
  const send = (id, method, params) => session.send({ id, method, params, sessionId: page.id });

  send(1, 'Target.getTargetInfo');
  assert.equal(replies.at(-1).result.targetInfo.targetId, tab.id);
  send(2, 'Runtime.releaseObjectGroup', { objectGroup: 'release' });
  assert.deepEqual(replies.at(-1).result, {});
  send(3, 'Runtime.callFunctionOn', { objectId: 'keep', arguments: [{ objectId: 'release' }] });
  assert.match(replies.at(-1).error.message, /stale or unknown object id/);
  send(4, 'Page.handleJavaScriptDialog', { accept: false });
  assert.match(replies.at(-1).error.message, /No dialog is showing/);
  send(5, 'Runtime.runIfWaitingForDebugger');
  assert.deepEqual(replies.at(-1).result, {});
  send(6, 'Page.screencastFrameAck', { sessionId: 1 });
  assert.deepEqual(replies.at(-1).result, {});
  assert.deepEqual(wakes, []);
  assert.equal(session.queueBytes, 0);

  send(7, 'Runtime.callFunctionOn', { objectId: 'keep', arguments: [{ value: { objectId: 'application data' } }] });
  assert.deepEqual(wakes, ['CDP Runtime.callFunctionOn']);
  assert.deepEqual(session.queue.map((msg) => msg.id), [7]);
  session.close(true);
});

test('handles cannot cross sessions or survive restart unless explicitly rebuilt', () => {
  const ids = new ProtocolIds(schema);
  ids.bind('object', 'before', 'helper', 'a');
  ids.bind('object', 'old-node', 'element', 'a');
  ids.restart();
  ids.bind('object', 'after', 'helper', 'a');
  assert.equal(ids.id('object', 'helper', 'in', 'a'), 'after');
  assert.throws(() => ids.id('object', 'helper', 'in', 'b'), /unknown/);
  assert.throws(() => ids.id('object', 'element', 'in', 'a'), /stale/);
});

for (const mode of ['quiescing', 'suspended']) {
  test(`late interception replies cannot wake a ${mode} context`, () => {
    const upstream = new EventEmitter();
    upstream.close = () => upstream.emit('close');
    upstream.send = () => assert.fail('late replies must not reach the old browser');
    const session = new ContextSession({ wake: () => assert.fail('late replies must not wake a context') }, upstream, schema);
    session.entry('page-session', 'page-target', 'page', '');
    session.receive({ method: 'Fetch.requestPaused', sessionId: 'page-session', params: { requestId: 'paused-request' } });
    if (mode === 'suspended') session.suspend();
    else session.mode = mode;
    const replies = [];
    let callbacks = 0;
    session.on('message', (data) => replies.push(JSON.parse(data)));
    for (const [id, method] of fetchReplies.entries()) {
      session.send({ id, method: `Fetch.${method}`, sessionId: 'page-session', params: { requestId: 'paused-request' } }, () => callbacks++);
      assert.equal(replies.at(-1).id, id);
      assert.equal(replies.at(-1).sessionId, 'page-session');
      assert.match(replies.at(-1).error.message, /interrupted by context hibernation/);
    }
    assert.equal(callbacks, fetchReplies.length);
    assert.equal(session.queue.length, 0);
    assert.equal(session.queueBytes, 0);
    assert.equal(session.pending.size, 0);
    session.close();
  });
}

test('restoration accepts current interception replies and rejects old ones even when physical ids repeat', () => {
  const upstream = new EventEmitter();
  upstream.close = () => upstream.emit('close');
  const sent = [];
  upstream.send = (msg, options, cb) => { sent.push(msg); cb?.(); };
  const session = new ContextSession({ wake: () => assert.fail('interception replies must bypass the wake queue') }, upstream, schema);
  session.entry('page-session', 'page-target', 'page', '');
  session.receive({ method: 'Fetch.requestPaused', sessionId: 'page-session', params: { requestId: 'reused-request' } });
  session.suspend();
  session.mode = 'restoring';
  session.ids.restart();
  session.ids.bind('session', 'new-page-session', 'page-session');
  session.adopt(upstream);
  const messages = [];
  session.on('message', (data) => messages.push(JSON.parse(data)));
  for (const mode of ['restoring', 'running']) {
    session.mode = mode;
    for (const [id, method] of fetchReplies.entries()) {
      session.receive({ method: method === 'continueWithAuth' ? 'Fetch.authRequired' : 'Fetch.requestPaused', sessionId: 'new-page-session', params: { requestId: 'reused-request' } });
      const requestId = messages.at(-1).params.requestId;
      assert.notEqual(requestId, 'reused-request');
      const count = sent.length;
      session.send({ id, method: `Fetch.${method}`, sessionId: 'page-session', params: { requestId: 'reused-request' } });
      assert.match(messages.at(-1).error.message, /stale or unknown request id/, 'a fetch id is a request id (one kind)');
      assert.equal(sent.length, count);
      session.send({ id, method: `Fetch.${method}`, sessionId: 'page-session', params: { requestId } });
      assert.equal(sent.length, count + 1);
      assert.equal(sent.at(-1).params.requestId, 'reused-request');
      assert.equal(sent.at(-1).sessionId, 'new-page-session');
      session.receive({ id: sent.at(-1).id, sessionId: 'new-page-session', result: {} });
      assert.deepEqual(messages.at(-1), { id, sessionId: 'page-session', result: {} });
    }
  }
  assert.equal(session.queue.length, 0);
  assert.equal(session.pending.size, 0);
  session.close();
});

test('wake installs empty named worlds immediately and preserves init script timing', async () => {
  const session = new ContextSession({}, new EventEmitter(), schema);
  const page = session.entry('page-session', 'page', 'page', '');
  const registrations = [
    { source: '', worldName: 'utility' },
    { source: '' },
    { source: 'init()', worldName: 'application' },
    { source: 'init()', worldName: 'application', runImmediately: true },
  ];
  for (const [i, params] of registrations.entries()) {
    page.journal.record({ method: 'Page.addScriptToEvaluateOnNewDocument', params }, { identifier: String(i) });
  }
  const timings = [];
  session.rpc = async (_method, params) => {
    timings.push(params.runImmediately);
    return { identifier: String(timings.length) };
  };
  await session.replay(page);
  assert.deepEqual(timings, [true, undefined, undefined, true]);
});

test('journal replays setters and registrations, never business actions or arbitrary code', () => {
  const j = new ContextJournal();
  for (const method of ['Runtime.evaluate', 'Runtime.callFunctionOn', 'Input.dispatchMouseEvent', 'Page.navigate']) {
    j.record({ method, params: { expression: 'submitPayment()' } }, {});
  }
  assert.equal(j.states.size, 0);
  assert.equal(j.helpers.size, 0);
  j.record({ method: 'Network.setExtraHTTPHeaders', params: { headers: { first: '1' } } }, {});
  j.record({ method: 'Network.setExtraHTTPHeaders', params: { headers: { second: '2' } } }, {});
  assert.equal(j.states.size, 1);
  assert.deepEqual([...j.states.values()][0].params, { headers: { second: '2' } });
  j.record({ method: 'Page.addScriptToEvaluateOnNewDocument', params: { source: 'setup()' } }, { identifier: 'init' });
  j.record({ method: 'Page.removeScriptToEvaluateOnNewDocument', params: { identifier: 'init' } }, {});
  assert.ok(!j.states.has('script:init'));
  assert.equal(helperScript('return new UtilityScript(); submitPayment()', 'UtilityScript'), false);
  j.record({ method: 'Runtime.evaluate', params: { expression: 'return new UtilityScript(); submitPayment()' } }, { result: { objectId: 'x', className: 'UtilityScript' } });
  assert.equal(j.helpers.size, 0);
  assert.ok(j.blockers.has('helper'));
});

// --- ids kept only while they can be named again (context-protocol.mjs) ---------
// The events the session reads for its bookkeeping, with the fields that
// carry the ids each kind stands for.
const wide = { domains: [
  ...schema.domains,
  { domain: 'Network', events: [
    { name: 'loadingFinished', parameters: [{ name: 'requestId', $ref: 'RequestId' }] },
    { name: 'webSocketFrameReceived', parameters: [{ name: 'requestId', $ref: 'RequestId' }] },
  ], commands: [{ name: 'getResponseBody', parameters: [{ name: 'requestId', $ref: 'RequestId' }], returns: [] }] },
  { domain: 'Target', events: [
    { name: 'detachedFromTarget', parameters: [{ name: 'sessionId', $ref: 'SessionID' }, { name: 'targetId', $ref: 'TargetID' }] },
    { name: 'targetDestroyed', parameters: [{ name: 'targetId', $ref: 'TargetID' }] },
  ] },
  { domain: 'Page', events: [
    { name: 'frameAttached', parameters: [{ name: 'frameId', $ref: 'FrameId' }, { name: 'parentFrameId', $ref: 'FrameId' }] },
    { name: 'frameDetached', parameters: [{ name: 'frameId', $ref: 'FrameId' }] },
  ] },
  { domain: 'Runtime', events: [
    { name: 'executionContextDestroyed', parameters: [{ name: 'executionContextId', $ref: 'ExecutionContextId' }, { name: 'executionContextUniqueId', type: 'string' }] },
  ], commands: [{ name: 'releaseObject', parameters: [{ name: 'objectId', $ref: 'RemoteObjectId' }], returns: [] }] },
  { domain: 'Browser', types: [{ id: 'WindowID', type: 'integer' }], commands: [
    { name: 'setWindowBounds', parameters: [{ name: 'windowId', $ref: 'WindowID' }] },
  ] },
  { domain: 'IO', types: [{ id: 'StreamHandle', type: 'string' }], commands: [
    { name: 'read', parameters: [{ name: 'handle', $ref: 'StreamHandle' }], returns: [{ name: 'stream', $ref: 'StreamHandle' }, { name: 'data', type: 'string' }] },
    { name: 'close', parameters: [{ name: 'handle', $ref: 'StreamHandle' }], returns: [] },
  ] },
] };

// Every pair the tables hold.
const pairs = (ids) => [...ids.maps.values()].reduce((n, t) => n + t.from.size, 0);

test('before the first wake nothing is recorded: chromium\'s ids are the client\'s own', () => {
  const ids = new ProtocolIds(wide);
  const seen = new Set();
  for (let i = 0; i < 10_000; i++) {
    const { requestId, loaderId } = ids.translate('Network.requestWillBeSent', { requestId: `${i}.1`, loaderId: `${i}.1` }, 'event', 'out', 'page');
    assert.equal(requestId, `${i}.1`);
    seen.add(requestId);
    assert.equal(ids.id('object', `o${i}`, 'out', 'page'), `o${i}`);
  }
  assert.equal(seen.size, 10_000);
  assert.equal(ids.maps.size, 0, '10,000 requests leave no pair behind');
  // a client command with an id chromium has not told us about passes as it is
  assert.equal(ids.id('request', 'never.1', 'in', 'page'), 'never.1');
});

// A session past its wake: what restore() hands over, bound the way it does.
function wokenSession() {
  const upstream = new EventEmitter();
  upstream.close = () => upstream.emit('close');
  upstream.sent = [];
  upstream.send = (msg, options, cb) => { upstream.sent.push(msg); cb?.(); };
  const session = new ContextSession({ snapshot: { tabs: [{ id: 'tab', title: 'T', url: 'about:blank' }] } }, upstream, wide);
  session.ids.restart();
  session.ids.bind('target', 'phys-tab', 'tab');
  session.entry('page', 'tab', 'page', '');
  session.ids.bind('session', 'phys-page', 'page');
  const event = (method, params) => session.receive({ method, sessionId: 'phys-page', params });
  return { session, event, baseline: pairs(session.ids) };
}

test('after a wake, ids are let go on the events that end them, and the tables return to their baseline', () => {
  const { session, event, baseline } = wokenSession();
  assert.equal(baseline, 2, 'its target and its session');
  const client = [];
  session.on('message', (data) => client.push(JSON.parse(data)));
  const N = 500;
  for (let i = 0; i < N; i++) {
    event('Page.frameAttached', { frameId: `frame-${i}`, parentFrameId: 'main-frame' });
    event('Network.requestWillBeSent', { requestId: `${i}.1`, loaderId: `${i}.1` });
  }
  const grown = pairs(session.ids);
  assert.ok(grown > baseline + 2 * N, `${grown} pairs with ${N} frames and requests in flight`);
  // each frame id became a logical one of its own
  assert.equal(new Set(client.filter((m) => m.method === 'Page.frameAttached').map((m) => m.params.frameId)).size, N);

  for (let i = 0; i < N; i++) event('Page.frameDetached', { frameId: `frame-${i}`, reason: 'remove' });
  assert.equal(pairs(session.ids), grown - N, 'a removed frame is never named again');
  for (let i = 0; i < N; i++) event('Page.frameDetached', { frameId: `frame-${i}`, reason: 'remove' });
  assert.equal(pairs(session.ids), grown - N, 'and there was nothing left to let go');

  // a frame swapped out for another process keeps its id: the document that
  // takes its place names it again (the new tab page does this to its iframes)
  event('Page.frameAttached', { frameId: 'frame-swapped', parentFrameId: 'main-frame' });
  const swapped = client.at(-1).params.frameId;
  assert.notEqual(swapped, 'frame-swapped', 'the client has its own id for the frame');
  const attached = pairs(session.ids);
  event('Page.frameDetached', { frameId: 'frame-swapped', reason: 'swap' });
  assert.equal(pairs(session.ids), attached, 'a swapped frame is still named');
  event('Page.frameDetached', { frameId: 'frame-swapped' }); // no reason given: nothing is assumed
  assert.equal(pairs(session.ids), attached);
  event('Runtime.executionContextCreated', { context: { id: 99, origin: 'chrome-untrusted://new-tab-page', name: '__playwright_utility_world__', auxData: { frameId: 'frame-swapped', isDefault: false } } });
  assert.equal(client.at(-1).params.context.auxData.frameId, swapped, "the new document's world reaches the client in the frame it knows");

  // a finished request may well be named again (its body, a websocket's frames, a
  // lifecycle loaderId): its id stays what the client saw
  const first = client.find((m) => m.method === 'Network.requestWillBeSent' && m.params.loaderId).params.requestId;
  event('Network.loadingFinished', { requestId: '0.1' });
  event('Network.webSocketFrameReceived', { requestId: '0.1' });
  assert.deepEqual(client.slice(-2).map((m) => m.params.requestId), [first, first]);
  session.send({ id: 1, method: 'Network.getResponseBody', sessionId: 'page', params: { requestId: first } });
  assert.equal(session.upstream.sent.at(-1).params.requestId, '0.1', 'the body can still be asked for');

  // worlds, objects and streams end with their own events and commands
  session.ids.id('world', 7, 'out', 'page');
  session.ids.id('uniqueWorld', 'u7', 'out', 'page');
  const obj = session.ids.id('object', 'phys-obj-1', 'out', 'page');
  const stream = session.ids.translate('IO.read', { stream: 's1', data: 'AA==' }, 'result', 'out', 'page').stream;
  const worlds = pairs(session.ids);
  event('Runtime.executionContextDestroyed', { executionContextId: 7, executionContextUniqueId: 'u7' });
  assert.equal(pairs(session.ids), worlds - 2);
  session.send({ id: 2, method: 'IO.close', sessionId: 'page', params: { handle: stream } });
  assert.equal(pairs(session.ids), worlds - 3);
  session.send({ id: 3, method: 'Runtime.releaseObject', sessionId: 'page', params: { objectId: obj } });
  const releaseWire = session.upstream.sent.at(-1);
  assert.equal(releaseWire.params.objectId, 'phys-obj-1');
  session.receive({ id: releaseWire.id, result: {} });
  assert.equal(pairs(session.ids), worlds - 4);
  assert.equal(session.ids.known('object', obj, 'page'), false);

  const beforeRemoval = pairs(session.ids);
  event('Page.frameDetached', { frameId: 'frame-swapped', reason: 'remove' });
  assert.equal(pairs(session.ids), beforeRemoval - 1, 'removed at last: let go');

  // the page session detaches: everything it scoped goes, and its own id
  event('Target.detachedFromTarget', { sessionId: 'phys-page', targetId: 'phys-tab' });
  // what is left is global and still alive: the tab and its main frame
  assert.equal(pairs(session.ids), baseline, 'the session, and every id it scoped, is gone');
  assert.equal(session.ids.known('session', 'page'), false);
  session.receive({ method: 'Page.frameDetached', params: { frameId: 'main-frame', reason: 'remove' } });
  session.receive({ method: 'Target.targetDestroyed', params: { targetId: 'phys-tab' } });
  assert.equal(pairs(session.ids), 0);
  assert.equal(session.ids.maps.size, 0, 'no empty table is left behind either');
  session.close();
});

// A browser past its wake for restore(): answers the restoration's commands
// and, if asked to, opens a dialog on a page as soon as its Page domain is
// enabled — a page that alerts on load. While the dialog is open nothing
// can run in the page: Runtime.evaluate is refused, as chromium would block.
function restoringBrowser({ alertOnLoad = false } = {}) {
  const upstream = new EventEmitter();
  upstream.close = () => {};
  const sent = [];
  let dialog = false;
  const reply = (msg, result, error) => queueMicrotask(() => upstream.emit('message', JSON.stringify({ id: msg.id, result, error })));
  upstream.send = (msg, options, cb) => {
    sent.push(msg);
    cb?.();
    switch (msg.method) {
      case 'Target.attachToTarget':
        return reply(msg, { sessionId: 'page-1' });
      case 'Browser.getWindowForTarget':
        return reply(msg, { windowId: 60 });
      case 'Page.enable':
        if (alertOnLoad && !dialog) {
          dialog = true;
          queueMicrotask(() => upstream.emit('message', JSON.stringify({ method: 'Page.javascriptDialogOpening', sessionId: msg.sessionId,
            params: { url: 'https://page.test/', type: 'alert', message: 'on load', defaultPrompt: '' } })));
          queueMicrotask(() => upstream.emit('message', JSON.stringify({ method: 'Page.loadEventFired', sessionId: msg.sessionId, params: { timestamp: 1 } })));
        }
        return reply(msg, {});
      case 'Page.handleJavaScriptDialog':
        dialog = false;
        return reply(msg, {});
      case 'Page.getFrameTree':
        return reply(msg, { frameTree: { frame: { id: 'frame-phys', loaderId: 'loader-1', url: 'about:blank' } } });
      case 'Runtime.evaluate':
        return dialog ? reply(msg, undefined, { code: -32000, message: 'Execution was blocked by a dialog' })
          : reply(msg, { result: { value: { state: 'complete', url: 'about:blank' } } });
      default:
        return reply(msg, {});
    }
  };
  return { upstream, sent, dialogOpen: () => dialog };
}

async function restoreWith(browser, prepare) {
  const session = new ContextSession({}, new EventEmitter(), wide);
  const client = [];
  session.on('message', (data) => client.push(JSON.parse(data)));
  const page = session.entry('page', 'tab', 'page', '');
  prepare?.(session, page);
  const pipe = { connect: async () => browser.upstream };
  await session.restore(pipe, [{ id: 'tab', physical: 'phys-tab', url: 'about:blank', navigate: false }]);
  return { session, client, page };
}

test('a page that opens a dialog while it is restored reaches its client, and the answer goes straight to the browser', async () => {
  const browser = restoringBrowser({ alertOnLoad: true });
  const { session, client } = await restoreWith(browser, (session, page) => {
    page.journal.record({ method: 'Page.enable', params: {} }, {});
    // the client dismisses what it is told (Playwright does, by default)
    session.on('message', (data) => {
      const msg = JSON.parse(data);
      if (msg.method === 'Page.javascriptDialogOpening') session.send({ id: 1, sessionId: msg.sessionId, method: 'Page.handleJavaScriptDialog', params: { accept: false } });
    });
  });
  assert.equal(session.mode, 'running', 'the restore finished: the page did not stay blocked on its dialog');
  const opening = client.filter((m) => m.method === 'Page.javascriptDialogOpening');
  assert.equal(opening.length, 1);
  assert.equal(opening[0].sessionId, 'page', 'on the client\'s own session');
  assert.equal(opening[0].params.message, 'on load');
  const answer = browser.sent.find((m) => m.method === 'Page.handleJavaScriptDialog');
  assert.equal(answer.sessionId, 'page-1', 'forwarded at once, on the physical session');
  assert.deepEqual(answer.params, { accept: false });
  assert.equal(browser.dialogOpen(), false);
  assert.deepEqual(client.find((m) => m.id === 1), { id: 1, sessionId: 'page', result: {} });
  assert.equal(session.queue.length, 0, 'nothing waited for a wake');
  // everything else the browser said meanwhile was still held back
  assert.equal(client.filter((m) => m.method === 'Page.loadEventFired').length, 0);
  session.close();
});

test('without the dialog event the same restore is stuck: that is what the client never saw', async () => {
  const browser = restoringBrowser({ alertOnLoad: true });
  // a client that is not told (the restoring phase used to drop the event)
  await assert.rejects(restoreWith(browser, (session, page) => page.journal.record({ method: 'Page.enable', params: {} }, {})),
    /Execution was blocked by a dialog/);
  assert.equal(browser.sent.filter((m) => m.method === 'Page.handleJavaScriptDialog').length, 0);
});

test('the bounds of a window whose page closed before hibernation are not replayed into nothing', async () => {
  const browser = restoringBrowser();
  const { session } = await restoreWith(browser, (session, page) => {
    session.windowTargets.set(5, 'closed-tab');
    session.windowTargets.set(6, 'tab');
    session.root.journal.record({ method: 'Browser.setWindowBounds', params: { windowId: 5, bounds: { left: 0 } } }, {});
    session.root.journal.record({ method: 'Browser.setWindowBounds', params: { windowId: 6, bounds: { left: 10 } } }, {});
    page.journal.record({ method: 'Page.enable', params: {} }, {});
  });
  assert.equal(session.mode, 'running');
  assert.deepEqual([...session.windowTargets], [[6, 'tab']], 'the closed window is not one of the context\'s any more');
  assert.equal(session.root.journal.states.has('Browser.setWindowBounds:5'), false);
  assert.equal(session.root.journal.states.has('Browser.setWindowBounds:6'), true);
  const replayed = browser.sent.filter((m) => m.method === 'Browser.setWindowBounds').map((m) => m.params.windowId);
  assert.deepEqual(replayed, [60], 'the live window\'s bounds, under the id this browser knows');
  session.close();
});

test('journal size is a running sum that stays what serializing the whole journal gives', () => {
  const j = new ContextJournal();
  const whole = () => JSON.stringify([...j.states]).length + JSON.stringify([...j.helpers]).length;
  assert.equal(j.bytes, 4);
  j.record({ method: 'Network.setExtraHTTPHeaders', params: { headers: { a: 'x'.repeat(300) } } }, {});
  j.record({ method: 'Page.enable', params: {} }, {});
  j.record({ method: 'Network.setExtraHTTPHeaders', params: { headers: { b: 'y' } } }, {}); // replaces the first
  j.record({ method: 'Page.addScriptToEvaluateOnNewDocument', params: { source: 'f()'.repeat(1000) } }, { identifier: 'init' });
  j.record({ method: 'Runtime.addBinding', params: { name: 'pw', executionContextName: 'utility' } }, {});
  assert.equal(j.bytes, whole());
  j.record({ method: 'Page.removeScriptToEvaluateOnNewDocument', params: { identifier: 'init' } }, {});
  j.record({ method: 'Runtime.removeBinding', params: { name: 'pw' } }, {});
  assert.equal(j.bytes, whole());
  j.record({ method: 'Browser.setWindowBounds', params: { windowId: 5, bounds: { windowState: 'normal' } } }, {});
  j.forget('Browser.setWindowBounds:5');
  j.forget('Browser.setWindowBounds:5'); // twice: nothing to let go of
  assert.equal(j.bytes, whole());
  assert.equal(j.states.size, 2);
  // an entry put in by hand is still counted
  j.helpers.set('helper', { msg: { params: { objectGroup: 'g' } }, contextId: 1 });
  assert.equal(j.bytes, whole());
  j.clearWorld();
  assert.equal(j.bytes, whole());
});

test('Target.detachFromTarget while closing an empty browser does not wake it', () => {
  let wakes = 0;
  const context = { state: 'closing', wake() { wakes++; return Promise.resolve(); } };
  const upstream = new EventEmitter();
  upstream.close = () => {};
  upstream.send = () => {};
  const session = new ContextSession(context, upstream, wide);
  session.entry('page-1', 'tab-1', 'page', '');
  session.mode = 'quiescing';
  const replies = [];
  session.on('message', (data) => replies.push(JSON.parse(data)));

  // Detaching both a still-tracked session and an already-detached session stays local.
  session.send({ id: 1, method: 'Target.detachFromTarget', params: { sessionId: 'page-1' } });
  session.send({ id: 2, method: 'Target.detachFromTarget', params: { sessionId: 'already-gone' } });
  assert.equal(wakes, 0);
  assert.equal(session.queue.length, 0);
  assert.equal(session.sessions.has('page-1'), false);
  assert.deepEqual(replies.filter((m) => m.id).map((m) => [m.id, m.result]), [[1, {}], [2, {}]]);
  session.close();
});
