// The shared access controls (ui.js) in a small fake DOM: what its API key
// dialog sends to the service (the contract of PUT api/apikey), and how the
// service's error replies are shown — by their code, else in English.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';

const source = fs.readFileSync(new URL('../ui.js', import.meta.url), 'utf8');
const BASE = 'https://example.test/console/__auth/';
const STATE = { authorized: true, login: true, username: 'admin', apiKey: true, cdp: true };

// Enough of an element for the rows and the dialogs ui.js builds: attributes,
// children, listeners. `find` walks a tree (text nodes included, harmless).
function element(tag) {
  const listeners = {};
  return {
    tag, children: [], value: '', textContent: '', disabled: false,
    setAttribute(name, value) { this[name] = String(value); },
    addEventListener(type, fn) { (listeners[type] ??= []).push(fn); },
    dispatch(type) { return Promise.all((listeners[type] ?? []).map((fn) => fn({ preventDefault() {} }))); },
    append(...nodes) { this.children.push(...nodes); },
    remove() {}, close() { this.closed = true; }, showModal() { this.shown = true; },
    focus() {}, select() {},
    querySelectorAll(selector) {
      const named = selector.match(/^\[name=(['"]?)(.*)\1\]$/);
      return find(this).filter((n) => (named ? n.name === named[2] : n.tag === selector));
    },
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; },
  };
}
const find = (node) => [node, ...(node.children ?? []).flatMap(find)];
const settle = async () => { for (let i = 0; i < 4; i++) await new Promise(setImmediate); };

// The page ui.js runs in. `reply(url, options)` is its fetch; without it
// every call answers `state`.
function page(state, { reply, lang = 'en-US' } = {}) {
  const requests = [], confirmations = [], errors = [];
  class FormData {
    constructor(form) {
      this.fields = new Map(find(form).filter((n) => n.tag === 'input').map((n) => [n.name, n.value]));
    }
    get(name) { return this.fields.get(name) ?? null; }
  }
  const sandbox = {
    window: {}, URL,
    document: { currentScript: { src: new URL('ui.js', BASE).href }, createElement: element },
    FormData,
    confirm: () => { throw new Error('window.confirm must not be used'); },
    btoa: (text) => Buffer.from(text, 'binary').toString('base64'),
    crypto: globalThis.crypto,
    setTimeout, clearTimeout,
    fetch: async (url, options) => {
      requests.push({ url, method: options.method, body: options.body === undefined ? undefined : JSON.parse(options.body) });
      return reply ? reply(url, options) : { ok: true, status: 200, json: async () => state };
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);
  const auth = sandbox.window.AgenteneAuth;
  const menu = element('div'), root = element('body');
  auth.setLang(lang);
  auth.mount({ menu, root, onError: (error) => errors.push(error) });
  return { auth, requests, confirmations, errors, menu, root };
}

// Opens the API key dialog (Change…) and returns its form.
async function apiKeyDialog(h) {
  await settle();
  const keyRow = h.menu.children[2]; // title, login, API key, log out
  assert.equal(keyRow.hidden, false);
  keyRow.children.at(-1).dispatch('click');
  await settle();
  const dialog = h.root.children.at(-1);
  assert.equal(dialog.shown, true);
  return dialog;
}

test('the API key dialog always sends the apiKey field: the typed key, or "" after a confirmation to remove it', async () => {
  const h = page(STATE);
  const first = await apiKeyDialog(h);
  assert.equal(h.requests[0].url, `${BASE}api/state`);
  let inputs = first.children[0].querySelectorAll('input');
  assert.deepEqual(inputs.map((n) => n.name), ['current', 'apiKey']); // a session proves with the password
  inputs[0].value = 'password1';
  inputs[1].value = ' new-key-123 ';
  await first.children[0].dispatch('submit');
  const puts = () => h.requests.filter((r) => r.method === 'PUT');
  assert.deepEqual(puts(), [{
    url: `${BASE}api/apikey`, method: 'PUT', body: { apiKey: 'new-key-123', currentPassword: 'password1' },
  }]); // the request after it is the rows' refresh
  assert.deepEqual(h.confirmations, []);
  assert.equal(first.closed, true);
  assert.deepEqual(h.errors, [null]); // cleared: it worked

  // removing a key opens a non-blocking modal confirmation (never window.confirm)
  const removal = await apiKeyDialog(h);
  inputs = removal.children[0].querySelectorAll('input');
  inputs[0].value = 'password1';
  const cancelSubmit = removal.children[0].dispatch('submit');
  await settle();
  const confirmCancel = h.root.children.at(-1);
  assert.notEqual(confirmCancel, removal);
  assert.equal(confirmCancel.shown, true);
  assert.equal(confirmCancel.role, 'alertdialog');
  assert.equal(find(confirmCancel).find((n) => n.tag === 'p').children[0], 'Remove the API key? CDP clients can then connect without one.');
  // cancelling keeps the API key dialog open and sends no PUT
  confirmCancel.querySelectorAll('button')[0].dispatch('click');
  await cancelSubmit;
  assert.equal(confirmCancel.closed, true);
  assert.equal(removal.closed, undefined);
  assert.equal(puts().length, 1);

  // confirming sends apiKey: "" on purpose and closes both dialogs
  const okSubmit = removal.children[0].dispatch('submit');
  await settle();
  const confirmOk = h.root.children.at(-1);
  assert.equal(confirmOk.shown, true);
  confirmOk.querySelectorAll('button')[1].dispatch('click');
  await okSubmit;
  assert.equal(confirmOk.closed, true);
  assert.deepEqual(puts().at(-1).body, { apiKey: '', currentPassword: 'password1' });
  assert.equal(removal.closed, true);
});

test('saving an empty field while no key is set sends nothing', async () => {
  const h = page({ ...STATE, apiKey: false });
  const dialog = await apiKeyDialog(h);
  await dialog.children[0].dispatch('submit');
  assert.ok(h.requests.every((r) => r.method === 'GET'));
  assert.equal(dialog.closed, true);
});

test('error replies are shown by their code in the page language, else in the English text they came with', async () => {
  const english = { error: 'the current password is wrong', code: 'currentPasswordWrong' };
  const h = page(STATE);
  h.auth.setLang('zh-CN');
  assert.equal(h.auth.errorText(english), '当前密码错误');
  assert.equal(h.auth.errorText({ error: 'something new', code: 'brandNew' }), 'something new');
  assert.equal(h.auth.errorText({ code: 'constructor' }), undefined); // no table entry, no text: HTTP status
  h.auth.setLang('en-US');
  assert.equal(h.auth.errorText(english), english.error);

  // the same in a dialog
  const missing = { error: 'the API key is missing: send the new key, or "" to remove the current one', code: 'apiKeyMissing' };
  const denied = page(STATE, {
    lang: 'zh-CN',
    reply: async (url) => (url.endsWith('/state')
      ? { ok: true, status: 200, json: async () => STATE }
      : { ok: false, status: 400, json: async () => missing }),
  });
  const dialog = await apiKeyDialog(denied);
  const inputs = dialog.children[0].querySelectorAll('input');
  inputs[0].value = 'password1';
  inputs[1].value = 'x';
  await dialog.children[0].dispatch('submit');
  assert.equal(denied.requests.at(-1).url, `${BASE}api/apikey`);
  const error = find(dialog).find((n) => n.class === 'aa-error');
  assert.equal(error.textContent, '缺少 API Key 字段：填写新的 Key，或填空字符串以移除当前的 Key');
  assert.equal(dialog.closed, undefined); // still open
  assert.deepEqual(denied.errors, []);
});
