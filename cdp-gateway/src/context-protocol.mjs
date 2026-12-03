// Typed CDP id translation. In particular, Runtime.RemoteObject.value is
// arbitrary application data, NOT a tree of protocol ids to rewrite.
import { readFileSync } from 'node:fs';
import { PROTOCOL_FILE } from './config.mjs';

const KINDS = new Map(Object.entries({
  'Target.TargetID': 'target', 'Page.FrameId': 'target',
  'Target.SessionID': 'session', 'Runtime.ExecutionContextId': 'world',
  'Runtime.RemoteObjectId': 'object', 'Browser.WindowID': 'window',
  'Page.ScriptIdentifier': 'initScript', 'Runtime.ScriptId': 'script',
  'DOM.NodeId': 'node', 'DOM.BackendNodeId': 'backendNode',
  // One request has one id wherever the protocol names it: Chromium pauses
  // a request under the same id in Fetch.requestPaused that its Network
  // events carry.
  'Network.RequestId': 'request', 'Fetch.RequestId': 'request',
  // Chromium uses requestId === loaderId to identify document requests.
  'Network.LoaderId': 'request', 'Network.InterceptionId': 'interception',
  'IO.StreamHandle': 'stream', 'Debugger.BreakpointId': 'breakpoint',
}));

const GLOBAL = new Set(['target', 'session', 'window']);
// Ids a document scopes: all gone when its page navigates
// (Runtime.executionContextsCleared) or its session detaches.
const DOCUMENT = ['object', 'node', 'backendNode', 'world', 'uniqueWorld', 'script'];
let schema;

export class ProtocolIds {
  constructor(protocol) {
    schema ??= protocol ?? JSON.parse(readFileSync(PROTOCOL_FILE, 'utf8'));
    this.types = new Map();
    this.commands = new Map();
    this.events = new Map();
    for (const d of (protocol ?? schema).domains) {
      for (const t of d.types ?? []) this.types.set(`${d.domain}.${t.id}`, { ...t, domain: d.domain });
      for (const c of d.commands ?? []) this.commands.set(`${d.domain}.${c.name}`, { ...c, domain: d.domain });
      for (const e of d.events ?? []) this.events.set(`${d.domain}.${e.name}`, { ...e, domain: d.domain });
    }
    this.maps = new Map();
    this.serial = 1_000_000;
    this.generation = 0;
  }

  key(kind, session) {
    return `${GLOBAL.has(kind) ? '' : session}\0${kind}`;
  }

  table(kind, session = '') {
    const key = this.key(kind, session);
    if (!this.maps.has(key)) this.maps.set(key, { to: new Map(), from: new Map() });
    return this.maps.get(key);
  }

  bind(kind, physical, logical, session = '') {
    const t = this.table(kind, session);
    const previous = t.to.get(logical);
    if (previous !== undefined) t.from.delete(previous);
    const prevLogical = t.from.get(physical);
    if (prevLogical !== undefined && prevLogical !== logical) t.to.delete(prevLogical);
    t.to.set(logical, physical);
    t.from.set(physical, logical);
    return logical;
  }

  id(kind, value, direction, session = '') {
    if (value === undefined || value === null || value === 0 || value === '') return value;
    // Until the first wake chromium's ids are the client's own. A pair
    // recorded until then is an identity pair that nothing reads (restart()
    // clears the tables before the first lookup) — it would only grow them:
    // 10,000 requests left 10,000 pairs behind.
    if (!this.generation) return value;
    const t = this.table(kind, session);
    if (direction === 'in') {
      if (t.to.has(value)) return t.to.get(value);
      throw new Error(`stale or unknown ${kind} id after context restoration`);
    }
    if (t.from.has(value)) return t.from.get(value);
    const logical = typeof value === 'number' ? ++this.serial : `hibernate-${kind}-${++this.serial}`;
    return this.bind(kind, value, logical, session);
  }

  // A physical id the protocol will not name again (its frame detached, its
  // target was destroyed, its execution context destroyed, its stream was
  // closed): the pair is dropped, and the logical id with it.
  forget(kind, physical, session = '') {
    const t = this.maps.get(this.key(kind, session));
    const logical = t?.from.get(physical);
    if (logical === undefined) return;
    t.from.delete(physical);
    if (t.to.get(logical) === physical) t.to.delete(logical);
    if (!t.from.size) this.maps.delete(this.key(kind, session));
  }

  // A session is gone for good (Target.detachedFromTarget): every id it
  // scoped went with it, and so did its own (physical, as chromium named
  // it; the tables are keyed by the logical one).
  forgetSession(session, physical = session) {
    if (!session) return;
    const prefix = `${session}\0`;
    for (const key of this.maps.keys()) if (key.startsWith(prefix)) this.maps.delete(key);
    this.forget('session', physical);
  }

  // Whether a logical id is bound in this process (restore() rebinds what
  // survived; what did not is stale).
  known(kind, logical, session = '') {
    return this.maps.get(this.key(kind, session))?.to.has(logical) ?? false;
  }

  restart() {
    this.generation++;
    this.maps.clear();
  }

  dropTransient(session) {
    for (const kind of DOCUMENT) this.maps.delete(this.key(kind, session));
  }

  releaseObject(id, session) {
    if (!this.generation) return;
    const t = this.table('object', session);
    const physical = t.to.get(id);
    if (physical !== undefined) t.from.delete(physical);
    t.to.delete(id);
    t.used.delete(id);
    if (!t.from.size) this.maps.delete(this.key('object', session));
  }

  translate(method, value, part, direction, session = '') {
    return this.mapIds(method, value, part, (kind, id) => this.id(kind, id, direction, session));
  }

  // Translation and wake validation visit the same protocol fields, including
  // nested CallArguments. Application values are opaque to both.
  mapIds(method, value, part, mapId) {
    const def = (part === 'event' ? this.events : this.commands).get(method);
    if (!def) return value;
    const out = this.object(value, part === 'result' ? def.returns : def.parameters, def.domain, mapId);
    // These two execution-context identifiers are strings in CDP's schema.
    if (method === 'Runtime.executionContextCreated' && out?.context?.uniqueId) {
      out.context.uniqueId = mapId('uniqueWorld', out.context.uniqueId);
    }
    // auxData is formally an untyped object, but Chromium's documented
    // execution-context extension carries the owning frame here. Leaving
    // its physical id would make Playwright ignore a new page's worlds.
    if (method === 'Runtime.executionContextCreated' && out?.context?.auxData?.frameId) {
      out.context.auxData = { ...out.context.auxData,
        frameId: mapId('target', out.context.auxData.frameId) };
    }
    if (method === 'Runtime.executionContextDestroyed' && out?.executionContextUniqueId) {
      out.executionContextUniqueId = mapId('uniqueWorld', out.executionContextUniqueId);
    }
    if (out?.uniqueContextId) out.uniqueContextId = mapId('uniqueWorld', out.uniqueContextId);
    return out;
  }

  object(value, properties, domain, mapId) {
    if (!value || typeof value !== 'object') return value;
    const out = { ...value };
    for (const p of properties ?? []) {
      if (Object.hasOwn(value, p.name)) out[p.name] = this.walk(value[p.name], p, domain, mapId);
    }
    return out;
  }

  walk(value, def, domain, mapId) {
    if (value === undefined || value === null) return value;
    if (def.$ref) {
      const ref = def.$ref.includes('.') ? def.$ref : `${domain}.${def.$ref}`;
      if (KINDS.has(ref)) return mapId(KINDS.get(ref), value);
      const type = this.types.get(ref);
      return type ? this.walk(value, type, type.domain, mapId) : value;
    }
    if (def.type === 'array' && Array.isArray(value)) return value.map((v) => this.walk(v, def.items, domain, mapId));
    if (def.type === 'object') return this.object(value, def.properties, domain, mapId);
    return value;
  }
}
