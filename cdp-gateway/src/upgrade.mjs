// WebSocket upgrades:
//   /devtools/browser/<id>  a Mux on the main browser (mux.mjs); a stopped
//                           one is not started for it — the Mux does when
//                           the client uses the default context
//   /devtools/page/<id>     a relay to the browser owning the target (relay.mjs)
//   /console/ws             the console's live state (console-live.mjs)
//   /console/ws/session     idle connection for web session notifications
//   /console/overlay        the clients' input, for the Selkies page's
//                           overlay (input-overlay.mjs; CDP_INPUT_OVERLAY)
// The CDP ones get their upstream — a connection on a browser's pipe
// (pipe.mjs) — before the handshake is answered, so a target that does not
// exist is a 404, as on chromium's own DevTools port.

import { WebSocketServer } from 'ws';
import { targetAddress } from './browsers.mjs';
import { cdpOriginDenied } from './cdp-origin.mjs';
import { OVERLAY_AVAILABLE, WEB_SESSION_SOCKET, WS_OPTIONS } from './config.mjs';
import { consoleDenied, consoleOriginDenied } from './console-auth.mjs';
import { subscribe } from './console-live.mjs';
import { subscribeOverlay } from './input-overlay.mjs';
import { mainBrowser } from './main-browser.mjs';
import { Mux } from './mux.mjs';
import { relay } from './relay.mjs';
import { refuseUpgrade, requestPath } from './respond.mjs';
import { log } from './util.mjs';
import { withRequestLanguage } from './language.mjs';
import { watchWebSession } from './web-session.mjs';

const wss = new WebSocketServer({ noServer: true, ...WS_OPTIONS });
// Console WebSockets (/console/ws, /console/overlay, /console/ws/session) are
// server-push-only; cap incoming client payloads instead of sharing the 256 MiB
// CDP frame limit.
const consoleWss = new WebSocketServer({ noServer: true, maxPayload: 4096 });
// the console's WebSockets, the only ones the web UI port may open
const CONSOLE_SOCKETS = new Map([['/console/ws', 'console']]);
if (OVERLAY_AVAILABLE) CONSOLE_SOCKETS.set('/console/overlay', 'overlay');
if (WEB_SESSION_SOCKET) CONSOLE_SOCKETS.set('/console/ws/session', 'session');

// nginx names the client; a request on the gateway's socket without it is
// a local one (the entrypoint's)
function clientAddress(req) {
  return req.headers['x-real-ip'] || 'local';
}

// What the upgrade connects to, or the HTTP status to refuse it with.
async function resolveCdp(req, p) {
  if (p.startsWith('/devtools/')) {
    const denied = cdpOriginDenied(req);
    if (denied) {
      log(`upgrade ${p} from ${clientAddress(req)}: ${denied[1]}`);
      return { refuse: denied[0] };
    }
  }
  if (p.startsWith('/devtools/browser/')) {
    if (mainBrowser.state === 'stopped' || mainBrowser.stopping) return { kind: 'browser', upstream: null };
    await mainBrowser.ensure();
    return { kind: 'browser', upstream: await mainBrowser.pipe.connect() };
  }
  if (p.startsWith('/devtools/page/')) {
    const targetId = p.slice('/devtools/page/'.length);
    const target = await targetAddress(targetId, 'page WebSocket');
    if (!target) return { refuse: 404 };
    const { pipe, id, context } = target;
    if (context) context.relays++;
    try {
      if (context?.state !== undefined && context.state !== 'running') throw new Error('browser is transitioning; retry the page connection');
      const upstream = await pipe.connect({ targetId: id });
      if (context) upstream.once('close', () => { context.relays--; });
      return { kind: 'page', upstream };
    } catch (err) { if (context) context.relays--; throw err; }
  }
  return { refuse: 404 };
}

async function resolveConsole(req, p, socket) {
  const kind = CONSOLE_SOCKETS.get(p);
  if (!kind) return { refuse: 404 };
  const denied = (await consoleDenied(req)) ?? consoleOriginDenied(req);
  if (denied) return { refuse: denied[0] };
  if (WEB_SESSION_SOCKET && req.headers['x-real-ip']) {
    const status = await watchWebSession(WEB_SESSION_SOCKET, req, socket, () => socket.destroy());
    if (status !== 200) return { refuse: status };
  }
  return { kind };
}

export function handleCdpUpgrade(req, socket, head) {
  return withRequestLanguage(req.headers['accept-language'], () => upgrade(req, socket, head, resolveCdp));
}

export function handleConsoleUpgrade(req, socket, head) {
  return withRequestLanguage(req.headers['accept-language'], () => upgrade(req, socket, head, resolveConsole));
}

async function upgrade(req, socket, head, resolveTarget) {
  // node's HTTP server drops its own error listener from an upgraded socket,
  // and resolving the target may take a while (a stopped main browser
  // starts): a connection reset meanwhile would be an unhandled 'error'
  // event, which takes the whole gateway (and so the container) down
  const onError = () => socket.destroy();
  const onEnd = () => socket.destroy();
  socket.on('error', onError);
  socket.once('end', onEnd);
  const p = requestPath(req);
  let target;
  try {
    target = p === null ? { refuse: 400 } : await resolveTarget(req, p, socket);
  } catch (err) {
    log(`upgrade ${p}: ${err.message}`);
    target = { refuse: 502 };
  }
  socket.removeListener('end', onEnd);
  if (target.refuse) {
    refuseUpgrade(socket, target.refuse);
    return;
  }
  if (socket.destroyed || !socket.readable || !socket.writable) {
    target.upstream?.close(); // the client gave up while we waited
    socket.destroy();
    return;
  }
  if (target.upstream && target.upstream.readyState !== 1) {
    target.upstream.close();
    refuseUpgrade(socket, 502);
    return;
  }
  socket.removeListener('error', onError); // ws has its own from here on
  // ws answers a malformed handshake itself and never calls back: the
  // upstream would be left open
  let adopted = false;
  socket.once('close', () => { if (!adopted) target.upstream?.close(); });
  const wsServer = target.kind === 'browser' || target.kind === 'page' ? wss : consoleWss;
  wsServer.handleUpgrade(req, socket, head, (client) => {
    adopted = true;
    if (target.kind === 'browser') new Mux(client, clientAddress(req), target.upstream);
    else if (target.kind === 'console') subscribe(client);
    else if (target.kind === 'overlay') subscribeOverlay(client);
    else if (target.kind === 'session') client.on('error', () => { /* close follows */ });
    else relay(client, target.upstream);
  });
}
