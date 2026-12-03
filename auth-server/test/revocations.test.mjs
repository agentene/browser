// Unit tests for the sessions a logout ends (revocations.mjs): in memory,
// keyed by digest, bounded, and an entry leaves once no token of its
// session can be valid any more (node --test).

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Revocations } from '../src/revocations.mjs';

test('a logged-out session is refused until its last token can have expired, then leaves the set', () => {
  const revoked = new Revocations({ ttlMs: 1000 });
  assert.equal(revoked.has('sid-a', 0), false);
  revoked.revoke({ sid: 'sid-a', exp: 500 }, 0);
  assert.equal(revoked.has('sid-a', 999), true);
  assert.equal(revoked.has('sid-a', 1000), false); // the whole TTL after the logout, not just the token's 500
  assert.equal(revoked.size, 0);
  // a token renewed before the logout outlives the one that was logged out
  revoked.revoke({ sid: 'sid-b', exp: 5000 }, 10_000);
  assert.equal(revoked.has('sid-b', 10_999), true);
  assert.equal(revoked.has('sid-b', 11_000), false);
  // an expiry further away than that (the clock went back) is honoured
  revoked.revoke({ sid: 'sid-c', exp: 50_000 }, 20_000);
  assert.equal(revoked.has('sid-c', 49_999), true);
  assert.equal(revoked.has('sid-c', 50_000), false);
  assert.equal(revoked.size, 0);
});

test('the set holds digests of the session ids, stays bounded, and drops what expired', () => {
  const revoked = new Revocations({ ttlMs: 1000, max: 2 });
  for (const sid of ['sid-a', 'sid-b', 'sid-c']) revoked.revoke({ sid }, 0);
  assert.equal(revoked.size, 2);
  assert.equal(revoked.has('sid-a', 1), false); // the oldest went first
  assert.equal(revoked.has('sid-c', 1), true);
  assert.ok([...revoked.until.keys()].every((key) => /^[0-9a-f]{64}$/.test(key)), 'digests, never the ids');
  // the same session again (a second logout of a token that was still out there) is one entry
  revoked.revoke({ sid: 'sid-c' }, 500);
  assert.equal(revoked.size, 2);
  assert.equal(revoked.has('sid-c', 1499), true);
  // entries no token can outlive are pruned when the set is touched
  revoked.revoke({ sid: 'sid-d' }, 2000);
  assert.equal(revoked.size, 1);
  assert.equal(revoked.has('sid-c', 2000), false);
  assert.equal(revoked.has('sid-d', 2000), true);
  // an id is anything non-empty a verified token carries (a legacy one is a hash)
  revoked.revoke({ sid: 'legacy-😀-id' }, 2000);
  assert.equal(revoked.has('legacy-😀-id', 2000), true);
  assert.equal(revoked.has('legacy-😀-i', 2000), false);
});

test('persisted revocations survive a service restart and clear on rotation', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'revocations-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'auth.json.revocations');
  const now = Date.now();
  const first = new Revocations({ ttlMs: 60_000, file });
  first.revoke({ sid: 'sid-persisted' }, now);
  assert.equal(fs.existsSync(file), true);
  const reloaded = new Revocations({ ttlMs: 60_000, file });
  assert.equal(reloaded.has('sid-persisted', now + 1000), true);
  reloaded.clear();
  assert.equal(fs.existsSync(file), false);
  assert.equal(new Revocations({ ttlMs: 60_000, file }).has('sid-persisted', now + 1000), false);
});
