// The X11 front watcher (desktop.mjs) and the console that uses it
// (console-live.mjs): a console never stops a watcher it did not start, and
// a watcher that dies while wanted comes back (node --test).

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

// python3 as far as the gateway is concerned: front-window.py's life in a
// few lines. It notes each start, crashes while a marker file exists, and
// lives until its stdin closes otherwise. (DISPLAY_BACKEND is unset: X11.)
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cdp-front-'));
const log = path.join(tmp, 'front-window.log');
const crash = path.join(tmp, 'crash');
fs.writeFileSync(path.join(tmp, 'python3'), `#!/bin/sh
printf 'start %s\n' "$*" >> ${JSON.stringify(log)}
if [ -f ${JSON.stringify(crash)} ]; then echo "Xlib.error.DisplayConnectionError: Can't connect to display" >&2; exit 1; fi
cat >/dev/null
printf 'end\n' >> ${JSON.stringify(log)}
`, { mode: 0o755 });
process.env.PATH = `${tmp}${path.delimiter}${process.env.PATH}`;
process.env.CDP_GATEWAY_DESKTOP_ENABLED = 'true'; // the console watches the front window

const lines = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : []);
const started = () => lines().filter((line) => line.startsWith('start')).length;
const ended = () => lines().filter((line) => line === 'end').length;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(what, ms = 5000) {
  for (const end = Date.now() + ms; ; await wait(20)) {
    if (what()) return true;
    if (Date.now() > end) return what();
  }
}

const socket = () => Object.assign(new EventEmitter(), {
  readyState: 1, bufferedAmount: 0, send() {},
  close() { if (this.readyState === 3) return; this.readyState = 3; this.emit('close'); },
});

let contexts;
let subscribe;
let watchFront;
let unwatchFront;
before(async () => {
  ({ contexts } = await import('../src/contexts.mjs'));
  ({ subscribe } = await import('../src/console-live.mjs'));
  ({ watchFront, unwatchFront } = await import('../src/desktop.mjs'));
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('a console that leaves before its first tick ended stops no front watcher: it started none', { timeout: 15000 }, async (t) => {
  // the input overlay's own use of the watcher, as input-overlay.mjs does
  watchFront();
  assert.ok(await until(() => started() === 1), 'the overlay\'s watcher runs');

  // a browser whose tab listing answers when the test says so
  const entered = Promise.withResolvers();
  const answer = Promise.withResolvers();
  const context = { name: 'context-1', state: 'running', snapshot: null, pipe: { call() { entered.resolve(); return answer.promise; } } };
  t.mock.method(contexts, 'names', () => [context.name]);
  t.mock.method(contexts, 'get', (name) => (name === context.name ? context : undefined));

  const leaving = socket();
  const subscribing = subscribe(leaving);
  await entered.promise; // its first tick is under way, its watchers not yet on
  leaving.close(); // and it is gone
  answer.resolve({ targetInfos: [] });
  await subscribing;
  await wait(300);
  assert.equal(ended(), 0, 'the overlay\'s watcher was not ended on its behalf');
  assert.equal(started(), 1);

  // a console that stays starts its share of the watching, and stops it, paired
  const staying = socket();
  await subscribe(staying);
  staying.close();
  await wait(300);
  assert.equal(ended(), 0, 'the overlay still watches, so the watcher stays');

  // the last of them leaving is what ends it
  unwatchFront();
  assert.ok(await until(() => ended() === 1));
});

test('a front watcher that dies while wanted is started again, each time later, and what it says is logged', { timeout: 20000 }, async (t) => {
  const said = [];
  t.mock.method(console, 'log', (...args) => said.push(args.join(' ')));
  // what this test started and ended, apart from the tests before it
  const base = { started: started(), ended: ended() };
  const starts = () => started() - base.started;
  const ends = () => ended() - base.ended;
  // every watch of this test is undone at the end, whatever happened: a
  // watcher left wanted would keep the process alive
  let users = 0;
  const watch = () => { users++; watchFront(); };
  const unwatch = () => { if (users > 0) { users--; unwatchFront(); } };
  fs.writeFileSync(crash, '');
  watch();
  try {
    // it dies at once, twice: the restarts come after 1 s, then 2 s
    assert.ok(await until(() => starts() === 2), 'restarted once');
    await wait(1200);
    assert.equal(starts(), 2, 'the second restart waits twice as long (no tight respawn loop)');
    assert.ok(said.some((line) => /front-window\.py: Xlib\.error\.DisplayConnectionError: Can't connect to display/.test(line)), said.join('\n'));
    assert.ok(said.some((line) => /front-window\.py: exited \(1\); restarting in 1000ms/.test(line)), said.join('\n'));
    assert.ok(said.some((line) => /front-window\.py: exited \(1\); restarting in 2000ms/.test(line)), said.join('\n'));
    // the desktop comes back: the next one lives
    fs.rmSync(crash);
    assert.ok(await until(() => starts() === 3), 'restarted a second time');
    await wait(400);
    assert.equal(starts(), 3);
    assert.equal(ends(), 0);

    // while wanted it is the one watcher, whoever else needs it; the last one leaving ends it
    watch();
    await wait(200);
    assert.equal(starts(), 3, 'no second watcher for a second user');
    unwatch();
    await wait(200);
    assert.equal(ends(), 0);
    unwatch();
    assert.ok(await until(() => ends() === 1));
    await wait(1500);
    assert.equal(starts(), 3, 'not wanted: nothing is restarted');
  } finally {
    fs.rmSync(crash, { force: true });
    while (users > 0) unwatch();
  }
});
