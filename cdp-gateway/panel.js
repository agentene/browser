// cdp-gateway/panel.js — the CDP console as a right-hand sidebar on the
// Selkies page, next to the live desktop. The console itself — the main
// browser, the isolated contexts and their tabs, Show, delete, start/stop,
// the settings page and the restart button — is console-ui.js, which the
// standalone console (dashboard.html) runs as well. What lives here is the
// shell around it: the host and its shadow root, the handle that brings the
// panel out, its close button, its width, its theme and the page's title.
//
// nginx injects it into the Selkies entry page (sub_filter before </head>,
// entrypoint/lib/nginx.sh) next to i18n.js and settings-ui.js, and maps
// CONSOLE_SUBPATH to the console socket. Its script URL supplies the API
// base, independently of BROWSER_SUBPATH, and it loads console-ui.js from
// beside itself (<console prefix>/console-ui.js): nginx injects nothing
// further. Same origin as Selkies on purpose: nginx checks the built-in
// login's session cookie (ENABLE_AUTH). The settings page also carries the
// built-in login's controls through the shared AgenteneAuthClient injected
// by nginx.
//
// Keyboard: the Selkies core grabs keys in the window capture phase and only
// leaves those whose target sits under an `allow-native-input` element;
// events from inside the shadow root are retargeted to the host, so the
// class on the host covers the whole panel. Ctrl+Shift+M/F/X/G are Selkies
// hotkeys handled before that check — do not bind them here.
(() => {
  'use strict';
  if (window.__cdpConsolePanel) return;
  window.__cdpConsolePanel = true;

  const BASE = new URL('./', document.currentScript.src);
  const API = new URL('api', BASE).href;
  const WS = new URL('ws', BASE);
  WS.protocol = WS.protocol === 'https:' ? 'wss:' : 'ws:';
  const PANEL_WIDTH = 380; // until the viewer drags the panel's left edge
  const MIN_WIDTH = 300;
  const MAX_WIDTH = 1000; // and never more than half the page
  const WIDTH_KEY = 'cdp-console-panel-width';
  const EDGE_PX = 48; // how close to the right edge the pointer brings up the handle

  const host = document.createElement('div');
  host.id = 'cdp-console-panel';
  host.className = 'allow-native-input';
  host.style.cssText = 'position:fixed;top:0;right:0;width:0;height:100%;z-index:10000;';
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `
    <style>
      :host {
        --bg:#131417; --card:#1a1b1f; --text:#ededf0; --muted:#8d8f99; --line:#28292e;
          --accent:#6384ff; --danger:#f2726b; --chip:#232429; --thumb:#232429;
        --handle:#3563e9;
        color-scheme:dark;
      }
      :host([data-theme="light"]) {
        --bg:#f7f7f8; --card:#ffffff; --text:#18181b; --muted:#71717a; --line:#e6e6e9;
          --accent:#3563e9; --danger:#d0443e; --chip:#f1f1f3; --thumb:#ececef;
        color-scheme:light;
      }
      /* the handle: a slim grip on the page's right edge, a button, so that
         the keyboard reaches it too (and shows it when it has) */
      .handle {
        position:absolute; top:50%; right:0; width:14px; height:64px; transform:translateY(-50%);
        padding:0; border:0; appearance:none; -webkit-appearance:none;
        background:var(--handle); border-radius:8px 0 0 8px; cursor:pointer; opacity:0;
        box-shadow:-1px 0 6px rgb(0 0 0 / 25%); transition:opacity .2s, right .2s;
      }
      .handle::after {
        content:""; position:absolute; top:50%; left:50%; width:2px; height:18px; margin:-9px 0 0 -1px;
        border-radius:1px; background:rgb(255 255 255 / 85%);
      }
      .handle.near, .handle:hover, .handle:focus-visible, :host(.open) .handle { opacity:1; }
      @media (hover: none) { .handle { opacity:.6; width:24px; } }
      :host(.open) .handle { right:min(var(--panel-width), 100vw); }
      .panel {
        position:absolute; top:0; right:0; width:min(var(--panel-width), 100vw); height:100%;
        display:flex; flex-direction:column; background:var(--bg); color:var(--text);
        font:14px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; -webkit-font-smoothing:antialiased;
        border-left:1px solid var(--line); box-shadow:-8px 0 28px rgb(0 0 0 / 28%);
        transform:translateX(100%); transition:transform .2s;
      }
      :host(:not(.open)) .panel { box-shadow:none; }
      :host(.open) .panel { transform:none; }
      header {
        display:flex; flex-wrap:wrap; align-items:center; gap:8px; padding:10px 10px 10px 14px;
        border-bottom:1px solid var(--line);
      }
      h2 { font-size:14px; font-weight:600; letter-spacing:-.01em; margin:0; }
      button.close { font-size:18px; font-weight:400; line-height:1; }
      .error:not(:empty) { margin:10px 14px 0; }
      /* cards side by side once the panel is wide enough for two */
      .body {
        flex:1; overflow:auto; padding:14px 14px 24px; display:grid; gap:12px; align-content:start; align-items:start;
        grid-template-columns:repeat(auto-fill, minmax(min(100%, 340px), 1fr));
        scrollbar-width:thin; scrollbar-color:var(--line) transparent;
      }
      .resizer {
        position:absolute; top:0; bottom:0; left:-3px; width:7px; z-index:1; cursor:ew-resize;
        touch-action:none;
      }
      .resizer:hover, :host(.resizing) .resizer { background:var(--accent); opacity:.5; }
      :host(.resizing) .handle, :host(.resizing) .panel { transition:none; user-select:none; }

      /* where the console's components (console-ui.js, ahead of this sheet) sit in the panel */
      .tabview { grid-template-columns:minmax(0,1fr) minmax(0,1fr); }
      /* the console's confirmations (ask()): over the panel only, the stream stays live and usable */
      .ask { position:absolute; inset:0; }
    </style>
    <button class="handle" type="button" aria-expanded="false"></button>
    <aside class="panel" role="dialog" inert>
      <div class="resizer"></div>
      <header>
        <h2></h2><span class="summary"></span>
        <span class="spacer"></span>
        <button class="settings-btn new-browser" type="button" hidden><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg></button>
        <div class="settings">
          <button class="settings-btn" type="button" aria-controls="console-settings" aria-pressed="false"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg></button>

        </div>
        <button class="close">×</button>
      </header>
      <div role="alert" class="error"></div>
      <div class="body"></div>
      <form id="console-settings" class="settings-page" aria-labelledby="settings-heading" hidden>
        <p class="settings-status" role="status"></p>
        <fieldset class="settings-fields">
          <div class="settings-content">
            <h3 class="settings-title" id="settings-heading" tabindex="-1"></h3>
          </div>
        </fieldset>
        <footer class="settings-footer">
          <button class="settings-restart danger-solid" type="button" hidden></button>
          <div class="settings-buttons"><button class="settings-save primary" type="submit"></button><button class="settings-cancel" type="button"></button></div>
        </footer>
      </form>
    </aside>`;
  const $ = (sel) => root.querySelector(sel);
  const handle = $('.handle'), panel = $('.panel'), body = $('.body'), resizer = $('.resizer');
  const settingsPage = $('.settings-page');

  // The one saved language reaches the shell from the console (console-ui.js
  // calls setLang); i18n.js has the texts.
  const i18n = window.AgenteneI18n;
  let lang = 'en-US';
  const t = (key, ...args) => i18n.t(lang, key, ...args);
  const manifest = document.querySelector('link[rel="manifest"][data-zh-href]');
  const defaultManifest = manifest?.href;

  function syncDesktopTitle() {
    const title = t('desktopPageTitle');
    if (document.title !== title) document.title = title;
  }

  // The shell's own texts; the cards, the settings and their buttons are the console's.
  function setLang(next) {
    lang = next;
    host.lang = lang;
    syncDesktopTitle();
    if (manifest) manifest.href = lang === 'zh-CN' ? manifest.dataset.zhHref : defaultManifest;
    handle.title = t('title');
    panel.setAttribute('aria-label', t('title'));
    resizer.title = t('resizeTitle');
    $('h2').textContent = t('title');
    $('.close').setAttribute('aria-label', t('close'));
    window.AgenteneInputOverlay?.setLang(lang);
  }
  window.addEventListener('agentene-input-overlay', () => {
    window.AgenteneInputOverlay.setLang(lang);
  });

  // --- open / close ----------------------------------------------------------
  // The live state streams in only while the panel is open: the console
  // connects when the handle asks for it (show) and the page going hidden
  // still pauses it. Until the console is loaded the shell only remembers
  // what the handle asked for.
  let shown = false;
  let ui = { show(open) { shown = open; }, busy: false };
  function setOpen(open) {
    if (ui.busy) return;
    host.classList.toggle('open', open);
    panel.inert = !open;
    handle.setAttribute('aria-expanded', String(open));
    ui.show(open);
    if (!open && root.activeElement) root.activeElement.blur(); // hand the keyboard back to the remote desktop
  }
  handle.addEventListener('click', () => setOpen(!host.classList.contains('open')));
  $('.close').addEventListener('click', () => setOpen(false));
  root.addEventListener('keydown', (e) => {
    // Escape leaves the settings page first — the console's own handler,
    // which marks the event — and closes the sidebar from the cards only
    if (e.key === 'Escape' && !e.defaultPrevented && settingsPage.hidden) setOpen(false);
  });

  // The console itself, from beside this script.
  const script = document.createElement('script');
  script.src = new URL('console-ui.js', BASE).href;
  script.onload = () => {
    // the look of the console's components goes into the root ahead of the shell's sheet
    window.AgenteneConsole.style(root);
    ui = window.AgenteneConsole.mount({
      scope: root,
      api: API,
      ws: WS.href,
      cards: body,
      configuring: panel,
      askHost: panel,
      authRoot: root,
      mainMeta: 'panelMainMeta',
      nameTitles: true, // the panel is narrow: a card's name may be cut off
      setLang,
      summary: ({ n, max, sleeping, views }, t) => (views ? t('summary', n, max, sleeping) : ''),
      canConnect: () => host.classList.contains('open'),
      busy: (busy) => { $('.close').disabled = busy; },
    });
    if (shown) ui.show(true);
  };
  script.onerror = () => {
    script.remove();
    $('.error').textContent = 'Could not load the console';
  };

  // Width: drag the panel's left edge; remembered per viewer. The cards and
  // their thumbnails follow (fractional grid columns).
  let width = 0;
  function setWidth(px, save) {
    width = Math.round(Math.max(MIN_WIDTH, Math.min(px, window.innerWidth / 2, MAX_WIDTH)));
    host.style.setProperty('--panel-width', `${width}px`);
    if (save) {
      try { localStorage.setItem(WIDTH_KEY, String(width)); } catch { /* storage blocked */ }
    }
  }
  let savedWidth = 0;
  try { savedWidth = Number(localStorage.getItem(WIDTH_KEY)) || 0; } catch { /* storage blocked */ }
  let wanted = savedWidth || PANEL_WIDTH; // the dragged width, kept while the page is too narrow for it
  setWidth(wanted, false);
  window.addEventListener('resize', () => setWidth(wanted, false), { passive: true });
  resizer.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation(); // not a click for the remote desktop
    resizer.setPointerCapture(e.pointerId);
    host.classList.add('resizing');
  });
  resizer.addEventListener('pointermove', (e) => {
    if (!host.classList.contains('resizing')) return;
    e.stopPropagation();
    setWidth(window.innerWidth - e.clientX, false);
  });
  resizer.addEventListener('lostpointercapture', () => {
    host.classList.remove('resizing');
    setWidth(wanted = width, true);
  });
  window.addEventListener('mousemove', (e) => {
    handle.classList.toggle('near', window.innerWidth - e.clientX < EDGE_PX);
  }, { passive: true });

  // follow the Selkies dashboard's theme (localStorage 'theme' and <html> class)
  const prefersLight = window.matchMedia?.('(prefers-color-scheme: light)');
  function syncTheme() {
    let theme = 'system';
    try { theme = localStorage.getItem('theme') || 'system'; } catch { /* storage blocked */ }
    if (theme === 'system') {
      if (document.documentElement.classList.contains('light')) theme = 'light';
      else if (document.documentElement.classList.contains('dark')) theme = 'dark';
      else theme = prefersLight?.matches ? 'light' : 'dark';
    }
    host.dataset.theme = theme === 'light' ? 'light' : 'dark';
  }
  syncTheme();
  window.addEventListener('storage', syncTheme);
  prefersLight?.addEventListener?.('change', syncTheme);
  new MutationObserver(syncTheme).observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });

  setLang(lang);
  // Selkies writes document.title again when its manifest or server settings
  // arrive; a page that has no <title> yet gets one, and is watched for it.
  new MutationObserver(syncDesktopTitle).observe(document.querySelector('title') ?? document.documentElement, { childList: true });

  // nginx protects this script with the same login as the console.
  document.body.appendChild(host);
  document.head.append(script);
})();
