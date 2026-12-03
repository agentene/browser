// Declarative state only. Never replay a click, navigation, fetch, or an
// arbitrary evaluation. Helper hashes are from the unmodified Playwright
// packages shipped with @playwright/cli 0.1.23 and 0.1.24.
import { createHash } from 'node:crypto';

const UTILITY = new Set(['89b21e9280b568c5a0dedba3aded1e3e367074977033ed743c0589e0d5abdf51']);
const INJECTED = new Set([
  'd02b377d9d848076f6eb6fd8bcc70bced62dffdfd35ee0144ababe6cdde39f76',
  '22a022c769a072860a4e63d9affaa86b3f6e42074f8d753df8859ebcbbd24c64',
]);
const hash = (s) => createHash('sha256').update(s).digest('hex');

export function helperScript(expression, className) {
  if (typeof expression !== 'string') return false;
  if (className === 'UtilityScript') return UTILITY.has(hash(expression));
  if (className !== 'InjectedScript') return false;
  const re = /(return new \(module\.exports\.InjectedScript\(\)\)\(globalThis, )(\{[^\n]*\})(\);)/;
  const match = expression.match(re);
  if (!match) return false;
  try {
    const options = JSON.parse(match[2]);
    if (!Array.isArray(options.customEngines) || options.customEngines.length) return false;
    return INJECTED.has(hash(expression.replace(re, '$1CONFIG$3')));
  } catch { return false; }
}

const DOMAINS = new Set(['Page', 'Runtime', 'Log', 'Network', 'DOM', 'Security', 'Performance', 'Inspector']);
const SETTERS = new Set([
  'Target.setAutoAttach', 'Target.setDiscoverTargets', 'Page.setLifecycleEventsEnabled',
  'Page.setBypassCSP', 'Page.setInterceptFileChooserDialog', 'Page.setFontFamilies', 'Page.setFontSizes',
  'Network.setCacheDisabled', 'Network.setBypassServiceWorker', 'Network.setExtraHTTPHeaders',
  'Network.setUserAgentOverride', 'Network.emulateNetworkConditions',
  'Network.emulateNetworkConditionsByRule', 'Network.overrideNetworkState',
  'Security.setIgnoreCertificateErrors', 'Browser.setDownloadBehavior', 'Browser.setWindowBounds',
  'Emulation.setDeviceMetricsOverride', 'Emulation.clearDeviceMetricsOverride',
  'Emulation.setFocusEmulationEnabled', 'Emulation.setTouchEmulationEnabled',
  'Emulation.setScriptExecutionDisabled', 'Emulation.setEmulatedMedia',
  'Emulation.setUserAgentOverride', 'Emulation.setLocaleOverride', 'Emulation.setTimezoneOverride',
  'Emulation.setGeolocationOverride', 'Emulation.clearGeolocationOverride',
  'Emulation.setDefaultBackgroundColorOverride', 'Emulation.setEmulatedVisionDeficiency',
  'Emulation.setHardwareConcurrencyOverride', 'Emulation.setFontFamilies', 'Emulation.setFontSizes',
  'Emulation.setEmulatedOSTextScale', 'Emulation.setAutoDarkModeOverride',
  'Emulation.setAutomationOverride', 'Emulation.setScrollbarsHidden',
  'Fetch.enable', 'Fetch.disable',
]);

// What one entry adds to the journal serialized as [key, value] pairs: the
// pair itself and its separator.
const entryBytes = (key, value) => JSON.stringify([key, value]).length + 1;
// JSON.stringify([...map]).length, from the running sum of its entries.
const listBytes = ({ count, bytes }) => (count ? bytes + 1 : 2);

export class ContextJournal {
  // The serialized size of each map, summed as its entries come and go: the
  // size check in record() runs on every evaluate reply, and serializing
  // the whole journal for it each time cost more than the reply itself.
  #states = { count: 0, bytes: 0 };
  #helpers = { count: 0, bytes: 0 };

  constructor() {
    this.states = new Map();
    this.helpers = new Map();
    this.blockers = new Map();
  }

  get bytes() {
    return listBytes(this.#tally(this.states, this.#states)) + listBytes(this.#tally(this.helpers, this.#helpers));
  }

  // A map changed behind its sum's back is summed anew (once): the size is
  // never off, whatever put an entry there.
  #tally(map, sum) {
    if (sum.count === map.size) return sum;
    sum.count = map.size;
    sum.bytes = 0;
    for (const [key, value] of map) sum.bytes += entryBytes(key, value);
    return sum;
  }

  #set(map, sum, key, value) {
    const old = map.get(key);
    if (old === undefined) sum.count++;
    else sum.bytes -= entryBytes(key, old);
    map.delete(key); // a re-set state is the newest again
    map.set(key, value);
    sum.bytes += entryBytes(key, value);
  }

  #drop(map, sum, key) {
    const old = map.get(key);
    if (old === undefined) return;
    map.delete(key);
    sum.count--;
    sum.bytes -= entryBytes(key, old);
  }

  // A state the restored browser can no longer take (the window it set the
  // bounds of closed before hibernation) is dropped for good.
  forget(key) {
    this.#drop(this.states, this.#states, key);
    if (this.blockers.has('size') && this.bytes <= 8 * 1024 * 1024) this.blockers.delete('size');
  }

  record(msg, result) {
    const { method, params: p = {} } = msg;
    let key;
    let paramsToStore = p;
    const [domain, action] = method.split('.');
    if (DOMAINS.has(domain) && ['enable', 'disable'].includes(action)) key = `${domain}.enabled`;
    else if (SETTERS.has(method)) key = method.replace('.clear', '.set').replace('Fetch.disable', 'Fetch.enable');
    else if (method === 'Page.createIsolatedWorld') key = `world:${p.frameId}:${p.worldName}`;
    else if (method === 'Page.addScriptToEvaluateOnNewDocument') key = `script:${result.identifier}`;
    else if (method === 'Page.removeScriptToEvaluateOnNewDocument') this.forget(`script:${p.identifier}`);
    else if (method === 'Runtime.addBinding') key = `binding:${p.name}:${p.executionContextName ?? ''}:${p.executionContextId ?? ''}`;
    else if (method === 'Runtime.removeBinding') {
      for (const k of this.states.keys()) if (k.startsWith(`binding:${p.name}:`)) this.forget(k);
    } else if (method === 'Browser.resetPermissions') {
      for (const k of this.states.keys()) if (k.startsWith('permission:')) this.forget(k);
    } else if (method === 'Browser.grantPermissions') {
      key = `permission:${method}:${p.origin ?? ''}:${p.browserContextId ?? ''}`;
      const existing = this.states.get(key)?.params?.permissions;
      if (Array.isArray(existing) && Array.isArray(p.permissions)) {
        paramsToStore = { ...p, permissions: [...new Set([...existing, ...p.permissions])] };
      }
    } else if (method === 'Browser.setPermission') {
      key = `permission:${method}:${p.origin ?? ''}:${JSON.stringify(p.permission ?? '')}`;
    } else if (method === 'Runtime.evaluate' && result.result?.objectId
      && ['UtilityScript', 'InjectedScript'].includes(result.result.className)) {
      if (helperScript(p.expression, result.result.className)) {
        this.#set(this.helpers, this.#helpers, result.result.objectId, { msg, contextId: p.contextId, uniqueContextId: p.uniqueContextId });
      } else this.blockers.set('helper', 'unrecognized Playwright helper; update gateway compatibility before hibernating');
    } else if (method === 'Runtime.releaseObject') this.#drop(this.helpers, this.#helpers, p.objectId);
    else if (method === 'Runtime.releaseObjectGroup' && typeof p.objectGroup === 'string') {
      for (const [id, helper] of this.helpers) if (helper.msg.params.objectGroup === p.objectGroup) this.#drop(this.helpers, this.#helpers, id);
    }
    // These are ongoing sessions, not declarative configuration to replay.
    if (/^(Tracing\.start|Profiler\.start|Debugger\.enable|Page\.startScreencast|Target\.sendMessageToTarget)/.test(method)) {
      this.blockers.set(domain, `${domain} session cannot be hibernated`);
    }
    if (/^(Tracing\.end|Profiler\.(stop|disable)|Debugger\.disable|Page\.stopScreencast)$/.test(method)) this.blockers.delete(domain);
    if ((method === 'Target.attachToTarget' || (method === 'Target.setAutoAttach' && p.autoAttach)) && p.flatten !== true) {
      this.blockers.set('legacy', 'non-flat CDP sessions cannot be hibernated');
    }
    if (method === 'Browser.setWindowBounds') key += `:${p.windowId}`;
    // Future protocol setters must not silently disappear on restart.
    // These explicit exceptions mutate document/storage data, not session
    // configuration; repeating them would repeat a user action.
    const transient = new Set(['Network.setCookies', 'Network.deleteCookies', 'Network.clearBrowserCookies',
      'Network.clearBrowserCache', 'Page.setDocumentContent', 'Page.addCompilationCache']);
    if (!key && /^(Browser|Page|Runtime|Network|Emulation|Security|Fetch)$/.test(domain)
      && /^(set|clear|add|remove)/.test(action) && !transient.has(method)
      && !['Page.removeScriptToEvaluateOnNewDocument', 'Runtime.removeBinding', 'Browser.resetPermissions'].includes(method)) {
      this.blockers.set(method, `${method} state cannot be replayed`);
    }
    if (key) this.#set(this.states, this.#states, key, { method, params: structuredClone(paramsToStore), result });
    if (this.bytes > 8 * 1024 * 1024) this.blockers.set('size', 'context replay state exceeds 8 MiB');
    else if (this.blockers.has('size')) this.blockers.delete('size');
  }

  get controlled() {
    return [...this.states.values()].some(({ method, params }) =>
      (method === 'Page.addScriptToEvaluateOnNewDocument' && params.source)
      || ['Fetch.enable', 'Network.setExtraHTTPHeaders', 'Network.setUserAgentOverride', 'Emulation.setUserAgentOverride'].includes(method));
  }

  clearWorld(id, uniqueId) {
    for (const [objectId, h] of this.helpers) {
      if (id === undefined || h.contextId === id || (uniqueId && h.uniqueContextId === uniqueId)) {
        this.#drop(this.helpers, this.#helpers, objectId);
      }
    }
    if (id === undefined) {
      this.blockers.delete('helper');
      for (const k of this.states.keys()) {
        if (k.startsWith('world:')) this.forget(k);
        else if (k.startsWith('binding:') && this.states.get(k)?.params?.executionContextId !== undefined) this.forget(k);
      }
    } else {
      for (const [k, state] of this.states) {
        if (k.startsWith('binding:') && state.params?.executionContextId === id) this.forget(k);
      }
    }
    if (this.blockers.has('size') && this.bytes <= 8 * 1024 * 1024) this.blockers.delete('size');
  }
}
