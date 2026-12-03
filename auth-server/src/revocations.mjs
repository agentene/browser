// Sessions ended by a logout, in memory only.
//
// The sessions are stateless by design (secrets.mjs): a token is good while
// its signature verifies, its user is the configured one and it has not
// expired — nothing is kept per session. A logout is the one thing that has
// to be remembered: the session's id goes into this set, and every check
// that reads a cookie asks it (server.mjs: sessionOf). The id is what a
// login keeps across its renewals, so a token renewed before the logout
// ends with it.
//
// The set lives in the process, nothing else does: a restart of the service
// clears it, and a restart rotates nothing else either (the tokens are
// stateless by design), so a session that was logged out is good again
// after one — for as long as its token lasts. A login change needs no
// entry: its new signing secret ends every session by itself.
//
// Keyed by a digest of the session id, the way the API key is stored as a
// digest: the set never holds what a cookie carries. An entry lives until
// the last moment a token of that session could be valid — the logout time
// plus SESSION_TTL_MS (no token is issued for longer, and a revoked session
// is never renewed; the logged-out token's own expiry would be too early
// for a later renewal). Entries past it are dropped whenever the set is
// touched, and should logouts ever outnumber them, the oldest go first at
// MAX_REVOKED (the closest to expiry).

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { SESSION_TTL_MS } from './store.mjs';

export const MAX_REVOKED = 10_000;

const digest = (sid) => crypto.createHash('sha256').update(String(sid)).digest('hex');

export class Revocations {
  constructor({ max = MAX_REVOKED, ttlMs = SESSION_TTL_MS, file = null, log = () => {} } = {}) {
    this.max = max;
    this.ttlMs = ttlMs;
    this.file = file;
    this.log = log;
    this.until = new Map(); // digest of a session id -> time its last token has expired
    if (file) this.load();
  }

  get size() {
    return this.until.size;
  }

  load(now = Date.now()) {
    if (!this.file) return;
    let raw;
    try {
      raw = fs.readFileSync(this.file, 'utf8');
    } catch {
      return;
    }
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [key, until] of Object.entries(parsed)) {
          if (typeof until === 'number' && until > now) this.until.set(key, until);
        }
        while (this.until.size > this.max) this.until.delete(this.until.keys().next().value);
      }
    } catch (err) {
      this.log(`revocations: ignoring unreadable ${this.file}: ${err.message}`);
    }
  }

  save() {
    if (!this.file) return;
    if (!this.until.size) {
      try { fs.rmSync(this.file, { force: true }); } catch { /* best effort */ }
      return;
    }
    const dir = path.dirname(this.file);
    const tmp = path.join(dir, `.${path.basename(this.file)}.tmp`);
    let fd;
    try {
      fs.mkdirSync(dir, { recursive: true });
      fd = fs.openSync(tmp, 'w', 0o600);
      fs.fchmodSync(fd, 0o600);
      fs.writeFileSync(fd, `${JSON.stringify(Object.fromEntries(this.until))}\n`);
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      fs.renameSync(tmp, this.file);
    } catch (err) {
      if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } }
      try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
      this.log(`revocations: could not persist ${this.file}: ${err.message}`);
    }
  }

  clear() {
    this.until.clear();
    if (this.file) {
      try { fs.rmSync(this.file, { force: true }); } catch { /* best effort */ }
    }
  }

  // Ends every token of a session ({sid, exp} as store.session() returns).
  revoke({ sid, exp = 0 }, now = Date.now()) {
    this.prune(now);
    const key = digest(sid);
    this.until.delete(key); // again: the newest entry again
    this.until.set(key, Math.max(exp, now + this.ttlMs));
    while (this.until.size > this.max) this.until.delete(this.until.keys().next().value);
    this.save();
  }

  // Whether a session id was logged out and could still have a valid token.
  has(sid, now = Date.now()) {
    const key = digest(sid);
    const until = this.until.get(key);
    if (until === undefined) return false;
    if (until > now) return true;
    this.until.delete(key);
    return false;
  }

  // Forgets the entries no token of any session can outlive any more.
  prune(now = Date.now()) {
    for (const [key, until] of this.until) {
      if (until <= now) this.until.delete(key);
    }
  }
}
