// auth-server/ui.js — the login and CDP API key controls of the CDP console
// (cdp-gateway/dashboard.html), its sidebar on the Selkies page
// (cdp-gateway/panel.js) and the account page (page.html).
//
// Served by the auth service next to its API (…/__auth/ui.js). The shared client
// loads it for both console views; the account page also calls
//   AgenteneAuth.mount({ menu, root, onError })
// menu    the element its rows go into (the console's settings page): the
//         login (Change…), the CDP API key (Change…), Log out
// root    where its dialogs go: document.body, or the panel's shadow root
// onError shows an error (null clears it)
// and AgenteneAuth.setLang('en-US' | 'zh-CN') whenever the page's language changes.
// AgenteneAuth.errorText({error, code}) is an API error reply's text in the
// set language (the English text when the code has no translation); the
// account page (page.html) loads this file for it too.
// The rows use the page's .setting / .setting-hint / button styles; the
// dialogs bring their own, on the page's color variables.
(() => {
  'use strict';
  if (window.AgenteneAuth) return;

  const BASE = new URL('./', document.currentScript.src).href;

  const STRINGS = {
    en: {
      access: 'Access',
      login: 'Login',
      loginOn: (user) => `Signed in as ${user}`,
      apiKey: 'CDP API key',
      apiKeyOn: 'Set: CDP clients must send it',
      apiKeyOff: 'Not set: CDP clients connect without one',
      apiKeyLocked: 'Repair auth.json to manage the CDP API key.',
      change: 'Change…',
      logout: 'Log out',
      logoutHint: 'End this browser\'s session',
      loginTitle: 'Change login',
      loginLead: 'Use 1–32 characters for the user name and 4–32 for the new password. Saving disconnects other sessions from the desktop and console and returns them to the login form.',
      currentPassword: 'Current password',
      currentPasswordKeyHint: 'Changing the API key needs your current password.',
      currentApiKey: 'Current CDP API key',
      currentApiKeyHint: 'Enter the current key to replace or remove it.',
      username: 'User name',
      newPassword: 'New password',
      confirm: 'Repeat the new password',
      mismatch: 'The two passwords do not match.',
      apiKeyTitle: 'CDP API key',
      apiKeyLeadOn: 'An API key is set. It is stored hashed and cannot be shown again; saving replaces it.',
      apiKeyLeadOff: 'No API key is set: CDP clients connect without one.',
      apiKeyPlaceholder: 'empty = no API key',
      generate: 'Generate',
      copy: 'Copy',
      copied: 'Copied',
      apiKeyUsage: 'CDP clients send it as a header, either Authorization: Bearer <key> or X-API-Key: <key>. Playwright: chromium.connectOverCDP(url, { headers: { Authorization: \'Bearer <key>\' } }).',
      apiKeyEmptyHint: 'Leave it empty to let CDP clients connect without a key.',
      removeConfirm: 'Remove the API key? CDP clients can then connect without one.',
      remove: 'Remove',
      cancel: 'Cancel',
      save: 'Save',
      saved: 'Saved',
    },
    zh: {
      access: '访问控制',
      login: '登录',
      loginOn: (user) => `已登录：${user}`,
      apiKey: 'CDP API Key',
      apiKeyOn: '已设置：CDP 客户端必须携带',
      apiKeyOff: '未设置：CDP 客户端无需携带即可连接',
      apiKeyLocked: '请先修复 auth.json，再管理 CDP API Key。',
      change: '修改…',
      logout: '退出登录',
      logoutHint: '结束此浏览器的登录会话',
      loginTitle: '修改登录账号',
      loginLead: '用户名为 1–32 个字符，新密码为 4–32 个字符。保存后，其他会话的桌面串流和控制台连接会断开，页面会返回登录界面。',
      currentPassword: '当前密码',
      currentPasswordKeyHint: '修改 API Key 需要输入当前密码。',
      currentApiKey: '当前 CDP API Key',
      currentApiKeyHint: '更换或移除 API Key 需要输入当前的 Key。',
      username: '用户名',
      newPassword: '新密码',
      confirm: '再次输入新密码',
      mismatch: '两次输入的密码不一致。',
      apiKeyTitle: 'CDP API Key',
      apiKeyLeadOn: '已设置 API Key。它以哈希形式保存，无法再次查看；保存会替换它。',
      apiKeyLeadOff: '未设置 API Key：CDP 客户端无需携带即可连接。',
      apiKeyPlaceholder: '留空 = 不需要 API Key',
      generate: '随机生成',
      copy: '复制',
      copied: '已复制',
      apiKeyUsage: 'CDP 客户端通过请求头携带：Authorization: Bearer <key> 或 X-API-Key: <key>。Playwright 示例：chromium.connectOverCDP(url, { headers: { Authorization: \'Bearer <key>\' } })。',
      apiKeyEmptyHint: '留空则 CDP 客户端无需 API Key 即可连接。',
      removeConfirm: '移除 API Key？之后 CDP 客户端无需携带即可连接。',
      remove: '移除',
      cancel: '取消',
      save: '保存',
      saved: '已保存',
    },
  };
  let lang = 'en'; // set by the console from its saved language
  function t(key, ...args) {
    const s = STRINGS[lang][key];
    return typeof s === 'function' ? s(...args) : s;
  }

  // The auth service's error messages, in Chinese, by the stable code the
  // API sends with each (server.mjs, store.mjs: PROBLEMS). A code that is
  // not here shows the English text the reply came with. The account page
  // (page.html) reads the same table: errorText.
  const ZH_ERRORS = {
    wrongCredentials: '用户名或密码错误',
    currentPasswordWrong: '当前密码错误',
    currentApiKeyWrong: '当前 API Key 错误',
    setupCodeWrong: '设置码错误（见容器日志）',
    tooManyAttempts: '失败次数过多，请稍后再试',
    signInFirst: '请先登录',
    usernameEmpty: '用户名不能为空',
    usernameCharacters: '用户名不能包含空格、冒号或控制字符',
    usernameTooLong: '用户名最多 32 个字符',
    passwordLength: '密码长度须为 4–32 个字符',
    apiKeyMissing: '缺少 API Key 字段：填写新的 Key，或填空字符串以移除当前的 Key',
    apiKeyString: 'API Key 必须是字符串',
    apiKeyTooShort: 'API Key 至少需要 8 个字符',
    apiKeyTooLong: 'API Key 不能超过 512 个字符',
    apiKeyCharacters: 'API Key 只能包含可见 ASCII 字符（不含空格）',
    alreadySetUp: '已经设置过了，请刷新页面',
    loginChanged: '登录配置已更改，请刷新页面',
    internal: '服务内部错误，请查看容器日志',
  };
  // The text of an API error reply ({error, code}) in the page's language.
  // (typeof: an inherited property name is no entry.)
  const errorText = ({ code, error } = {}) => {
    const zh = ZH_ERRORS[code];
    return (lang === 'zh' && typeof zh === 'string' ? zh : undefined) || error;
  };

  async function call(method, name, body) {
    const res = await fetch(`${BASE}api/${name}`, {
      method,
      cache: 'no-store',
      credentials: 'same-origin',
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(errorText(data) || `HTTP ${res.status}`);
    return data;
  }

  function el(tag, attrs = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
      else if (v !== false && v !== undefined) node.setAttribute(k, v === true ? '' : v);
    }
    node.append(...children);
    return node;
  }

  const CSS = `
    .aa-dialog {
      width:min(420px, calc(100vw - 32px)); max-height:calc(100vh - 32px); padding:0; overflow:auto;
      border:1px solid var(--line, #e3e6eb); border-radius:12px; background:var(--card, #fff); color:var(--text, #1d2330);
      box-shadow:0 16px 48px rgba(0,0,0,.35); font:14px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif;
    }
    .aa-dialog::backdrop { background:rgba(10,12,16,.55); }
    .aa-dialog form { display:grid; gap:12px; padding:20px 20px 16px; margin:0; }
    .aa-dialog h3 { margin:0; font-size:16px; }
    .aa-dialog p { margin:0; color:var(--muted, #667085); font-size:12px; }
    .aa-dialog label { display:grid; gap:4px; font-size:13px; font-weight:500; }
    .aa-dialog input {
      font:inherit; font-weight:400; padding:7px 9px; border-radius:7px; border:1px solid var(--line, #e3e6eb);
      background:var(--bg, #fff); color:var(--text, #1d2330); width:100%; box-sizing:border-box; min-width:0;
    }
    .aa-dialog input:focus { outline:2px solid color-mix(in srgb, var(--accent, #2f6fde) 50%, transparent); border-color:var(--accent, #2f6fde); }
    .aa-dialog input.aa-key { font-family:ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size:12px; }
    .aa-dialog .aa-keyrow { display:flex; gap:6px; }
    .aa-dialog .aa-error { color:var(--danger, #c43d3d); font-size:13px; }
    .aa-dialog .aa-error:empty { display:none; }
    .aa-dialog code { font-family:ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size:11px; }
    .aa-dialog .aa-buttons { display:flex; justify-content:flex-end; gap:8px; margin-top:4px; }
    .aa-dialog button {
      font:inherit; font-size:13px; border-radius:6px; padding:5px 12px; cursor:pointer; white-space:nowrap;
      border:1px solid var(--line, #e3e6eb); background:transparent; color:var(--text, #1d2330);
    }
    .aa-dialog button:hover { border-color:var(--accent, #2f6fde); color:var(--accent, #2f6fde); }
    .aa-dialog button.aa-primary { background:var(--accent, #2f6fde); border-color:var(--accent, #2f6fde); color:#fff; }
    .aa-dialog button.aa-primary:hover { color:#fff; filter:brightness(1.1); }
    .aa-dialog button.aa-danger { background:var(--danger, #c43d3d); border-color:var(--danger, #c43d3d); color:#fff; }
    .aa-dialog button.aa-danger:hover { color:#fff; filter:brightness(1.1); }
    .aa-dialog button:disabled { opacity:.6; cursor:default; }
    .aa-title { margin:0; font-weight:600; font-size:12px; color:var(--muted, #667085); text-transform:uppercase; letter-spacing:.04em; }
    .aa-setting button { flex:none; }
  `;

  let mounted = null; // { rows..., root, onError }
  let state = null;

  function render() {
    if (!mounted || !state) return;
    const m = mounted;
    m.title.hidden = !state.authorized;
    m.loginRow.hidden = m.logoutRow.hidden = !state.authorized || !state.login;
    m.keyRow.hidden = !state.authorized || !state.cdp;
    if (!state.authorized) return;
    m.title.textContent = t('access');
    m.loginLabel.textContent = t('login');
    if (state.login) m.loginHint.textContent = t('loginOn', state.username);
    m.keyLabel.textContent = t('apiKey');
    m.keyHint.textContent = t(state.broken ? 'apiKeyLocked' : state.apiKey ? 'apiKeyOn' : 'apiKeyOff');
    m.keyBtn.disabled = !!state.broken;
    m.logoutLabel.textContent = t('logout');
    m.logoutHint.textContent = t('logoutHint');
    for (const b of [m.loginBtn, m.keyBtn]) b.textContent = t('change');
    m.logoutBtn.textContent = t('logout');
  }

  async function refresh() {
    try {
      state = await call('GET', 'state');
    } catch {
      state = null;
    }
    render();
    return state;
  }

  // A modal dialog with a form; submit(form, error) resolves true to close it.
  function openDialog(build, submit) {
    const error = el('div', { class: 'aa-error' });
    const form = el('form', { method: 'dialog' }, ...build(), error);
    const dialog = el('dialog', { class: 'aa-dialog' }, form);
    const close = () => {
      dialog.close();
      dialog.remove();
    };
    form.append(el('div', { class: 'aa-buttons' },
      el('button', { type: 'button', onclick: close }, t('cancel')),
      el('button', { type: 'submit', class: 'aa-primary' }, t('save'))));
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      error.textContent = '';
      const buttons = form.querySelectorAll('button');
      buttons.forEach((b) => { b.disabled = true; });
      try {
        if (await submit(form, error)) {
          close();
          mounted.onError?.(null);
          await refresh();
        }
      } catch (err) {
        error.textContent = err.message;
      } finally {
        buttons.forEach((b) => { b.disabled = false; });
      }
    });
    // Escape cancels the dialog only, not what the page binds it to (the
    // panel closes itself on Escape)
    dialog.addEventListener('keydown', (e) => { if (e.key === 'Escape') e.stopPropagation(); });
    dialog.addEventListener('cancel', (e) => { e.preventDefault(); close(); });
    mounted.root.append(dialog);
    dialog.showModal();
    dialog.querySelector('input')?.focus();
  }

  // Non-blocking modal confirmation (never window.confirm(), which blocks the
  // main thread and freezes the Selkies stream and console thumbnails).
  function confirmDialog(message, okLabel) {
    return new Promise((resolve) => {
      let settled = false;
      const dialog = el('dialog', { class: 'aa-dialog', role: 'alertdialog' });
      const done = (yes) => {
        if (settled) return;
        settled = true;
        dialog.close();
        dialog.remove();
        resolve(yes);
      };
      const cancel = el('button', { type: 'button', onclick: () => done(false) }, t('cancel'));
      const ok = el('button', { type: 'button', class: 'aa-danger', onclick: () => done(true) }, okLabel);
      dialog.append(el('form', { method: 'dialog' },
        el('p', {}, message),
        el('div', { class: 'aa-buttons' }, cancel, ok)));
      dialog.addEventListener('keydown', (e) => { if (e.key === 'Escape') e.stopPropagation(); });
      dialog.addEventListener('cancel', (e) => { e.preventDefault(); done(false); });
      mounted.root.append(dialog);
      dialog.showModal();
      cancel.focus();
    });
  }

  function field(label, attrs) {
    return el('label', {}, el('span', {}, label), el('input', attrs));
  }

  function openLogin() {
    if (!state) return;
    openDialog(() => [
      el('h3', {}, t('loginTitle')),
      el('p', {}, t('loginLead')),
      field(t('currentPassword'), { name: 'current', type: 'password', autocomplete: 'current-password', required: true }),
      field(t('username'), { name: 'username', autocomplete: 'username', pattern: '[\\s\\S]{1,32}', value: state.username, required: true }),
      field(t('newPassword'), { name: 'password', type: 'password', autocomplete: 'new-password', minlength: '4', pattern: '[\\s\\S]{4,32}', required: true }),
      field(t('confirm'), { name: 'confirm', type: 'password', autocomplete: 'new-password', minlength: '4', pattern: '[\\s\\S]{4,32}', required: true }),
    ], async (form) => {
      const f = new FormData(form);
      const username = String(f.get('username') || '').trim();
      const password = String(f.get('password') || '');
      if (password !== String(f.get('confirm') || '')) throw new Error(t('mismatch'));
      await call('PUT', 'credentials', { currentPassword: f.get('current'), username, password });
      return true;
    });
  }

  function randomKey() {
    const bytes = crypto.getRandomValues(new Uint8Array(24));
    return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false; // not a secure context: the key stays selected for Ctrl+C
    }
  }

  function openApiKey() {
    if (!state) return;
    const isSet = !!state.apiKey;
    let input;
    openDialog(() => {
      input = el('input', { name: 'apiKey', class: 'aa-key', autocomplete: 'off', spellcheck: 'false', placeholder: t('apiKeyPlaceholder') });
      const copy = el('button', { type: 'button', onclick: async () => {
        input.select();
        if (input.value && await copyText(input.value)) {
          copy.textContent = t('copied');
          setTimeout(() => { copy.textContent = t('copy'); }, 1500);
        }
      } }, t('copy'));
      const proof = [];
      if (state.login) {
        proof.push(field(t('currentPassword'), { name: 'current', type: 'password', autocomplete: 'current-password', required: true }),
          el('p', {}, t('currentPasswordKeyHint')));
      } else if (isSet) {
        proof.push(field(t('currentApiKey'), { name: 'currentApiKey', class: 'aa-key', autocomplete: 'off', spellcheck: 'false', required: true }),
          el('p', {}, t('currentApiKeyHint')));
      }
      return [
        el('h3', {}, t('apiKeyTitle')),
        el('p', {}, isSet ? t('apiKeyLeadOn') : t('apiKeyLeadOff')),
        ...proof,
        el('div', { class: 'aa-keyrow' }, input,
          el('button', { type: 'button', onclick: () => { input.value = randomKey(); input.select(); } }, t('generate')),
          copy),
        el('p', {}, t('apiKeyUsage')),
        el('p', {}, t('apiKeyEmptyHint')),
      ];
    }, async (form) => {
      const apiKey = input.value.trim();
      if (!apiKey && !isSet) return true;
      if (!apiKey && !(await confirmDialog(t('removeConfirm'), t('remove')))) return false;
      const fields = new FormData(form);
      await call('PUT', 'apikey', { apiKey, currentPassword: fields.get('current'), currentApiKey: fields.get('currentApiKey')?.trim() });
      return true;
    });
  }

  async function logout() {
    try {
      await call('POST', 'logout', {});
    } finally {
      location.reload(); // the login form shows in place
    }
  }

  function mount({ menu, root, onError }) {
    if (mounted) return;
    const row = (label, hint, button) => el('div', { class: 'setting aa-setting', hidden: true },
      el('span', {}, label, hint), button);
    const m = {
      root, onError,
      title: el('p', { class: 'aa-title', hidden: true }),
      loginLabel: el('span'), loginHint: el('span', { class: 'setting-hint' }),
      keyLabel: el('span'), keyHint: el('span', { class: 'setting-hint' }),
      logoutLabel: el('span'), logoutHint: el('span', { class: 'setting-hint' }),
      loginBtn: el('button', { type: 'button', onclick: openLogin }),
      keyBtn: el('button', { type: 'button', onclick: openApiKey }),
      logoutBtn: el('button', { type: 'button', onclick: logout }),
    };
    m.loginRow = row(m.loginLabel, m.loginHint, m.loginBtn);
    m.keyRow = row(m.keyLabel, m.keyHint, m.keyBtn);
    m.logoutRow = row(m.logoutLabel, m.logoutHint, m.logoutBtn);
    root.append(el('style', {}, CSS));
    menu.append(m.title, m.loginRow, m.keyRow, m.logoutRow);
    mounted = m;
    refresh();
  }

  function setLang(next) {
    lang = /^zh\b/i.test(String(next || '')) ? 'zh' : 'en';
    render();
  }

  window.AgenteneAuth = { mount, setLang, refresh, errorText };
})();
