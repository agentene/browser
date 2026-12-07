// One pending HTTP response on auth.sock per protected WebSocket. Its owner
// closes the WebSocket when the response ends, even if the page has gone idle.
const sessions = new Map();

// Ends the watches of one session (a logout): its owner closes the
// WebSockets it registered, like a login change does for every other one.
export function revokeSession(sid) {
  const group = sessions.get(sid);
  if (!group) return;
  sessions.delete(sid);
  clearTimeout(group.timer);
  for (const res of group.watches) res.end();
}

export function revokeOtherSessions(keepSid) {
  for (const sid of sessions.keys()) {
    if (sid !== keepSid) revokeSession(sid);
  }
}

export function extendWatches({ sid, exp }) {
  const group = sessions.get(sid);
  if (!group || group.exp >= exp) return;
  group.exp = exp;
  clearTimeout(group.timer);
  group.timer = setTimeout(() => revokeSession(sid), Math.max(0, exp - Date.now())).unref();
}

export function watchSession(session, res) {
  if (res.destroyed || res.socket?.destroyed) return;
  const { sid } = session;
  const group = sessions.get(sid) ?? { watches: new Set(), exp: 0 };
  sessions.set(sid, group);
  group.watches.add(res);
  extendWatches(session);
  res.once('close', () => {
    group.watches.delete(res);
    if (!group.watches.size && sessions.get(sid) === group) {
      clearTimeout(group.timer);
      sessions.delete(sid);
    }
  });
  // Receipt of the headers acknowledges registration before the upgrade.
  res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store' });
  res.flushHeaders();
}
