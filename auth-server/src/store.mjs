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
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

// What a user name / password / API key may be; each returns the error
// message, or '' when the value is fine.
function usernameFormatProblem(v) {
  if (typeof v !== 'string' || !v) return 'the user name is empty';
  if (/[\s:]/.test(v) || /[\u0000-\u001f\u007f]/.test(v)) return 'the user name may not contain spaces, colons or control characters';
  return '';
}

export function usernameProblem(v) {
  const problem = usernameFormatProblem(v);
  if (problem) return problem;
  return Array.from(v).length > 32 ? 'the user name is longer than 32 characters' : '';
}

export function passwordProblem(v) {
  const length = typeof v === 'string' ? Array.from(v).length : 0;
  return length < 4 || length > 32 ? 'the password must be 4 to 32 characters long' : '';
}

export function apiKeyProblem(v) {
  if (typeof v !== 'string') return 'the API key must be a string';
  if (v === '') return '';
  if (v.length < 8) return 'the API key needs at least 8 characters';
  if (v.length > 512) return 'the API key is longer than 512 characters';
  if (!/^[\x21-\x7e]+$/.test(v)) return 'the API key may only contain visible ASCII characters (no spaces)';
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

  save(next) {
    const data = { version: 1, ...next };
    data.instance ??= randomToken(6).replace(/[^A-Za-z0-9]/g, 'x');
    data.session ??= randomToken();
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = path.join(path.dirname(this.file), `.${path.basename(this.file)}.tmp`);
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, this.file);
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
    if (this.hasLogin) throw new InputError('already set up', 409);
    await this.setLogin(username, password);
  }

  // Rotate the session secret with the credentials. While scrypt runs,
  // another request may finish setup or update the independent CDP key.
  async setLogin(username, password) {
    const problem = usernameProblem(username) || passwordProblem(password);
    if (problem) throw new InputError(problem);
    const previous = this.data.web;
    const hash = await hashPassword(password);
    if (this.broken || this.data.web !== previous) throw new InputError('login configuration changed, reload the page', 409);
    this.save({ ...this.data, session: randomToken(), web: { login: true, username, password: hash } });
    this.log(`login set for user "${username}"`);
  }

  setApiKey(key) {
    if (this.broken) throw new InputError(this.broken, 409);
    const problem = apiKeyProblem(key);
    if (problem) throw new InputError(problem);
    const { cdp, ...rest } = this.data;
    this.save(key ? { ...rest, cdp: { apiKey: hashApiKey(key) } } : rest);
    this.log(key ? 'CDP API key set' : 'CDP API key removed: the CDP endpoint is open');
  }
}
