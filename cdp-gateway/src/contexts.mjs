// Isolated contexts: one chromium each, on a clone of the main profile,
// driven over its DevTools pipe (pipe.mjs) like the main browser.

import { createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { notifyChange } from './changes.mjs';
import {
  CONTEXT_COLORS, CONTEXTS_DIR, MAIN_PROFILE, MAX_CONTEXTS, CONTEXTS_OVERFLOW, HIBERNATED_MAX, WAYLAND,
  appId, readFlags,
} from './config.mjs';
import { browserReady, launchChromium, openChromiumSession, prepareBrowserLaunch } from './launch.mjs';
import { restoreScreen } from './screen.mjs';
import { cloneProfile, preparePrefs } from './profile.mjs';
import { copyCookies, restoreLocalStorage, snapshotLocalStorage } from './storage-sync.mjs';
import { killGroup, log, sleep } from './util.mjs';
import { ContextSession } from './context-session.mjs';
import { captureTabs, nativeRestore, restoreTabs, parkSessionFiles, finishSessionFiles } from './context-restore.mjs';
import { pageInfos } from './targets.mjs';
import { CdpClient } from './cdp-client.mjs';

const STARTUP_TIMEOUT_MS = 15_000;

// The chromium flags for the proxy a client's Target.createBrowserContext
// names (proxyServer, proxyBypassList — Playwright's newContext({ proxy })).
// The context is a chromium of its own, so they become its command line,
// after the main browser's flags (CHROMIUM_EXTRA_ARGS included): the
// client asked for this context in particular. Each is one argv element,
// so nothing in them can become another flag; control characters and
// (in the server) whitespace are refused all the same.
export function proxyFlags({ proxyServer, proxyBypassList } = {}) {
  const flags = [];
  if (proxyServer === undefined || proxyServer === '') {
    if (proxyBypassList !== undefined && proxyBypassList !== '') throw new Error('proxyBypassList needs a proxyServer');
    return flags;
  }
  if (typeof proxyServer !== 'string' || /[\x00-\x20\x7f]/.test(proxyServer)) throw new Error('proxyServer is not a valid proxy server');
  flags.push(`--proxy-server=${proxyServer}`);
  if (proxyBypassList !== undefined && proxyBypassList !== '') {
    if (typeof proxyBypassList !== 'string' || /[\x00-\x1f\x7f]/.test(proxyBypassList)) throw new Error('proxyBypassList is not a valid bypass list');
    flags.push(`--proxy-bypass-list=${proxyBypassList}`);
  }
  return flags;
}

export class Context {
  constructor(registry, index, client, proxy = []) {
    this.registry = registry;
    this.name = `context-${index}`;
    this.color = CONTEXT_COLORS[(index - 1) % CONTEXT_COLORS.length];
    this.client = client; // remote address of the CDP client that owns it
    this.proxy = proxy; // proxyFlags() of the client's createBrowserContext
    this.dir = path.join(CONTEXTS_DIR, this.name);
    this.profile = path.join(this.dir, 'profile');
    this.createdAt = new Date().toISOString();
    this.proc = null;
    this.pipe = null; // its DevTools pipe (pipe.mjs)
    this.mux = null; // the client connection it is attached to (mux.mjs)
    this.destroyed = false;
    // armed from here on, before the process exists: an exit during startup
    // is destroyed the same way (destroy is idempotent) instead of relying
    // on the later startup steps failing
    this.onExit = () => this.destroy('chromium exited');
    this.state = 'starting';
    this.slot = true;
    this.holds = 0;
    this.relays = 0;
    this.lastUsedAt = Date.now();
    this.session = null;
    this.snapshot = null;
    this.hibernatedAt = null;
    this.lastError = '';
    this.restoreWarning = '';
    this.starting = null;
    this.waking = null;
    this.wakeActive = false;
    this.hibernating = null;
    this.closing = null;
    this.destroying = null;
    this.alive = () => true;
  }

  async start() {
    const t0 = Date.now();
    await fs.mkdir(this.dir, { recursive: true });
    let localStorageSnapshot = new Map();
    try {
      localStorageSnapshot = await snapshotLocalStorage();
    } catch (err) {
      log(`${this.name}: localStorage snapshot skipped: ${err.message}`);
    }
    await cloneProfile(MAIN_PROFILE, this.profile);
    await preparePrefs(this.profile, this.color);
    const tClone = Date.now();

    await this.launch(false);
    const { pipe } = this;

    // Both sync steps are best effort: the profile clone on disk already
    // carries most of the storage, so one of them failing must not fail the
    // whole context — a warning is all it takes
    let cookies = 0;
    try {
      cookies = await copyCookies(pipe);
    } catch (err) {
      log(`${this.name}: cookie sync skipped: ${err.message}`);
    }
    let origins = 0;
    try {
      origins = await restoreLocalStorage(pipe, localStorageSnapshot);
    } catch (err) {
      log(`${this.name}: localStorage restore skipped: ${err.message}`);
    }
    if (this.destroyed) throw new Error('isolated CDP context exited during startup');
    await this.watchPages();
    log(`${this.name}: up (pid ${this.proc?.pid}; clone ${tClone - t0}ms, total ${Date.now() - t0}ms; synced from main: ${cookies} cookies, localStorage of ${origins} open origin(s))`);
  }

  async launch(restore) {
    if (this.destroyed || !this.alive()) throw new Error('context owner disconnected');
    // Only reached after the previous process group exited. A forced stop
    // can leave these profile-local symlinks behind (as for main-browser).
    for (const name of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
      await fs.rm(path.join(this.profile, name), { force: true });
    }
    let flags = readFlags();
    flags = flags.concat([
      `--user-data-dir=${this.profile}`,
      // Start empty; native restoration opens the saved window via Chrome's
      // existing-profile command, without creating a temporary blank tab.
      // The pipe keeps an empty Chromium alive, so watchPages() handles last-tab closure.
      '--no-startup-window',
      ...(restore ? ['--restore-last-session'] : []),
      ...this.proxy,
    ]);
    // the Wayland app_id focus() raises this context's windows by
    if (WAYLAND) flags.push(`--class=${appId(this.name)}`);
    const env = await prepareBrowserLaunch(this.profile);
    const logPath = path.join(this.dir, 'chromium.log');
    const logFile = createWriteStream(logPath, { flags: 'a' });
    // an error on the log (cannot be opened, the disk filled up) would be an
    // unhandled 'error' event otherwise, which takes the whole gateway (and
    // so the container) down; chromium writes to the file itself
    logFile.on('error', (err) => log(`${this.name}: ${logPath}: ${err.message}`));
    await new Promise((resolve, reject) => {
      logFile.once('open', resolve);
      logFile.once('error', reject);
    });
    await restoreScreen();
    if (this.destroyed || !this.alive()) { logFile.end(); throw new Error('context was deleted or its owner disconnected'); }
    const { proc, pipe } = launchChromium(flags, logFile, this.name, env);
    this.proc = proc;
    this.pipe = pipe;
    // a failed spawn (EAGAIN, ENOMEM, ...) is an 'error' event and no 'exit';
    // unhandled it would take the whole gateway down
    proc.on('error', (err) => {
      log(`${this.name}: chromium: ${err.message}`);
      if (!proc.pid) { logFile.end(); pipe.close(); if (this.proc === proc) { this.proc = null; this.pipe = null; } }
    });
    proc.once('exit', (code, signal) => {
      log(`${this.name}: chromium exited (code=${code} signal=${signal})`);
      logFile.end();
      killGroup(proc.pid, 'SIGKILL');
      if (this.proc !== proc) return;
      this.proc = null;
      this.pipe = null;
      if (['running', 'starting'].includes(this.state) && !this.destroyed) this.onExit?.();
    });
    await browserReady(proc, pipe, STARTUP_TIMEOUT_MS, logPath);
    if (this.destroyed || !this.alive()) throw new Error('context was deleted or its owner disconnected');
    if (restore) await openChromiumSession(proc, flags, logFile, env, STARTUP_TIMEOUT_MS);
  }

  async connect() {
    this.session = new ContextSession(this, await this.pipe.connect());
    return this.session;
  }

  async watchPages() {
    const pipe = this.pipe;
    const client = await CdpClient.connect(pipe);
    const pages = new Set();
    client.on('Target.targetCreated', ({ targetInfo }) => pages.add(targetInfo.targetId));
    client.on('Target.targetDestroyed', ({ targetId }) => {
      // A fresh context starts empty. Only the loss of its last page closes it;
      // worker shutdown and the temporary tabs used during restore do not.
      if (!pages.delete(targetId) || pages.size || this.pipe !== pipe || this.state !== 'running') return;
      this.closeEmpty().catch((err) => log(`${this.name}: closing empty browser: ${err.message}`));
    });
    await client.send('Target.setDiscoverTargets', { discover: true, filter: [{ type: 'page' }] });
  }

  closeEmpty() {
    if (this.closing) return this.closing;
    // Closing only releases capacity. Run outside the registry queue so a
    // creation waiting for that slot cannot deadlock the close behind itself.
    this.closing = Promise.resolve().then(async () => {
      // A hold is one action (a tab being opened, a focus) and short by
      // construction. Should one ever leak, waiting for it here would pin an
      // empty browser and its slot for good: the wait ends with the registry's
      // capacity budget, and the browser simply stays (makeRoom still knows
      // it as an empty LRU candidate).
      const waitUntil = Date.now() + this.registry.waitMs;
      while (this.holds && this.state === 'running' && !this.destroyed && Date.now() < waitUntil) await sleep(20);
      if (this.destroyed || this.state !== 'running') return;
      if (this.holds) {
        log(`${this.name}: last tab closed, but a browser action is still in progress after ${this.registry.waitMs / 1000}s; the browser stays`);
        return;
      }
      // Incognito contexts cannot survive a process replacement, even empty ones.
      if (this.mux?.innerContexts.size || this.session?.blockedReason) return;
      this.state = 'closing';
      if (this.session) this.session.mode = 'quiescing';
      try {
        // Fence commands already sent before quiescing. A concurrently opened
        // page wins; never stop a browser based only on an old destruction event.
        if ((await pageInfos(this.pipe)).length || this.mux?.innerContexts.size || this.session?.blockedReason) return;
        this.snapshot = { tabs: [], current: null };
        this.selected = null;
        this.restoredTargets = null;
        this.restoreWarning = '';
        this.lastError = '';
        this.session?.suspend({ keepPages: false });
        notifyChange();
        this.snapshot.forced = await this.stop(true);
        if (this.snapshot.forced) this.restoreWarning = 'browser required a signal to stop; recent unsaved state may be lost';
        this.slot = false;
        if (this.destroyed) return;
        this.state = 'stopped';
        this.hibernatedAt = null;
        log(`${this.name}: closed (last tab closed; profile retained)`);
      } catch (err) {
        this.lastError = err.message;
        if (!this.pipe || this.pipe.closed) this.destroy('chromium exited while closing');
        throw err;
      } finally {
        if (this.state === 'closing') {
          this.state = 'running';
          if (this.session) { this.session.mode = 'running'; this.session.flush(); }
        }
        notifyChange();
      }
    }).finally(() => { this.closing = null; });
    return this.closing;
  }

  touch() { this.lastUsedAt = Date.now(); }
  get blockedReason() {
    if (this.mux?.innerContexts.size) return 'browser contains incognito contexts';
    if (this.relays) return 'a direct page connection is attached';
    if (this.holds) return 'browser action is in progress';
    return this.session?.blockedReason ?? '';
  }

  hibernate(reason = 'requested via console') {
    return this.registry.serialize(async () => {
      await this.closing;
      if (this.state === 'hibernated') return;
      await this.hibernateNow(reason);
      await this.registry.trim();
    });
  }

  // deadline: nothing in here waits past that instant (makeRoom's capacity
  // wait); Infinity for a hibernation asked for in its own right.
  hibernateNow(reason, deadline = Infinity) {
    if (this.hibernating) return this.hibernating;
    this.hibernating = (async () => {
      await this.closing;
      if (this.destroyed || this.state !== 'running') throw new Error('context is not running');
      if (this.blockedReason) throw new Error(this.blockedReason);
      this.state = 'hibernating';
      if (this.session) this.session.mode = 'quiescing';
      notifyChange();
      try {
        this.snapshot = await captureTabs(this, deadline);
      } catch (err) {
        this.lastError = `snapshot failed: ${err.message}`;
        if (!this.destroyed && (!this.pipe || this.pipe.closed)) {
          this.destroy('chromium exited while hibernating');
          throw err;
        }
        this.state = this.destroyed ? 'destroying' : 'running';
        if (this.session && !this.destroyed) { this.session.mode = 'running'; this.session.flush(); }
        notifyChange();
        throw err;
      }
      this.session?.suspend();
      this.snapshot.forced = await this.stop(true);
      if (this.snapshot.forced) this.restoreWarning = 'browser required a signal to stop; recent unsaved state may be lost';
      this.slot = false;
      if (this.destroyed) return;
      this.state = 'hibernated';
      this.hibernatedAt = new Date().toISOString();
      log(`${this.name}: hibernated (${reason}; ${this.snapshot.tabs.length} saved tabs)`);
      notifyChange();
    })().finally(() => { this.hibernating = null; });
    return this.hibernating;
  }

  wake(reason = 'explicit request') {
    if (this.destroyed) return Promise.reject(new Error('context is gone'));
    if (this.closing) return this.closing.then(() => this.wake(reason));
    if (this.state === 'running') { this.touch(); return Promise.resolve(); }
    if (this.waking) return this.waking;
    this.waking = this.registry.serialize(async () => {
      if (this.destroyed) throw new Error('context is gone');
      if (this.state === 'running') return;
      const previousState = this.state;
      await this.registry.makeRoom(this);
      if (this.destroyed) throw new Error('context is gone');
      this.slot = true;
      this.state = 'waking';
      this.wakeActive = true;
      this.lastError = '';
      this.restoreWarning = this.snapshot?.forced ? 'browser required a signal to stop; recent unsaved state may be lost' : '';
      log(`${this.name}: ${previousState === 'stopped' ? 'starting' : 'waking'} (${reason})`);
      notifyChange();
      try {
        let native = nativeRestore(this);
        if (!native) await parkSessionFiles(this);
        await this.launch(native);
        let pages;
        try { pages = await restoreTabs(this, native); }
        catch (err) {
          if (!native || this.destroyed) throw err;
          this.restoreWarning = `${err.message}; restored URLs instead`;
          log(`${this.name}: ${this.restoreWarning}`);
          await this.stop(true);
          await parkSessionFiles(this);
          native = false;
          await this.launch(false);
          pages = await restoreTabs(this, false);
        }
        if (this.session) await this.session.restore(this.pipe, pages);
        else for (const p of pages.filter((p) => p.navigate)) {
          const { sessionId } = await this.pipe.call('Target.attachToTarget', { targetId: p.physical, flatten: true });
          await this.pipe.call('Page.navigate', { url: p.url }, { sessionId });
          await this.pipe.call('Target.detachFromTarget', { sessionId });
        }
        this.restoredTargets = new Map(pages.map((p) => [p.id, p.physical]));
        const current = pages.find((p) => p.id === this.snapshot?.current);
        if (current) await this.pipe.call('Target.activateTarget', { targetId: current.physical });
        if (this.destroyed) throw new Error('context was deleted');
        await this.watchPages();
        await finishSessionFiles(this, true);
        if (this.destroyed) throw new Error('context was deleted');
        this.state = 'running';
        this.hibernatedAt = null;
        this.touch();
        this.session?.flush();
        log(`${this.name}: resumed (${pages.length} tabs; ${native ? 'native session' : 'URL snapshot'})`);
        notifyChange();
      } catch (err) {
        this.session?.suspend();
        await this.stop(false);
        try {
          await finishSessionFiles(this, false);
        } catch (cleanupErr) {
          log(`${this.name}: restoring parked session files failed: ${cleanupErr.message}`);
        }
        this.slot = false;
        this.state = this.destroyed ? 'destroying' : previousState;
        this.lastError = err.message;
        this.session?.flush(err);
        notifyChange();
        this.wakeActive = false; // cleanup is complete; trimming must not wait on this task
        await this.registry.trim(this);
        throw err;
      }
      this.wakeActive = false;
      await this.registry.trim();
    }).finally(() => { this.wakeActive = false; this.waking = null; });
    return this.waking;
  }

  logicalTarget(id) {
    if (this.session) return this.session.logicalTarget(id);
    return [...(this.restoredTargets ?? [])].find(([, physical]) => physical === id)?.[0] ?? id;
  }
  physicalTarget(id) {
    if (this.session) return this.session.physicalTarget(id);
    return this.restoredTargets?.get(id) ?? id;
  }

  async stop(graceful) {
    const proc = this.proc;
    if (!proc?.pid || proc.exitCode !== null || proc.signalCode !== null) return false;
    let forced = false;
    const exited = new Promise((resolve) => proc.once('exit', resolve));
    const timers = [
      setTimeout(() => { forced = graceful; killGroup(proc.pid, 'SIGTERM'); }, graceful ? 5000 : 0),
      setTimeout(() => { forced = graceful; killGroup(proc.pid, 'SIGKILL'); }, graceful ? 15000 : 5000),
    ];
    if (graceful && this.pipe) this.pipe.call('Browser.close').catch(() => {});
    await exited;
    timers.forEach(clearTimeout);
    killGroup(proc.pid, 'SIGKILL');
    return forced;
  }

  destroy(reason) {
    if (this.destroying) return this.destroying;
    this.destroyed = true;
    this.state = 'destroying';
    this.destroying = Promise.resolve().then(async () => {
      // A queued wake has not touched the profile and will observe destroyed
      // before it starts. Waiting on it from a registry eviction deadlocks
      // the queue behind that same eviction.
      await Promise.allSettled([this.starting, this.wakeActive ? this.waking : null, this.hibernating, this.closing].filter(Boolean));
      await this.stop(false);
      this.slot = false;
      try {
        await fs.rm(this.dir, { recursive: true, force: true });
      } catch (err) {
        log(`${this.name}: failed to remove ${this.dir}: ${err.message}`);
      } finally {
        this.registry.forget(this);
        notifyChange();
      }
    });
    this.mux?.contextGone(this);
    this.session?.close();
    notifyChange();
    log(`${this.name}: destroying (${reason})`);
    return this.destroying;
  }
}

export class ContextRegistry {
  #contexts = new Map();
  #counter = 0;
  #tail = Promise.resolve();
  closing = false;
  // How long capacity may wait on others: a browser that is closing, a
  // hold, an answer a browser owes. One startup budget — past it the create
  // fails with the reason instead of hanging. (Shortened by the tests.)
  waitMs = STARTUP_TIMEOUT_MS;

  close() { this.closing = true; }

  get size() { return this.#contexts.size; }
  get running() { return this.values().filter((c) => c.slot).length; }
  get busy() { return this.size > 0; }
  get(name) { return this.#contexts.get(name); }
  names() { return [...this.#contexts.keys()]; }
  values() { return [...this.#contexts.values()]; }

  serialize(fn) {
    const task = this.#tail.then(fn);
    this.#tail = task.catch(() => {});
    return task;
  }

  async makeRoom(exclude) {
    if (this.closing) throw new Error('CDP gateway is shutting down');
    // Every wait in here ends by this deadline, the tab queries of one
    // round included: a browser that does not answer its pipe must not hold
    // the registry — and with it every create, wake and setting change —
    // for longer than the budget, nor fail the create when another browser
    // could make room instead.
    const deadline = Date.now() + this.waitMs;
    const failed = new Set();
    const eligible = (c) => c !== exclude && !failed.has(c) && c.state === 'running' && !c.closing && !c.destroyed && !c.blockedReason;
    while (this.running >= MAX_CONTEXTS) {
      if (Date.now() < deadline && this.values().some((c) => c.closing)) { await sleep(20); continue; }
      if (CONTEXTS_OVERFLOW === 'reject') throw new Error(`CDP context limit reached (${MAX_CONTEXTS}); close another isolated session or increase the running-browser limit in web Settings`);
      const candidates = this.values().filter(eligible);
      // Bound each candidate's probe to a short slice of the deadline so one
      // stalled browser cannot burn the whole 15s budget before a healthy
      // victim even starts captureTabs().
      const probeTimeout = Math.min(1000, Math.max(1, deadline - Date.now()));
      const tabs = await Promise.allSettled(candidates.map((c) => Promise.resolve().then(() => c.pipe.call('Target.getTargets', {}, { timeout: probeTimeout }))));
      const answered = new Set();
      const empty = new Set();
      candidates.forEach((c, i) => {
        if (tabs[i].status !== 'fulfilled') return;
        answered.add(c);
        if (!(tabs[i].value.targetInfos ?? []).some((t) => t.type === 'page')) empty.add(c);
      });
      candidates.sort((a, b) => Number(empty.has(b)) - Number(empty.has(a)) || a.lastUsedAt - b.lastUsedAt || a.createdAt.localeCompare(b.createdAt));
      // A client can disconnect or acquire a hibernation blocker while the tab queries are in flight.
      if (this.running < MAX_CONTEXTS) return;
      const victim = candidates.find((c) => answered.has(c) && eligible(c));
      if (victim) {
        try {
          await victim.hibernateNow(`${empty.has(victim) ? 'least recently used empty browser' : 'least recently used'}; running limit reached`, deadline);
        } catch (err) {
          failed.add(victim);
          log(`makeRoom: ${victim.name} could not hibernate (${err.message}); trying another browser`);
        }
        continue;
      }
      // A newly created context's Mux finishes attaching outside the registry
      // lock. Wait for that short lease, not for an arbitrary user command.
      if (Date.now() < deadline && this.values().some((c) => c.holds || c.closing || c.destroyed)) { await sleep(20); continue; }
      const stalled = new Set(candidates.filter((c) => eligible(c) && !answered.has(c)));
      throw new Error(`CDP context limit reached (${MAX_CONTEXTS}); no hibernatable browser: ${this.values().filter((c) => c.slot).map((c) => `${c.name}: ${c.blockedReason || (stalled.has(c) ? 'not answering its DevTools pipe' : failed.has(c) ? (c.lastError || 'hibernation failed') : c.state)}`).join('; ')}`);
    }
  }

  async trim(protect = null) {
    const sleeping = this.values().filter((c) => c.state === 'hibernated' && !c.destroyed)
      .sort((a, b) => a.hibernatedAt.localeCompare(b.hibernatedAt));
    while (sleeping.length > HIBERNATED_MAX) {
      const index = HIBERNATED_MAX === 0 ? 0 : sleeping.findIndex((c) => c !== protect);
      if (index < 0) break;
      const [old] = sleeping.splice(index, 1);
      const mux = old.mux;
      await old.destroy('hibernated context limit reached');
      mux?.close('hibernated context evicted');
    }
  }

  async create(clientAddr, options = {}, { hold = false, alive = () => true } = {}) {
    const proxy = proxyFlags(options);
    return this.serialize(async () => {
      if (!alive()) throw new Error('client disconnected before context startup');
      await this.makeRoom();
      if (this.closing || !alive()) throw new Error('context startup cancelled');
      const context = new Context(this, ++this.#counter, clientAddr, proxy);
      context.alive = alive;
      context.holds = hold ? 1 : 0;
      this.#contexts.set(context.name, context);
      context.starting = context.start();
      try {
        await context.starting;
        if (context.destroyed) throw new Error('isolated CDP context exited during startup');
        context.state = 'running';
        context.touch();
        notifyChange();
        await this.trim();
        return context;
      } catch (err) {
        await context.destroy(`startup failed: ${err.message}`);
        throw err;
      } finally { context.starting = null; }
    });
  }

  forget(context) { this.#contexts.delete(context.name); }
}

export const contexts = new ContextRegistry();
