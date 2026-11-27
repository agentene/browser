// Set (MODE=set) or check (MODE=check) a persistent cookie over raw CDP.
// Run inside the container under test, with the tests mounted at /tests:
//
//   docker exec -i -e MODE=set cdp-smoke node /tests/cdp-cookie.mjs
//
// The stop hook closes chromium the orderly way: a cookie set right before a
// `docker restart` (or the console's Stop) must still be there afterwards.
import { connect } from '/tests/lib/cdp.mjs';

const { ws, send } = await connect();
if (process.env.MODE === 'set') {
  const reply = await send('Storage.setCookies', { cookies: [{ name: 'ci_marker', value: '1', domain: 'example.com', path: '/', expires: Date.now() / 1000 + 3600 }] });
  if (reply.error) throw new Error(`Storage.setCookies failed: ${JSON.stringify(reply.error)}`);
} else if (!(await send('Storage.getCookies')).result?.cookies.some((c) => c.name === 'ci_marker')) {
  throw new Error('cookie set right before the restart is gone');
}
ws.close();
