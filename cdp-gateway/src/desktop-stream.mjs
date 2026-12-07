// Protected desktop upgrades only. nginx sends HTTP and the open desktop
// directly to Selkies. A normal Close on the native signaling socket tells
// Selkies to stop that WebRTC peer's media and input even if its page is idle.
import http from 'node:http';
import net from 'node:net';
import WebSocket, { WebSocketServer } from 'ws';
import { refuseUpgrade, requestPath } from './respond.mjs';
import { watchWebSession } from './web-session.mjs';

const options = { autoPong: false, perMessageDeflate: false, maxPayload: 64 * 1024 * 1024 };
const sessionEnded = 'Web session ended';

function connectSelkies(req, socketPath) {
  // Forward end-to-end headers, including the Host and Origin Selkies
  // checks. Each leg negotiates its own upgrade and carries no HTTP body.
  const headers = { ...req.headers };
  for (const name of ['connection', 'upgrade', 'keep-alive', 'proxy-connection', 'proxy-authenticate',
    'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'content-length', 'expect',
    ...(req.headers.connection || '').toLowerCase().split(',')]) delete headers[name.trim()];
  for (const name of Object.keys(headers)) {
    if (name.startsWith('sec-websocket-')) delete headers[name];
  }
  const protocols = req.headers['sec-websocket-protocol']?.split(',').map(value => value.trim()) ?? [];
  return new WebSocket(new URL(req.url, 'ws://selkies'), protocols, {
    ...options, headers, handshakeTimeout: 10000,
    createConnection: () => net.createConnection({ path: socketPath }),
  });
}

function closePeer(peer, code, reason) {
  // 1005 denotes an empty close frame and 1006 a lost transport. Neither
  // value is legal on the wire. End a lost viewer's native session cleanly.
  if (code === 1005) peer.close();
  else peer.close(code === 1006 ? 1001 : code, reason);
  if (peer.isPaused) peer.resume(); // receive the close reply under backpressure
}

function forwardFrames(source, destination) {
  // Keep only the current write in flight on a slow link. A live desktop
  // should backpressure its encoder instead of queueing stale video.
  const written = () => {
    if (source.isPaused && !destination.bufferedAmount) source.resume();
  };
  source.on('message', (data, binary) => {
    if (destination.readyState !== WebSocket.OPEN) return;
    destination.send(data, { binary }, written);
    if (destination.bufferedAmount) source.pause();
  });
  // Selkies measures the viewer's RTT using these control frames.
  for (const type of ['ping', 'pong']) {
    source.on(type, data => {
      if (destination.readyState !== WebSocket.OPEN) return;
      destination[type](data, written);
      if (destination.bufferedAmount) source.pause();
    });
  }
  source.once('close', (code, reason) => closePeer(destination, code, reason));
}

export function createDesktopStreamServer(selkiesSocket, authSocket) {
  if (!selkiesSocket || !authSocket) throw new Error('desktop WebSockets require the Selkies and auth Unix sockets');
  const server = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    if (requestPath(req) === null) return refuseUpgrade(socket, 400);
    let upstream, viewer;
    socket.once('end', () => { if (!viewer) socket.destroy(); });
    socket.once('close', () => { if (!viewer) upstream?.terminate(); });

    function revoked() {
      if (viewer) closePeer(viewer, 1008, sessionEnded);
      else refuseUpgrade(socket, 401);
      if (upstream) closePeer(upstream, 1008, sessionEnded);
    }

    // ws validates the viewer's handshake first. Send its 101 only after
    // registration on auth.sock and a successful upgrade on selkies.sock.
    const handshake = new WebSocketServer({
      ...options, noServer: true, clientTracking: false,
      handleProtocols: () => upstream.protocol,
      async verifyClient(_info, complete) {
        try {
          const status = await watchWebSession(authSocket, req, socket, revoked);
          if (!socket.writable || socket.writableEnded) return;
          if (status !== 200) return complete(false, status);
          upstream = connectSelkies(req, selkiesSocket);
        } catch {
          return refuseUpgrade(socket, 502);
        }
        upstream.on('error', () => { if (!viewer) refuseUpgrade(socket, 502); });
        upstream.once('unexpected-response', (_request, res) => {
          if (socket.writable && !socket.writableEnded) {
            const retry = res.headers['retry-after'];
            complete(false, res.statusCode, res.statusMessage || 'Upgrade refused', retry ? { 'Retry-After': retry } : undefined);
          }
          res.destroy();
          upstream.terminate();
        });
        upstream.once('open', () => {
          if (!socket.readable || !socket.writable || socket.writableEnded) return upstream.close();
          complete(true);
        });
      },
    });
    handshake.handleUpgrade(req, socket, head, client => {
      viewer = client;
      viewer.on('error', () => { /* close follows */ });
      forwardFrames(viewer, upstream);
      forwardFrames(upstream, viewer);
    });
  });
  return server;
}
