// The auth service sends the headers after registering the cookie and keeps
// the response open until revocation or expiry. Losing auth.sock also ends
// the connection. Closing the viewer releases its registration.
import http from 'node:http';

export function watchWebSession(authSocket, req, socket, onRevoke) {
  return new Promise((resolve, reject) => {
    const headers = { Cookie: req.headers.cookie || '' };
    if (req.headers.host) headers.Host = req.headers.host;
    if (req.headers.origin) headers.Origin = req.headers.origin;
    const watch = http.get({ socketPath: authSocket, path: '/api/watch', agent: false, headers }, (res) => {
      watch.setTimeout(0); // a registered session can be idle for days
      if (res.statusCode === 200) res.once('close', () => { if (!socket.destroyed) onRevoke(); });
      res.on('error', () => { /* close also fires on a premature EOF */ });
      res.resume();
      resolve(res.statusCode);
    });
    watch.setTimeout(10000, () => watch.destroy(new Error('web session registration timed out')));
    watch.on('error', reject);
    socket.once('close', () => watch.destroy());
    if (socket.destroyed) watch.destroy();
  });
}
