// The input overlay against a real browser (run inside a disposable
// container with node, CDP and Selkies on, auth disabled):
//   CDP_ENDPOINT=http://127.0.0.1:9222 CONSOLE_ENDPOINT=http://127.0.0.1:80
//   node /tests/input-overlay.mjs
// What a CDP client makes the pages see must reach the overlay correctly:
// text typed into a password field is never shown (a client moves the focus by
// script — fill() — with no Input event to see), a pointer lands where the
// viewer sees the page (also with a viewport the client emulated before
// anything watched), and the page's own scripts cannot answer for the DOM.

const endpoint = process.env.CDP_ENDPOINT;
const consoleEndpoint = process.env.CONSOLE_ENDPOINT;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const results = [];
const check = (label, ok, detail) => {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${ok || !detail ? '' : ` — ${detail}`}`);
};

// The overlay page's WebSocket, as Selkies' page opens it.
function openOverlay() {
  const ws = new WebSocket(consoleEndpoint.replace(/^http/, 'ws') + '/console/overlay');
  const state = { ws, ops: [], hello: null };
  ws.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    if (message.t === 'hello') state.hello = message;
    for (const op of message.ops ?? []) state.ops.push(op);
  };
  return new Promise((resolve, reject) => {
    ws.onopen = () => resolve(state);
    ws.onerror = () => reject(new Error('the overlay WebSocket was refused (CDP and Selkies must both be on)'));
  });
}

const version = await (await fetch(`${endpoint}/json/version`)).json();
const cdp = new WebSocket(version.webSocketDebuggerUrl);
await new Promise((resolve, reject) => { cdp.onopen = resolve; cdp.onerror = reject; });
let nextId = 0;
const pending = new Map();
cdp.onmessage = ({ data }) => {
  const message = JSON.parse(data);
  if (pending.has(message.id)) { pending.get(message.id)(message); pending.delete(message.id); }
};
const send = (method, params = {}, sessionId) => new Promise((resolve) => {
  const id = ++nextId;
  pending.set(id, resolve);
  cdp.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
});
const { result: { targetId } } = await send('Target.createTarget', { url: 'about:blank' });
const { result: { sessionId } } = await send('Target.attachToTarget', { targetId, flatten: true });
const page = (method, params) => send(method, params, sessionId);
const evaluate = async (expression) => {
  const reply = await page('Runtime.evaluate', { expression, returnByValue: true });
  if (reply.error || reply.result?.exceptionDetails) throw new Error(`${expression.slice(0, 60)}: ${JSON.stringify(reply.error ?? reply.result.exceptionDetails)}`);
  return reply.result?.result?.value;
};

await page('Page.enable');
await page('Page.navigate', { url: 'data:text/html,<title>t</title><input id=u style="position:absolute;left:10px;top:10px;width:300px;height:40px"><input id=p type=password style="position:absolute;left:10px;top:200px;width:300px;height:40px">' });
for (let i = 0; i < 50 && (await evaluate('document.readyState')) !== 'complete'; i++) await sleep(100);
await evaluate("document.getElementById('u').focus()");

const overlay = await openOverlay();
for (let i = 0; !overlay.hello && i < 50; i++) await sleep(100);
check('the overlay is told its protocol and mode', overlay.hello?.t === 'hello' && overlay.hello?.v === 1 && overlay.hello?.mode, JSON.stringify(overlay.hello));
const textOps = (state) => state.ops.filter((op) => op.t === 'text');

// 1. fill(): the focus moves by script, then one insertText — an ordinary field is shown
await evaluate("document.getElementById('u').focus(); document.getElementById('u').select()");
await page('Input.insertText', { text: 'hello' });
await sleep(400);
const shown = textOps(overlay);
check('text into an ordinary field is shown', shown.length === 1 && shown[0].s === 'hello' && shown[0].b === 'main', JSON.stringify(shown));

// 2. the same into a password field, well within the second a cached answer would hold: masked
await evaluate("document.getElementById('p').focus(); document.getElementById('p').select()");
await page('Input.insertText', { text: 'hunter2' });
await sleep(400);
const masked = textOps(overlay).at(-1);
check('fill() into a password field is only a masked count', masked?.masked === true && masked?.n === 7 && masked?.s === undefined, JSON.stringify(masked));

// 3. a pointer on a page that fills the window: at the viewport's place, not approximate
overlay.ops.length = 0;
await page('Input.dispatchMouseEvent', { type: 'mousePressed', x: 100, y: 200, button: 'left', clickCount: 1 });
await sleep(400);
const { result: { bounds } } = await send('Browser.getWindowForTarget', { targetId });
const inner = await evaluate('innerHeight');
const toolbar = bounds.height - inner; // the browser's chrome above a viewport that fills the window
const down = overlay.ops.find((op) => op.t === 'down');
// the viewport fills the window's bottom: its top is the window's bottom less the viewport's height
const expected = { x: 100, y: bounds.top + toolbar + 200 };
check('a pointer of a window-fitting page lands on the viewport', down && down.x === expected.x && down.y === expected.y && !down.approx, `${JSON.stringify(down)} expected ${JSON.stringify(expected)}`);

// 4. a viewport the client emulated while nothing watched (every new Playwright page gets one)
overlay.ws.close();
await sleep(200);
await page('Emulation.setDeviceMetricsOverride', { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false });
await sleep(300);
const emulated = await openOverlay();
await sleep(300);
emulated.ops.length = 0;
await page('Input.dispatchMouseEvent', { type: 'mousePressed', x: 100, y: 200, button: 'left', clickCount: 1 });
await sleep(400);
const emulatedDown = emulated.ops.find((op) => op.t === 'down');
// drawn from the top of the content area: below the chrome, at the CSS y — the same desktop point here
check('a pointer of an emulated viewport is drawn from the top, marked approximate', emulatedDown && emulatedDown.x === expected.x && emulatedDown.y === expected.y && emulatedDown.approx === true, `${JSON.stringify(emulatedDown)} expected ${JSON.stringify({ ...expected, approx: true })}`);
emulated.ws.close();

// 5. a page that rewrites what the overlay asks the DOM in its main world (type, getComputedStyle) cannot unmask its password field
await page('Emulation.clearDeviceMetricsOverride');
await evaluate("(() => { window.getComputedStyle = () => ({ webkitTextSecurity: 'none' }); Object.defineProperty(HTMLInputElement.prototype, 'type', { get() { return 'text'; } }); document.getElementById('p').focus(); document.getElementById('p').select(); })()");
const trapped = await openOverlay();
await sleep(300);
await page('Input.insertText', { text: 's3cret' });
await sleep(400);
const last = textOps(trapped).at(-1);
check('a page cannot answer for the DOM its password field was asked about', last?.masked === true && last?.n === 6, JSON.stringify(last));
trapped.ws.close();

await send('Target.closeTarget', { targetId });
cdp.close();
const failed = results.filter((ok) => !ok).length;
console.log(failed ? `input overlay: ${failed} failed` : 'PASS input overlay: text, masked passwords, pointer geometry, emulated viewports, page traps');
process.exit(failed ? 1 : 0);
