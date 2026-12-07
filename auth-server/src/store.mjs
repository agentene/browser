// The persisted login + API key: one JSON file on the /browser mount (mode
// 0600, written by this service only):
//
//   {
//     "version": 1,
//     "instance": "<hex>",          // the session cookie's name suffix
//     "session": "<secret>",        // signs the sessions; replaced on every
//                                   // login change (= everyone signed out)
//     "web": { "login": true, "username": "admin", "password": "scrypt$…" }
//     "cdp": { "apiKey": "sha256$…" }   // absent = no API key
//   }
//
// Missing credentials (including legacy { "login": false }) need setup
// when ENABLE_AUTH=true. Deleting the file resets both credentials and key.
// An unreadable file prevents session and API key authorization.

import fs from 'node:fs';
import path from 'node:path';
import {
  hashApiKey, hashPassword, randomToken, readSession, signSession, verifyApiKey, verifyPassword,
} from './secrets.mjs';

// A session lasts SESSION_TTL_MS from its token's issue; a token older than
// SESSION_RENEW_AFTER_MS is replaced on the next renewal (POST api/renew,
// which client.js sends from every open web UI / console page). So a
// session ends 6-7 days after its last open page, not 7 days after login.
export const SESSION_TTL_MS = 7 * 24 * 3600 * 1000;
export const SESSION_RENEW_AFTER_MS = 24 * 3600 * 1000;
const RELOAD_EVERY_MS = 1000;

export class InputError extends Error {
  constructor(message, status = 400, code = '') {
    super(message);
    this.status = status;
    this.code = code; // a stable name the UIs translate by (ui.js: errorText)
  }
}

// What a user name / password / API key may be. The validators below return
// the code of the problem, or '' when the value is fine; PROBLEMS is the
// message that goes with a code. The UIs translate by the code and fall
// back to the message.
export const PROBLEMS = {
  usernameEmpty: 'the user name is empty',
  usernameCharacters: 'the user name may not contain spaces, colons or control characters',
  usernameTooLong: 'the user name is longer than 32 characters',
  passwordLength: 'the password must be 4 to 32 characters long',
  apiKeyString: 'the API key must be a string',
  apiKeyTooShort: 'the API key needs at least 8 characters',
  apiKeyTooLong: 'the API key is longer than 512 characters',
  apiKeyCharacters: 'the API key may only contain visible ASCII characters (no spaces)',
};

const problem = (code) => new InputError(PROBLEMS[code], 400, code);

function usernameFormatProblem(v) {
  if (typeof v !== 'string' || !v) return 'usernameEmpty';
  if (/[\s:]/.test(v) || /[\u0000-\u001f\u007f]/.test(v)) return 'usernameCharacters';
  return '';
}

export function usernameProblem(v) {
  const code = usernameFormatProblem(v);
  return code || (Array.from(v).length > 32 ? 'usernameTooLong' : '');
}

export function passwordProblem(v) {
  const length = typeof v === 'string' ? Array.from(v).length : 0;
  return length < 4 || length > 32 ? 'passwordLength' : '';
}

export function apiKeyProblem(v) {
  if (typeof v !== 'string') return 'apiKeyString';
  if (v === '') return '';
  if (v.length < 8) return 'apiKeyTooShort';
  if (v.length > 512) return 'apiKeyTooLong';
  if (!/^[\x21-\x7e]+$/.test(v)) return 'apiKeyCharacters';
  return '';
}

const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

export class AuthStore {
  constructor(file, log = () => {}) {
    this.file = file;
    this.log = log;
    this.data = {};
    this.broken = ''; // why the file cannot be used ('' = fine)
    this.stamp = null;
    this.checked = 0;
    this.load();
  }

  // --- the file ----------------------------------------------------------------

  load() {
    let stat;
    try {
      stat = fs.statSync(this.file);
    } catch (err) {
      if (err.code !== 'ENOENT') return this.fail(`cannot stat ${this.file}: ${err.message}`);
      if (this.stamp !== 'missing' && this.stamp !== null) this.log(`${this.file} is gone: not set up any more`);
      this.stamp = 'missing';
      this.data = {};
      this.broken = '';
      return;
    }
    const stamp = `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
    if (stamp === this.stamp) return;
    this.stamp = stamp;
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (!isObject(data)) throw new Error('not a JSON object');
      this.data = data;
      this.broken = '';
    } catch (err) {
      this.fail(`${this.file}: ${err.message}`);
    }
  }

  fail(message) {
    if (this.broken !== message) this.log(`${message} -> login and CDP API key checks locked until it is fixed or deleted`);
    this.broken = message;
    this.data = {};
  }

  // Picks up manual edits at most once a second. Report when the cookies
  // used by live connections have lost their signing key, name or user.
  refresh(now = Date.now()) {
    if (now - this.checked < RELOAD_EVERY_MS) return false;
    this.checked = now;
    const { session, instance } = this.data;
    const username = this.username;
    this.load();
    return session !== this.data.session || instance !== this.data.instance || username !== this.username;
  }

  // Written to last, like the console's settings file (cdp-gateway/src/
  // settings-file.mjs): the new content goes to a temporary file, which is
  // flushed to the disk before it replaces the credentials file by rename,
  // and the rename is flushed too. A crash or a power loss in between
  // leaves the old file or the new one, never a half-written one. The
  // file is 0600 whatever mode a leftover temporary file still had.
  save(next) {
    const data = { version: 1, ...next };
    data.instance ??= randomToken(6).replace(/[^A-Za-z0-9]/g, 'x');
    data.session ??= randomToken();
    const dir = path.dirname(this.file);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, `.${path.basename(this.file)}.tmp`);
    let fd;
    try {
      fd = fs.openSync(tmp, 'w', 0o600);
      fs.chmodSync(tmp, 0o600); // before the content: a leftover keeps its mode
      fs.writeFileSync(fd, `${JSON.stringify(data, null, 2)}\n`);
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      fs.renameSync(tmp, this.file);
    } finally {
      if (fd !== undefined) {
        try { fs.closeSync(fd); } catch { /* nothing left to close */ }
      }
      try { fs.unlinkSync(tmp); } catch (err) { if (err.code !== 'ENOENT') throw err; }
    }
    // The rename itself has to reach the disk too, or a crash could bring
    // the old file back. The new file is in place by now: a filesystem that
    // will not flush its directory is reported, not held against the save.
    let dirFd;
    try {
      dirFd = fs.openSync(dir, 'r');
      fs.fsyncSync(dirFd);
    } catch (err) {
      this.log(`${this.file}: its directory could not be flushed to the disk (${err.message})`);
    } finally {
      if (dirFd !== undefined) fs.closeSync(dirFd);
    }
    this.data = data;
    this.broken = '';
    const stat = fs.statSync(this.file);
    this.stamp = `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
  }

  // --- what it says ------------------------------------------------------------

  get hasLogin() {
    const web = this.data.web;
    // The current length policy applies when saving credentials. An older,
    // longer user name must still require its original password.
    return !usernameFormatProblem(web?.username) && typeof web.password === 'string' && web.password.length > 0;
  }
  get username() { return this.hasLogin ? this.data.web.username : null; }
  get apiKeySet() { return !this.broken && this.data.cdp?.apiKey !== undefined; }
  // per container, so two containers on one host (cookies ignore the port)
  // keep their sessions apart
  get cookieName() { return `agentene_session_${this.data.instance || 'new'}`; }

  // A session token's {u: user, exp, sid}, or null.
  session(token, now = Date.now()) {
    if (!this.hasLogin) return null;
    const s = readSession(this.data.session, token, now);
    return s?.u === this.data.web.username ? s : null;
  }

  // The user a session token stands for, or null.
  sessionUser(token) {
    return this.session(token)?.u ?? null;
  }

  // ms until a session (from session()) is due for a fresh token; <= 0 = due
  static renewIn(session, now = Date.now()) {
    return session.exp - SESSION_TTL_MS + SESSION_RENEW_AFTER_MS - now;
  }

  newSession(sid) {
    return signSession(this.data.session, this.data.web.username, SESSION_TTL_MS, Date.now(), sid);
  }

  async checkLogin(username, password) {
    if (!this.hasLogin) return false;
    // always hash, so a wrong user name takes as long as a wrong password
    const web = this.data.web;
    const ok = await verifyPassword(String(password ?? ''), web.password);
    return ok && this.data.web === web && username === web.username;
  }

  // Whether a CDP request may pass: no key set, or the right one.
  cdpAllowed(given) {
    if (this.broken) return false;
    if (!this.apiKeySet) return true;
    return verifyApiKey(given, this.data.cdp.apiKey);
  }

  // --- changes -----------------------------------------------------------------

  async setup({ username, password }) {
    if (this.broken) throw new InputError(this.broken, 409);
    if (this.hasLogin) throw new InputError('already set up', 409, 'alreadySetUp');
    await this.setLogin(username, password);
  }

  // Rotate the session secret with the credentials. While scrypt runs,
  // another request may finish setup, log out the caller, or update the
  // independent CDP key.
  async setLogin(username, password, canCommit) {
    const code = usernameProblem(username) || passwordProblem(password);
    if (code) throw problem(code);
    const previous = this.data.web;
    const hash = await hashPassword(password);
    if (canCommit && !canCommit()) throw new InputError('sign in first', 401, 'signInFirst');
    if (this.broken || this.data.web !== previous) throw new InputError('login configuration changed, reload the page', 409, 'loginChanged');
    this.save({ ...this.data, session: randomToken(), web: { login: true, username, password: hash } });
    this.log(`login set for user "${username}"`);
  }

  // '' (no key) removes a configured key: the caller decides whether the
  // request said so on purpose (server.mjs: PUT api/apikey).
  setApiKey(key) {
    if (this.broken) throw new InputError(this.broken, 409);
    const code = apiKeyProblem(key);
    if (code) throw problem(code);
    const { cdp, ...rest } = this.data;
    this.save(key ? { ...rest, cdp: { apiKey: hashApiKey(key) } } : rest);
    this.log(key ? 'CDP API key set' : 'CDP API key removed: the CDP endpoint is open');
  }
}
