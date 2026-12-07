// Raw CDP client shared by the CI smoke tests. Test-only, not shipped in the
// image: it runs inside the container under test, on the image's own Node
// (built-in fetch and WebSocket), with .github/tests mounted read-only at
// /tests. From a step in ci.yaml:
//
//   docker exec -i <container> node --input-type=module - <<'EOF'
//   import { connect } from '/tests/lib/cdp.mjs';
//   const { ws, send } = await connect();
//   const reply = await send('Target.getTargets');   // { id, result } | { id, error }
//   ws.close();
//   EOF
//
// connect() resolves once the browser WebSocket is open. send() resolves with
// the complete CDP reply — the callers assert `.result` / `.error` themselves
// — and rejects when no reply arrives within `timeout` ms (default 30 s) or
// when the connection closes first, so a hung command fails its smoke test
// instead of stalling the job. CDP events (messages without an id) go to the
// optional `onEvent` callback.

const DEFAULT_TIMEOUT = 30000;

// The code of a fetch failure's cause (undici wraps a dual-stack connect
// refusal in an AggregateError), else its message.
function failureReason(error) {
  const cause = error?.cause;
  return cause?.code ?? cause?.errors?.[0]?.code ?? cause?.errors?.[0]?.message ?? cause?.message ?? error?.message;
}

export async function connect({ endpoint = 'http://127.0.0.1:9222', timeout = DEFAULT_TIMEOUT, onEvent } = {}) {
  let response;
  try {
    response = await fetch(`${endpoint}/json/version`, { signal: AbortSignal.timeout(timeout) });
  } catch (error) {
    // e.g. nothing listening (ECONNREFUSED) or no answer within the timeout
    throw new Error(`cannot reach the CDP endpoint ${endpoint}/json/version: ${failureReason(error)}`, { cause: error });
  }
  if (!response.ok) throw new Error(`GET ${endpoint}/json/version answered ${response.status}`);
  const version = await response.json();
  const ws = new WebSocket(version.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`opening ${version.webSocketDebuggerUrl} timed out after ${timeout} ms`)), timeout);
    ws.onopen = () => { clearTimeout(timer); resolve(); };
    ws.onerror = () => { clearTimeout(timer); reject(new Error(`cannot open ${version.webSocketDebuggerUrl}`)); };
  });
  let nextId = 0;
  const pending = new Map();
  ws.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    if (!message.id) onEvent?.(message); // a CDP event
    else if (pending.has(message.id)) {
      const call = pending.get(message.id);
      pending.delete(message.id);
      clearTimeout(call.timer);
      call.resolve(message);
    }
    // A reply nobody waits for any more (it timed out) is dropped.
  };
  ws.onclose = () => {
    for (const call of pending.values()) {
      clearTimeout(call.timer);
      call.reject(new Error('the CDP connection closed before the reply arrived'));
    }
    pending.clear();
  };
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++nextId;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`${method} timed out after ${timeout} ms`));
    }, timeout);
    pending.set(id, { resolve, reject, timer });
    ws.send(JSON.stringify({ id, method, params, sessionId }));
  });
  return { ws, version, send };
}

// consoleSnapshot(<console endpoint>, <timeout ms>)
//   The full snapshot the console's live state feed (`<endpoint>/console/ws`)
//   sends first — the state both consoles draw their lists from: `browsers`
//   holds one card per browser, contexts have `main` false. Rejects when it
//   does not arrive in time.
export function consoleSnapshot(endpoint = 'http://127.0.0.1:80', timeout = 10000) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`${endpoint.replace(/^http/, 'ws')}/console/ws`);
    const timer = setTimeout(() => {
      socket.close();
      reject(new Error(`the console snapshot from ${endpoint} timed out after ${timeout} ms`));
    }, timeout);
    socket.onerror = () => {
      clearTimeout(timer);
      reject(new Error(`the console live state WebSocket ${endpoint}/console/ws failed`));
    };
    socket.onmessage = ({ data }) => {
      const snapshot = JSON.parse(data).ops?.find((op) => op.t === 'snapshot');
      if (!snapshot) return;
      clearTimeout(timer);
      socket.close();
      resolve(snapshot);
    };
  });
}
