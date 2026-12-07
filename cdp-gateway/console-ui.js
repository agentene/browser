// cdp-gateway/console-ui.js — the CDP console: the main browser and the
// isolated contexts with their tabs (Show, delete, start, stop), the settings
// page and the restart button. Its state streams in from the gateway over
// the console's WebSocket (a snapshot, then only changes).
//
// One implementation for both surfaces that show the console, the way
// settings-ui.js is: dashboard.html mounts it on its document and panel.js
// (the sidebar nginx injects into the Selkies page) inside its shadow root.
// Each hands over its mount points and what is its own — layout, the texts
// of its shell, when to connect. The dashboard loads this file with a script
// tag; panel.js loads it from its own URL, so nginx injects nothing further.
// Served like the other console scripts (routes-console.mjs): the gateway
// answers <console prefix>/console-ui.js with an ETag.
(() => {
  'use strict';

  // How the console's components look, on both surfaces. The stylesheet of
  // the page that mounts them (the sidebar's shell, the dashboard's page
  // style) comes after this and places them: its own layout, and where a
  // component sits (the tab view's columns, the confirmation's position).
  const STYLE = `
  * { box-sizing:border-box; }
  .spacer { flex:1; }
  .card.hibernated { opacity:.72; cursor:pointer; }
  .summary { color:var(--muted); font-size:12px; font-variant-numeric:tabular-nums; }
  /* buttons: quiet outlines; the tint comes on hover */
  button {
    font:inherit; font-size:12px; font-weight:500; line-height:18px; border-radius:7px; padding:3px 10px; cursor:pointer;
    border:1px solid var(--line); background:transparent; color:var(--text); white-space:nowrap;
    transition:background .12s, border-color .12s, color .12s;
  }
  button:hover { background:var(--chip); }
  button.danger { color:var(--muted); }
  button.danger:hover {
    color:var(--danger); border-color:color-mix(in srgb, var(--danger) 40%, transparent);
    background:color-mix(in srgb, var(--danger) 10%, transparent);
  }
  button.primary { background:var(--accent); border-color:var(--accent); color:#fff; }
  button.primary:hover { background:var(--accent); filter:brightness(1.08); }
  button:disabled { opacity:.55; cursor:default; }
  button:focus-visible, .switch:focus-visible, .shot:focus-visible { outline:2px solid var(--accent); outline-offset:2px; }
  /* the header's icon buttons: the settings gear (and the panel's close) */
  .settings-btn, button.close {
    display:inline-flex; align-items:center; justify-content:center; flex:none; width:28px; height:28px; padding:0;
    border:none; border-radius:7px; background:transparent; color:var(--muted);
  }
  .settings-btn:hover, .settings-btn[aria-pressed="true"], button.close:hover { background:var(--chip); color:var(--text); }
  /* Settings occupy the content area; only their fields scroll. */
  .settings { flex:none; }
  .settings-page { display:flex; flex:1; flex-direction:column; min-height:0; margin:0; }
  .settings-fields { flex:1; min-height:0; min-width:0; overflow:auto; border:0; padding:0; margin:0; scrollbar-width:thin; }
  .settings-content { display:grid; align-content:start; gap:20px; padding:18px 14px 24px; }
  .settings-title { margin:0; font-weight:600; font-size:15px; outline:none; }
  .settings-footer { display:flex; align-items:center; gap:8px; flex:none; padding:12px 14px; border-top:1px solid var(--line); background:var(--bg); }
  .settings-footer button { padding:5px 10px; }
  .settings-buttons { display:flex; gap:8px; margin-left:auto; }
  .settings-status { flex:none; margin:0; padding:12px 14px 0; color:var(--muted); font-size:13px; }
  .settings-status:empty { display:none; }
  .configuring .summary, .configuring .new-browser, .body[hidden], #cards[hidden] { display:none; }
  .setting > span:first-child { min-width:0; overflow-wrap:anywhere; }
  .setting { display:flex; align-items:center; justify-content:space-between; gap:12px; cursor:default; }
  label.setting { cursor:pointer; }
  .setting-hint { display:block; margin-top:2px; color:var(--muted); font-size:12px; }
  .switch {
    appearance:none; -webkit-appearance:none; flex:none; position:relative; width:34px; height:20px; margin:0;
    border-radius:999px; background:color-mix(in srgb, var(--muted) 40%, transparent); cursor:pointer; transition:background .15s;
  }
  .switch::before {
    content:""; position:absolute; top:2px; left:2px; width:16px; height:16px; border-radius:50%;
    background:#fff; box-shadow:0 1px 2px rgb(0 0 0 / 30%); transition:transform .15s;
  }
  .switch:checked { background:var(--accent); }
  .switch:checked::before { transform:translateX(14px); }
  .error:not(:empty) {
    color:var(--danger); font-size:12px; padding:7px 10px; border-radius:8px;
    background:color-mix(in srgb, var(--danger) 9%, transparent);
    border:1px solid color-mix(in srgb, var(--danger) 28%, transparent);
  }
  .card {
    background:var(--card); border:1px solid var(--line); border-radius:12px;
    box-shadow:0 1px 2px rgb(0 0 0 / 4%);
    display:flex; flex-direction:column; min-width:0; transition:border-color .2s, box-shadow .2s;
  }
  .card-head { display:flex; flex-wrap:wrap; align-items:center; gap:6px 8px; padding:12px 14px 0; }
  /* a narrow card wraps its buttons rather than squeezing the name */
  .name {
    font-weight:600; letter-spacing:-.005em; min-width:0; max-width:100%;
    overflow:hidden; text-overflow:ellipsis; white-space:nowrap;
  }
  /* the swatch: a context's color (--tint), also its browser frame color on the desktop */
  .name::before {
    content:""; display:inline-block; width:9px; height:9px; margin-right:8px; border-radius:3px;
    background:var(--tint, color-mix(in srgb, var(--muted) 45%, transparent));
  }
  .chip {
    background:var(--chip); color:var(--muted); border-radius:999px;
    padding:1px 8px; font-size:11px; font-weight:500; line-height:18px; white-space:nowrap;
    font-variant-numeric:tabular-nums;
  }
  .actions { margin-left:auto; display:flex; align-items:center; gap:6px; }
  .meta { color:var(--muted); font-size:12px; padding:6px 14px 0; font-variant-numeric:tabular-nums; }
  /* current tab (thumbnail, its title across the bottom) | all tabs, as tall as the thumbnail;
     the page's style gives the two their share of the width */
  .tabview { display:grid; gap:10px; padding:12px 14px 14px; }
  .shot {
    position:relative; overflow:hidden; cursor:pointer;
    background:var(--thumb); border-radius:8px; border:1px solid var(--line); transition:border-color .12s;
  }
  .shot:hover { border-color:color-mix(in srgb, var(--accent) 55%, var(--line)); }
  .thumb { display:block; width:100%; aspect-ratio:16 / 10; object-fit:cover; object-position:top; }
  .thumb:not([src]) { visibility:hidden; }
  /* the current tab's title, on a fade across the thumbnail's bottom */
  .cur-title {
    position:absolute; left:0; right:0; bottom:0; padding:14px 8px 4px;
    background:linear-gradient(transparent, rgb(0 0 0 / 55%)); color:#fff; font-size:11px; font-weight:500;
    overflow:hidden; text-overflow:ellipsis; white-space:nowrap;
  }
  .cur-title:empty { display:none; }
  /* the browser in front on the desktop: an accent ring, and a live dot on its chip */
  .card.front {
    border-color:color-mix(in srgb, var(--accent) 70%, var(--line));
    box-shadow:0 0 0 3px color-mix(in srgb, var(--accent) 16%, transparent);
  }
  .chip.front {
    display:inline-flex; align-items:center; gap:5px;
    background:color-mix(in srgb, var(--accent) 14%, transparent); color:var(--accent);
  }
  .chip.front::before {
    content:""; width:6px; height:6px; border-radius:50%; background:currentColor;
    animation:live 1.6s ease-in-out infinite alternate;
  }
  @keyframes live { from { opacity:.35; } to { opacity:1; } }
  @media (prefers-reduced-motion: reduce) { .chip.front::before { animation:none; } }
  .tabs-box { position:relative; }
  .tabs {
    position:absolute; inset:0; overflow:auto; list-style:none; margin:0; padding:0;
    display:flex; flex-direction:column; gap:1px; scrollbar-width:thin; scrollbar-color:var(--line) transparent;
  }
  .tabs li { position:relative; min-width:0; flex:none; }
  .tabs button {
    display:flex; align-items:center; gap:6px; width:100%; text-align:left; font-weight:400; padding:3px 8px;
    border:none; border-radius:6px; color:var(--muted);
  }
  .tabs li > button:first-child { min-width:0; }
  .tabs button.tab-close { display:none; position:absolute; right:2px; top:50%; transform:translateY(-50%); width:24px; height:24px; padding:0; justify-content:center; font-size:18px; }
  .tabs li:hover > .tab-close, .tabs li:focus-within > .tab-close { display:flex; }
  .tabs li:hover > button:first-child, .tabs li:focus-within > button:first-child { background:var(--chip); color:var(--text); }
  .tabs li:has(> .tab-close:not([hidden])):is(:hover, :focus-within) > button:first-child { padding-right:28px; }
  @media (hover:none) {
    .tabs button.tab-close { display:flex; }
    .tabs li:has(> .tab-close:not([hidden])) > button:first-child { padding-right:28px; }
  }
  .tabs button.tab-close:hover { color:var(--danger); background:color-mix(in srgb, var(--danger) 10%, transparent); }
  .tabs button.tab-close[hidden], .new-browser[hidden] { display:none; }
  .new-browser { display:inline-flex; align-items:center; justify-content:center; width:28px; height:28px; padding:0; }
  .tab-title { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .tabs button:hover { background:var(--chip); color:var(--text); }
  .tabs button:focus-visible { outline-offset:-2px; }
  .tabs button.current {
    background:var(--chip); color:var(--text); font-weight:500;
    box-shadow:inset 2px 0 0 var(--accent);
  }
  /* the CDP clients working in a tab: their numbers in the input overlay's colors (overlay.js) */
  .ai-marks { display:inline-flex; align-items:center; gap:3px; flex:none; }
  .ai-marks:empty { display:none; }
  .ai {
    display:inline-flex; align-items:center; gap:4px; padding:0 6px; border-radius:999px;
    background:var(--ai); color:#fff; font-size:10px; font-weight:600; line-height:16px; letter-spacing:.01em;
    white-space:nowrap; font-variant-numeric:tabular-nums; box-shadow:0 1px 3px color-mix(in srgb, var(--ai) 45%, transparent);
  }
  .ai::before {
    content:""; width:5px; height:5px; border-radius:50%; background:currentColor;
    animation:live 1.2s ease-in-out infinite alternate;
  }
  @media (prefers-reduced-motion: reduce) { .ai::before { animation:none; } }
  button.ai { border:none; cursor:pointer; font-family:inherit; }
  button.ai:hover { filter:brightness(1.1); }
  .tabs button.working { color:var(--text); }
  .empty { color:var(--muted); font-size:13px; padding:10px 14px 14px; }
  .settings-page[hidden], .settings-footer [hidden], .setting[hidden], .tabview[hidden], .empty[hidden], .chip[hidden], .actions [hidden] { display:none; }
  /* the console's confirmations (ask()): an overlay on the surface it is up
     on, never window.confirm(); the page's style says where it lies */
  .ask {
    z-index:40; display:flex; align-items:center; justify-content:center; padding:16px;
    background:color-mix(in srgb, var(--bg) 55%, rgb(0 0 0 / 45%));
  }
  .ask-box {
    width:min(340px, 100%); display:grid; gap:14px; padding:18px 18px 14px; background:var(--card); color:var(--text);
    border:1px solid var(--line); border-radius:12px; box-shadow:0 1px 2px rgb(0 0 0 / 6%), 0 16px 40px rgb(0 0 0 / 28%);
    font-size:13px; line-height:1.5;
  }
  .ask-box p { margin:0; overflow-wrap:anywhere; }
  .ask-buttons { display:flex; justify-content:flex-end; gap:8px; }
  .ask-buttons button { padding:4px 14px; }
  button.danger-solid { background:var(--danger); border-color:var(--danger); color:#fff; }
  button.danger-solid:hover { background:var(--danger); filter:brightness(1.08); }
`;

  // mount(page) builds the console on what the page hands over:
  //   scope        where its markup is looked up and where it takes keys and
  //                the focus from: a document, or a shadow root
  //   api, ws      the console's action API and live WebSocket
  //   cards        the cards go here
  //   configuring  what gets the `configuring` class while the settings are up
  //   askHost      what a confirmation (ask()) is laid over: its children go inert
  //   authRoot     where the account dialogs go (AgenteneAuthClient)
  //   mainMeta     the text key of the main browser's line under its name
  //   setLang      (lang, t) the page's own texts for a language
  //   summary      ({n, max, sleeping, connected, views}, t) => the header's summary
  //   live         connected from the start (the dashboard is; the sidebar connects when opened)
  //   canConnect   () => whether the live connection may be made now
  //   busy         (busy) the settings are busy: a save or a restart is under way
  //   nameTitles   the cards are narrow: their names carry a tooltip
  // Returns what the page's shell needs of it.
  function mount(page) {
    const { scope, cards } = page;
    const $ = (sel) => scope.querySelector(sel);

    async function call(method, path, body) {
      const res = await fetch(page.api + path, {
        method,
        cache: 'no-store',
        credentials: 'same-origin',
        // X-CDP-Console: the gateway takes no console write without it, which no
        // cross-site form can send (console-auth.mjs)
        headers: { 'X-CDP-Console': '1', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      // an answer that is not the gateway's JSON (an error page): its status line
      if (!res.ok) throw Object.assign(new Error(data.error || res.statusText || `HTTP ${res.status}`), { ...data, status: res.status });
      return data;
    }

    function el(tag, attrs = {}, ...children) {
      const node = document.createElement(tag);
      for (const [k, v] of Object.entries(attrs)) {
        if (k === 'onclick') node.onclick = v;
        else node.setAttribute(k, v);
      }
      node.append(...children);
      return node;
    }

    // Written only when it differs: the same text again would still replace
    // the node (a selection in it with it) on every tick. (Attributes are
    // only changed by the browser when their value differs.)
    function setText(node, text) {
      if (node.textContent !== text) node.textContent = text;
    }

    // what the gateway pushed over the WebSocket: name -> { ...fields, tabs: Map, current, thumb }
    const browsers = new Map();
    // the tabs the CDP clients work in: [{c, name, id}], c numbering them as
    // the input overlay does — and in its colors (overlay.js' COLORS)
    let working = [];
    const AI_COLORS = ['#7c5cff', '#0ea5e9', '#f43f7a', '#10b981', '#f59e0b', '#ef5a3c'];
    const aiColor = (c) => AI_COLORS[(c - 1) % AI_COLORS.length];
    const views = new Map(); // name -> the card's DOM parts, see liveCard()
    let max = 0;
    let overflow = 'hibernate';
    let actionsEnabled = false;
    let creatingBrowser = false;
    const closingTabs = new Set();
    let serverSettings = {}; // the server-side settings on offer (settings.mjs): {section: {key: value}}

    // The one saved language controls both this interface and browser launches.
    const i18n = window.AgenteneI18n;
    let lang = 'en-US';
    let autoLanguage = 'en-US'; // supplied by the gateway from this viewer's header
    const locale = () => lang;
    const t = (key, ...args) => i18n.t(lang, key, ...args);

    // Static texts here, the page's own in page.setLang; the cards are
    // rebuilt in the new language.
    function setLang(next) {
      lang = i18n.locale(next);
      page.setLang(lang, t);
      renderNewBrowser();
      settingsBtn.title = t('settings');
      settingsBtn.setAttribute('aria-label', t('settings'));
      $('.settings-title').textContent = t('settings');
      $('.settings-save').textContent = t('saveSettings');
      $('.settings-cancel').textContent = t('cancel');
      $('.settings-restart').textContent = t('restartContainer');
      $('.settings-restart').title = t('restartHint');
      settingsEditor.render();
      window.AgenteneAuthClient?.setLang(lang);
      for (const v of views.values()) v.card.remove();
      views.clear();
      browsers.forEach((b, name) => update(name));
      renderSummary();
    }

    // Settings replace the cards below the header. Ordinary edits stay in a
    // draft until Save; the Access dialogs still save independently.
    const settingsBtn = $('.settings .settings-btn');
    const settingsPage = $('.settings-page');
    const settingsContent = $('.settings-content');
    let settingsOpen = false;
    let settingsBusy = false;
    let settingsOnlyOpened = false;
    const settingsEditor = window.AgenteneSettings.mount({ container: settingsContent, getLang: () => lang, onDirty: renderSave });
    function renderSave() {
      $('.settings-save').disabled = settingsBusy || !settingsEditor.ready() || !settingsEditor.dirty();
    }
    function receiveSettings(view) {
      if (view.autoLanguage) autoLanguage = view.autoLanguage;
      const first = !settingsEditor.ready();
      serverSettings = view;
      if (first && settingsOpen) settingsEditor.open(view); else settingsEditor.update(view);
      const selected = view.values?.browser.language;
      const nextLang = i18n.locale(selected === 'auto' ? autoLanguage : selected);
      if (nextLang !== lang) setLang(nextLang);
      max = view.effective?.contexts.maxRunning ?? max;
      overflow = view.effective?.contexts.overflow ?? overflow;
      if (view.capabilities?.browser === false && !settingsOnlyOpened) {
        settingsOnlyOpened = true;
        setSettings(true);
      }
    }
    let connectionError = false;
    let restarting = false;
    let restartAccepted = false;
    let restartDisconnected = false;
    let restartReady = false;
    let restartTimer = 0;

    function setSettings(open) {
      if (settingsBusy) return;
      settingsOpen = open;
      if (open) settingsEditor.open(serverSettings); else settingsEditor.close();
      settingsPage.hidden = !open;
      cards.hidden = open;
      page.configuring.classList.toggle('configuring', open);
      settingsBtn.setAttribute('aria-pressed', String(open));
      showError(null);
      $('.settings-status').textContent = '';
      if (open) $('.settings-title').focus();
      else settingsBtn.focus();
    }

    function renderRestart() {
      $('.settings-restart').disabled = settingsBusy || ws?.readyState !== WebSocket.OPEN;
    }

    function setSettingsBusy(busy) {
      settingsBusy = busy;
      settingsPage.setAttribute('aria-busy', String(busy));
      $('.settings-fields').disabled = busy;
      for (const b of settingsPage.querySelectorAll('.settings-footer button')) b.disabled = busy;
      settingsBtn.disabled = busy;
      renderRestart();
      renderSave();
      page.busy?.(busy);
    }

    settingsBtn.addEventListener('click', () => setSettings(settingsPage.hidden));
    $('.settings-cancel').addEventListener('click', () => setSettings(false));
    scope.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || settingsPage.hidden) return;
      e.preventDefault();
      e.stopPropagation(); // return to the list first
      setSettings(false);
    });
    settingsPage.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!settingsOpen || settingsBusy) return;
      let savedOk = false;
      setSettingsBusy(true);
      showError(null);
      $('.settings-status').textContent = t('savingSettings');
      try {
        const view = await settingsEditor.save((body) => call('PATCH', '/settings', body), ask);
        if (!view) return;
        receiveSettings(view);
        if (Object.keys(view.errors).length) throw new Error(t('settingsApplyFailed'));
        savedOk = true;
      } catch (err) {
        showError(err);
      } finally {
        setSettingsBusy(false);
        $('.settings-status').textContent = savedOk ? t('settingsSaved') : '';
      }
    });

    function finishRestart() {
      if (!restarting || !restartAccepted || !restartReady) return;
      clearTimeout(restartTimer);
      location.reload(); // reload the whole page (Selkies too), after the new gateway is ready
    }

    $('.settings-restart').addEventListener('click', async () => {
      // An open live connection lets us observe shutdown before reloading.
      if (settingsBusy || ws?.readyState !== WebSocket.OPEN) return;
      restarting = true;
      restartAccepted = restartDisconnected = restartReady = false;
      setSettingsBusy(true);
      showError(null);
      $('.settings-status').textContent = t('restartingContainer');
      // A gateway that is not back in time is given up on: the settings page
      // is unlocked again, and the page stays (it says so; a late recovery
      // only resumes the live state).
      restartTimer = setTimeout(() => {
        restarting = false;
        settingsOpen = !settingsPage.hidden; // the page still up works again
        setSettingsBusy(false);
        $('.settings-status').textContent = '';
        showError(t('restartTimeout'), true);
      }, 90000);
      try {
        await call('POST', '/restart');
        restartAccepted = true;
        settingsOpen = false; // restarting never saves the draft
        finishRestart();
      } catch (err) {
        if (!err.status) {
          // The connection may have gone away after the server accepted it.
          // Wait for recovery, never send the restart a second time.
          restartAccepted = true;
          finishRestart();
          return;
        }
        clearTimeout(restartTimer);
        restarting = false;
        setSettingsBusy(false);
        $('.settings-status').textContent = '';
        showError(err);
      }
    });

    // Shared account controls render their dialogs in page.authRoot.
    window.AgenteneAuthClient?.mount({ menu: settingsContent, root: page.authRoot, onError: showError, language: lang });

    // A confirmation of the console's own, never window.confirm(): that one
    // is modal for the whole page and blocks its main thread — the live
    // thumbnails stop with it (and so would the Selkies stream). This one
    // covers page.askHost only: what is beside it stays live.
    // Resolves true on confirm.
    let asking = null; // the open confirmation's done(), if any
    function ask(message, okLabel) {
      asking?.(false);
      return new Promise((resolve) => {
        const behind = [...page.askHost.children].filter((n) => n.tagName !== 'SCRIPT' && !n.inert);
        const back = scope.activeElement;
        const cancel = el('button', { type: 'button' }, t('cancel'));
        const ok = el('button', { type: 'button', class: 'danger-solid' }, okLabel);
        const layer = el('div', { class: 'ask' },
          el('div', { class: 'ask-box', role: 'alertdialog', 'aria-modal': 'true', 'aria-label': message },
            el('p', {}, message), el('div', { class: 'ask-buttons' }, cancel, ok)));
        const done = (yes) => {
          if (asking !== done) return;
          asking = null;
          layer.remove();
          for (const n of behind) n.inert = false;
          if (back?.isConnected) back.focus();
          resolve(yes);
        };
        asking = done;
        cancel.onclick = () => done(false);
        ok.onclick = () => done(true);
        layer.addEventListener('pointerdown', (e) => { if (e.target === layer) done(false); });
        layer.addEventListener('keydown', (e) => {
          if (e.key === 'Escape') {
            e.stopPropagation(); // closes the confirmation only, nothing behind it
            done(false);
          } else if (e.key === 'Tab') {
            e.preventDefault(); // the focus stays on its two buttons
            (e.target === ok ? cancel : ok).focus();
          }
        });
        for (const n of behind) n.inert = true;
        page.askHost.append(layer);
        cancel.focus();
      });
    }

    function renderSummary() {
      renderNewBrowser();
      const n = [...browsers.values()].filter((b) => !b.main && (b.occupied ?? b.state !== 'hibernated')).length;
      const sleeping = [...browsers.values()].filter((b) => b.state === 'hibernated').length;
      $('.summary').textContent = page.summary({ n, max, sleeping, connected, views: views.size }, t);
    }

    function showError(err, connection = false) {
      connectionError = connection;
      $('.error').textContent = err ? String(err.message || err) : '';
    }

    function renderNewBrowser() {
      const button = $('.new-browser');
      button.hidden = !actionsEnabled;
      const atLimit = overflow === 'reject' && [...browsers.values()].filter((b) => !b.main && (b.occupied ?? b.state !== 'hibernated')).length >= max;
      button.disabled = creatingBrowser || atLimit;
      button.setAttribute('aria-busy', String(creatingBrowser));
      button.title = t(atLimit ? 'browserLimit' : 'newBrowserHint');
      button.setAttribute('aria-label', t(creatingBrowser ? 'creatingBrowser' : 'newBrowser'));
      if (creatingBrowser) button.title = t('creatingBrowser');
    }

    $('.new-browser').addEventListener('click', async () => {
      if (creatingBrowser) return;
      creatingBrowser = true;
      renderNewBrowser();
      showError('');
      try { await call('POST', '/browsers'); }
      catch (err) { showError(err); }
      finally { creatingBrowser = false; renderNewBrowser(); }
    });

    async function closeTab(name, id, button) {
      const key = `${name}/${id}`;
      if (closingTabs.has(key)) return;
      closingTabs.add(key);
      button.disabled = true;
      button.setAttribute('aria-busy', 'true');
      showError('');
      try { await call('DELETE', `/${encodeURIComponent(name)}/tabs/${encodeURIComponent(id)}`); }
      catch (err) { showError(err); }
      finally {
        closingTabs.delete(key);
        button.disabled = false;
        button.removeAttribute('aria-busy');
      }
    }

    // Switch the browser to a tab and raise its window; highlighted right
    // away, the gateway's next 'current' confirms it.
    function focusTab(name, id) {
      const b = browsers.get(name);
      const before = b?.current;
      if (b?.tabs.has(id)) {
        b.current = id;
        update(name);
      }
      call('POST', `/${encodeURIComponent(name)}/focus/${encodeURIComponent(id)}`).catch((err) => {
        showError(err);
        if (b && b.current === id) {
          b.current = before;
          update(name);
        }
      });
    }

    // A main browser that is not running (not started yet, closed, crashed):
    // a Start button instead of the tabs.
    function stoppedMainCard(context) {
      const starting = context.state === 'starting';
      const start = el('button', { class: 'primary', title: t('startTitle'),
        onclick: () => {
          start.disabled = true;
          start.textContent = t('starting');
          call('POST', '/main/start').catch((err) => {
            showError(err);
            if (browsers.get('main')?.state !== 'starting') {
              start.disabled = false;
              start.textContent = t('startBrowser');
            }
          });
        } }, starting ? t('starting') : t('startBrowser'));
      start.disabled = starting;
      return { card: el('section', { class: 'card' },
        el('div', { class: 'card-head' },
          el('span', { class: 'name' }, t('mainBrowser')),
          el('span', { class: 'chip' }, starting ? t('stateStarting') : t('stateStopped')),
          el('span', { class: 'spacer' }), start),
        el('div', { class: 'empty' }, t('notRunning'))) };
    }

    // The card's fixed parts; fillCard() keeps the changing ones up to date.
    function liveCard(context) {
      const isMain = !!context.main;
      const name = context.name;
      const base = `/${encodeURIComponent(name)}`;
      const v = { items: new Map(), src: '', shownCurrent: null };
      v.chip = el('span', { class: 'chip' });
      // the clients working in this browser: a click shows their tab
      v.ai = el('span', { class: 'ai-marks' });
      // the browser in front on the desktop shows "Showing" where its Show button was
      v.frontChip = el('span', { class: 'chip front', title: t('frontTitle') }, t('showing'));
      v.show = el('button', { title: t('showTitle'),
        onclick: () => call('POST', `${base}/focus`).catch(showError) }, t('show'));
      // the buttons wrap as one group, right-aligned, when the card gets narrow
      const actions = el('span', { class: 'actions' }, v.frontChip, v.show);
      const head = el('div', { class: 'card-head' },
        el('span', { class: 'name', ...(page.nameTitles ? { title: isMain ? t('mainBrowser') : name } : {}) },
          isMain ? t('mainBrowser') : name), v.chip, v.ai,
        actions);
      if (isMain) {
        actions.append(el('button', { class: 'danger', title: t('stopTitle'),
          onclick: async () => (!browsers.get(name)?.hasClients || await ask(t('stopConfirm'), t('stop')))
            && call('POST', `${base}/stop`).catch(showError) }, t('stop')));
      }
      if (!isMain) {
        v.hibernate = el('button', {
          onclick: async () => await ask(t('hibernateConfirm'), t('hibernate'))
            && call('POST', `${base}/hibernate`).catch(showError) }, t('hibernate'));
        actions.append(v.hibernate);
        actions.append(el('button', { class: 'danger', title: t('deleteTitle'),
          onclick: async () => (!browsers.get(name)?.hasClients || await ask(t('deleteConfirm', name), t('delete')))
            && call('DELETE', base).catch(showError) }, t('delete')));
      }
      v.meta = el('div', { class: 'meta' });
      v.img = el('img', { class: 'thumb', alt: '' });
      v.title = el('div', { class: 'cur-title' });
      const shot = el('div', { class: 'shot', title: t('shotTitle'), tabindex: '0', role: 'button' }, v.img, v.title);
      const activateShot = () => {
        const current = browsers.get(name)?.current;
        if (current) focusTab(name, current);
      };
      shot.onclick = activateShot;
      shot.onkeydown = (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          activateShot();
        }
      };
      v.list = el('ul', { class: 'tabs' });
      v.tabview = el('div', { class: 'tabview' }, shot, el('div', { class: 'tabs-box' }, v.list));
      v.empty = el('div', { class: 'empty' }, t('noTabs'));
      // a context's color (the swatch by its name) is also its browser frame color on the desktop
      v.card = el('section', { class: 'card', ...(context.color ? { style: `--tint:${context.color}` } : {}) },
        head, v.meta, v.tabview, v.empty);
      v.card.addEventListener('click', (event) => {
        if (browsers.get(name)?.state === 'hibernated' && !event.target.closest('button')) {
          call('POST', `${base}/focus`).catch(showError);
        }
      });
      return v;
    }

    // Bring a card in line with its state, touching only what changed (no
    // flicker, focus and list scroll position stay): a rebuild would drop
    // the focus from the cards' buttons, and the keyboard with it.
    function fillCard(context, v) {
      const n = context.tabs.size;
      // Only a saved hibernation is a wake; reopening a stopped context is a start.
      const state = context.state === 'waking' && !context.hibernatedAt ? 'starting' : context.state ?? 'running';
      const sleeping = state === 'hibernated';
      const pending = !['running', 'hibernated', 'stopped'].includes(state);
      const stateKey = { starting: 'stateStarting', stopped: 'stateStopped', closing: 'stateClosing', hibernated: 'stateHibernated', hibernating: 'stateHibernating', waking: 'stateWaking', destroying: 'stateDestroying' }[state];
      const stateOnly = ['closing', 'stopped', 'starting'].includes(state);
      setText(v.chip, stateOnly ? t(stateKey) : stateKey ? `${t(stateKey)} · ${t('tabs', n)}` : t('tabs', n));
      v.card.classList.toggle('hibernated', sleeping);
      const startAction = state === 'stopped' || state === 'starting';
      setText(v.show, t(sleeping ? 'wake' : startAction ? 'startBrowser' : 'show'));
      v.show.title = t(startAction ? 'startBrowser' : 'showTitle');
      v.show.disabled = pending;
      if (v.hibernate) {
        v.hibernate.hidden = !actionsEnabled || state !== 'running';
        v.hibernate.disabled = !!context.blockedReason;
        v.hibernate.title = context.blockedReason || t('hibernate');
      }
      // the browser the desktop (and the Selkies stream) shows in front
      v.card.classList.toggle('front', !!context.front);
      v.frontChip.hidden = !context.front;
      v.show.hidden = !!context.front;
      let meta = context.main
        ? t(page.mainMeta)
        : t('contextMeta', context.client, new Date(context.createdAt).toLocaleTimeString(locale()), context.pid ?? '—');
      if (context.hibernatedAt) meta += ` · ${t('stateHibernated')} ${new Date(context.hibernatedAt).toLocaleTimeString(locale())}`;
      if (context.lastError || context.restoreWarning) meta += ` · ${context.lastError || context.restoreWarning}`;
      setText(v.meta, meta);
      v.tabview.hidden = !n;
      v.empty.hidden = !!n;
      for (const [id, li] of v.items) {
        if (context.tabs.has(id)) continue;
        if (li.contains(scope.activeElement)) {
          (li.nextElementSibling?.firstChild ?? li.previousElementSibling?.firstChild ?? $('.new-browser')).focus();
        }
        li.remove();
        v.items.delete(id);
      }
      for (const tab of context.tabs.values()) {
        let li = v.items.get(tab.id);
        if (!li) {
          li = el('li', {}, el('button', { type: 'button', onclick: () => focusTab(context.name, tab.id) },
            el('span', { class: 'tab-title' }), el('span', { class: 'ai-marks' })),
            el('button', { type: 'button', class: 'tab-close',
              onclick: (event) => closeTab(context.name, tab.id, event.currentTarget) }, '×'));
          v.items.set(tab.id, li);
          v.list.append(li);
        }
        const button = li.firstChild;
        const [label, marks] = button.children;
        const title = tab.title || t('untitled');
        const close = li.lastChild;
        close.hidden = !actionsEnabled;
        close.disabled = sleeping || pending || closingTabs.has(`${context.name}/${tab.id}`);
        close.setAttribute('aria-label', t('closeTab', title));
        setText(label, title);
        const here = working.filter((w) => w.name === context.name && w.id === tab.id).map((w) => w.c);
        fillMarks(marks, here, (c) => el('span', { class: 'ai', style: `--ai:${aiColor(c)}` }, `AI #${c}`));
        button.classList.toggle('working', here.length > 0);
        button.title = [tab.url, ...here.map((c) => t('aiWorking', c))].join('\n');
        button.classList.toggle('current', tab.id === context.current);
      }
      const mine = working.filter((w) => w.name === context.name && context.tabs.has(w.id));
      fillMarks(v.ai, mine.map((w) => w.c), (c) => el('button', {
        type: 'button', class: 'ai', style: `--ai:${aiColor(c)}`, title: t('aiShow', c),
        onclick: () => {
          const w = working.find((x) => x.c === c && x.name === context.name);
          if (w) focusTab(context.name, w.id);
        },
      }, `AI #${c}`));
      const current = context.tabs.get(context.current);
      setText(v.title, current ? current.title || t('untitled') : '');
      v.title.title = current?.url ?? '';
      // the thumbnail of the tab before stays out until the new one's arrives
      const thumb = context.thumb?.id === context.current ? `data:image/jpeg;base64,${context.thumb.jpeg}` : '';
      if (thumb !== v.src) {
        v.src = thumb;
        if (thumb) v.img.src = thumb;
        else v.img.removeAttribute('src');
      }
      if (context.current !== v.shownCurrent) {
        v.shownCurrent = context.current;
        const li = v.items.get(context.current);
        const top = v.list.scrollTop;
        if (li && (li.offsetTop < top || li.offsetTop + li.offsetHeight > top + v.list.clientHeight)) {
          v.list.scrollTop = li.offsetTop - 3;
        }
      }
    }

    // A set of AI marks, rebuilt only when its numbers change.
    function fillMarks(box, cs, make) {
      const key = cs.join(',');
      if (box.dataset.cs === key) return;
      box.dataset.cs = key;
      box.replaceChildren(...cs.map(make));
    }

    function update(name) {
      const context = browsers.get(name);
      let v = views.get(name);
      if (!context) {
        v?.card.remove();
        views.delete(name);
        return;
      }
      const kind = context.main && context.state !== 'running' ? `main-${context.state}` : 'live';
      if (v?.kind !== kind) {
        const fresh = kind === 'live' ? liveCard(context) : stoppedMainCard(context);
        fresh.kind = kind;
        if (v) v.card.replaceWith(fresh.card);
        else if (context.main) cards.prepend(fresh.card);
        else cards.append(fresh.card);
        views.set(name, v = fresh);
      }
      if (kind === 'live') fillCard(context, v);
    }

    // Apply one op of the gateway's protocol (gateway.mjs, "console live
    // state"); returns the names of the browsers it touched.
    function apply(op) {
      if (op.t === 'snapshot') {
        max = op.max;
        overflow = op.overflow ?? 'reject';
        receiveSettings(op.settings ?? {});
        browsers.clear();
        views.clear();
        cards.replaceChildren();
        for (const b of op.browsers) browsers.set(b.name, { ...b, tabs: new Map(b.tabs.map((t) => [t.id, t])) });
        working = op.ai ?? [];
        return [...browsers.keys()];
      }
      if (op.t === 'settings') {
        receiveSettings(op.settings);
        return [];
      }
      if (op.t === 'ai') {
        const touched = new Set([...working, ...op.ai].map((w) => w.name));
        working = op.ai;
        return [...touched].filter((name) => browsers.has(name));
      }
      if (op.t === 'gone') {
        browsers.delete(op.name);
        return [op.name];
      }
      let b = browsers.get(op.name);
      if (!b) browsers.set(op.name, b = { name: op.name, tabs: new Map(), current: null, thumb: null });
      if (op.t === 'browser') {
        const { t, ...fields } = op;
        Object.assign(b, fields);
      } else if (op.t === 'tabs') {
        for (const tab of op.set) b.tabs.set(tab.id, tab);
        for (const id of op.del) b.tabs.delete(id);
      } else if (op.t === 'current') {
        b.current = op.id;
      } else if (op.t === 'thumb') {
        b.thumb = { id: op.id, jpeg: op.jpeg };
      }
      return [op.name];
    }

    // --- live state: WebSocket to the gateway (/console/ws) -----------------
    // A snapshot, then only changes. Reconnects with backoff while the page
    // is visible: a subscriber keeps the gateway's once-a-second tick and the
    // thumbnail screencasts going, so a console left open in a background tab
    // (or a sidebar whose panel is shut: page.canConnect) disconnects and
    // picks up a fresh snapshot when it is shown again.
    let ws = null;
    let retry = 1000;
    let connected = false; // a snapshot has arrived
    let retryTimer = 0;

    function connect() {
      if (ws || (document.hidden && !restarting) || page.canConnect?.() === false) return;
      ws = new WebSocket(page.ws);
      ws.onopen = () => {
        retry = 1000;
        renderRestart();
        if (!restarting && (connectionError || !settingsOpen)) showError(null);
      };
      ws.onmessage = (e) => {
        const touched = new Set();
        let snapshot = false;
        for (const op of JSON.parse(e.data).ops) {
          if (op.t === 'snapshot') snapshot = true;
          for (const name of apply(op)) touched.add(name);
        }
        connected = true;
        touched.forEach(update);
        renderSummary();
        if (restarting && restartDisconnected && snapshot) {
          restartReady = true;
          finishRestart();
        }
      };
      ws.onclose = () => {
        ws = null;
        renderRestart();
        if (restarting) restartDisconnected = true;
        else showError(t('reconnecting', retry / 1000), true);
        retryTimer = setTimeout(connect, retry);
        retry = Math.min(retry * 2, 10000);
      };
    }

    function disconnect() {
      clearTimeout(retryTimer);
      if (!ws) return;
      ws.onclose = null;
      ws.close();
      ws = null;
      renderRestart();
    }

    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        if (!restarting) disconnect();
      } else {
        retry = 1000;
        connect();
      }
    });

    // Resolve Auto from HTTP, just like the browser launch actions (a
    // WebSocket may send a different header) — in the sidebar even before
    // it is opened. Keep any newer live state when this read ends.
    call('GET', '/settings').then((view) => {
      receiveSettings(settingsEditor.ready() ? { ...serverSettings, autoLanguage: view.autoLanguage } : view);
    }).catch(showError);

    call('GET', '/browsers').then((data) => {
      actionsEnabled = data.enabled;
      renderNewBrowser();
      browsers.forEach((b, name) => update(name));
    }).catch(showError);

    call('GET', '/restart').then((data) => {
      $('.settings-restart').hidden = !data.enabled;
      renderRestart();
    }).catch(showError);

    setLang(lang);
    if (page.live) connect();

    return {
      // For a page whose console can be shut (the sidebar): it was opened or
      // closed by the user; what follows from that is done here.
      show(open) {
        if (open) {
          if (serverSettings.capabilities?.browser === false) setSettings(true);
          connect();
        } else {
          disconnect();
          setSettings(false);
          asking?.(false);
        }
      },
      get busy() { return settingsBusy; },
    };
  }

  window.AgenteneConsole = {
    STYLE,
    // Puts STYLE first in a document's head or in a shadow root, ahead of
    // what the page adds of its own, so that the page's rules come after it.
    style(root = document) {
      const style = document.createElement('style');
      style.textContent = STYLE;
      (root.head ?? root).prepend(style);
      return style;
    },
    mount,
  };
})();
