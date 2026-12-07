// auth-server/client.js — shared authentication client for the standalone
// console and the Selkies sidebar. nginx injects it into both entry pages
// when web login or CDP is enabled. It mounts the same access controls and
// keeps the session alive and returns a signed-out page to its login form.
//
// Served by the auth service next to its API (<console prefix>/__auth/client.js). The session
// cookie is HttpOnly, so the server decides: POST api/renew hands out a fresh
// cookie once the current one is due (store.mjs: SESSION_RENEW_AFTER_MS) and
// says how long until the next one is — about one request per page load and
// per day. An idle WebSocket closes when the session is revoked, even with
// the sidebar shut. After a disconnect or a suspended page resumes, check
// the current cookie. A 401 reloads the original URL to show the login form.
(() => {
  'use strict';
  if (window.AgenteneAuthClient) return;

  const BASE = new URL('./', document.currentScript.src);
  let language = 'en-US';
  let uiReady;
  function controls() {
    // The account page (page.html) loads ui.js itself, for the error texts
    // of its forms: take that one, not a second copy.
    if (window.AgenteneAuth) return Promise.resolve(window.AgenteneAuth);
    uiReady ??= new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = new URL('ui.js', BASE).href;
      script.onload = () => resolve(window.AgenteneAuth);
      script.onerror = () => { script.remove(); reject(new Error('Could not load account controls')); };
      document.head.append(script);
    }).catch((error) => { uiReady = undefined; throw error; });
    return uiReady;
  }

  function setLang(next) {
    language = next;
    window.AgenteneAuth?.setLang(next);
  }

  async function mount({ language: initialLanguage, ...options }) {
    setLang(initialLanguage);
    try {
      const auth = await controls();
      auth.setLang(language); // language may have changed while the script loaded
      auth.mount(options);
    } catch (error) {
      options.onError?.(error);
    }
  }

  window.AgenteneAuthClient = { mount, setLang };
  if (document.currentScript.dataset.webLogin === 'false') return;

  const RENEW = new URL('api/renew', BASE).href;
  const WATCH = new URL('../ws/session', BASE);
  WATCH.protocol = WATCH.protocol === 'https:' ? 'wss:' : 'ws:';
  const MAX_SLEEP_MS = 3600 * 1000;

  let due = 0; // wall-clock time of the next renewal; Infinity = stopped
  let timer = 0;
  let busy = false;
  let pendingRecheck = false;
  let watch;
  let retry = 1000;
  let rapidDrops = 0;
  const STABLE_OPEN_MS = 5000;

  function watchSession() {
    if (watch) return;
    watch = new WebSocket(WATCH.href);
    let openedAt = 0;
    watch.onopen = () => { openedAt = Date.now(); };
    watch.onclose = () => {
      watch = null;
      if (!openedAt) {
        retryLater();
        return;
      }
      if (Date.now() - openedAt >= STABLE_OPEN_MS) {
        rapidDrops = 0;
        retry = 1000;
      } else {
        rapidDrops += 1;
      }
      // Recheck immediately on an unexpected drop so a confirmed sign-out
      // redirects right away, but back off after repeated rapid open->close
      // cycles to prevent a 0 ms renew/reconnect storm.
      if (rapidDrops <= 2) recheck();
      else retryLater();
    };
  }

  function arm() {
    clearTimeout(timer);
    if (due !== Infinity) timer = setTimeout(check, Math.min(Math.max(due - Date.now(), 0), MAX_SLEEP_MS));
  }

  function after(ms) {
    due = typeof ms === 'number' ? Date.now() + ms : Infinity;
    arm();
  }

  function retryLater() {
    after(retry);
    retry = Math.min(retry * 2, 30000);
  }

  function recheck() {
    due = 0;
    if (busy) {
      pendingRecheck = true;
      return;
    }
    check();
  }

  async function check() {
    if (busy) return;
    if (Date.now() < due) return arm();
    busy = true;
    try {
      const res = await fetch(RENEW, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      if (res.status === 401) {
        after(null);
        window.location.reload();
      } else if (res.ok) {
        const { renewIn } = await res.json();
        after(renewIn);
        if (renewIn !== null) watchSession();
      } else retryLater();
    } catch {
      retryLater();
    } finally {
      busy = false;
      if (pendingRecheck) {
        pendingRecheck = false;
        due = 0;
        check();
      }
    }
  }

  document.addEventListener('visibilitychange', () => document.hidden || check());
  document.addEventListener('resume', recheck);
  window.addEventListener('online', recheck);
  window.addEventListener('pageshow', (e) => e.persisted && recheck());
  check();
})();
