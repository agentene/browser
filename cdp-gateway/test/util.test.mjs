// util.mjs's helpers: one that does not exit is killed and reported, never
// waited for (node --test).

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { HELPER_TIMEOUT_MS, output, run } from '../src/util.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cdp-util-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

// Whether a process is gone (its pid answers nothing), allowing for the
// moment between a kill and the parent reaping it.
async function gone(pid) {
  for (let i = 0; i < 100; i++) {
    try { process.kill(pid, 0); } catch { return true; }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return false;
}

test('run: the exit code, an Error when it could not start, never a rejection', async () => {
  assert.equal(await run('true'), 0);
  assert.equal(await run('false'), 1);
  assert.equal(await run('sh', ['-c', 'exit 3']), 3);
  assert.equal(await run('sh', ['-c', 'kill -TERM $$']), null, 'a signal: no exit code, so not 0');
  const missing = await run('cdp-gateway-no-such-helper');
  assert.ok(missing instanceof Error, 'could not be started');
  assert.match(missing.message, /ENOENT/);
});

test('output: stdout on success, \'\' otherwise', async () => {
  assert.equal(await output('echo', ['ok']), 'ok\n');
  assert.equal(await output('sh', ['-c', 'echo out; echo err >&2; exit 1']), '');
  assert.equal(await output('cdp-gateway-no-such-helper'), '');
});

test('a helper that does not exit in time is killed and reported, not waited for', { timeout: 15000 }, async () => {
  // the hung helper notes its pid, so the test can see it go
  const pidFile = path.join(dir, 'pid');
  const hang = ['-e', `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 60000)`];
  const started = Date.now();
  const timedOut = await run(process.execPath, hang, { timeout: 300 });
  assert.ok(Date.now() - started < 5000, `it took ${Date.now() - started}ms: the per-call timeout did not apply`);
  assert.ok(timedOut instanceof Error, 'a failure, not an exit code');
  assert.match(timedOut.message, /timed out after 300ms/);
  assert.notEqual(timedOut, 0);
  assert.ok(await gone(Number(fs.readFileSync(pidFile, 'utf8'))), 'the hung helper was killed');

  const late = ['-e', 'setTimeout(() => process.stdout.write("late"), 60000)'];
  const t0 = Date.now();
  assert.equal(await output(process.execPath, late, { timeout: 300 }), '');
  assert.ok(Date.now() - t0 < 5000);

  // the default bound, and a helper that honours it is unaffected
  assert.equal(HELPER_TIMEOUT_MS, 5000);
  assert.equal(await output('echo', ['in time']), 'in time\n');
});
