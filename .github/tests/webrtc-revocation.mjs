// Inside auth-smoke, using its pinned Chrome and the verify job's Playwright
// (PLAYWRIGHT_CLI_JS names the test-only CLI the verify job mounts at
// /test-deps — ci.yaml passes it). Run as a file, the tests mounted at /tests:
//   node /tests/webrtc-revocation.mjs <username> <password>
// Hold the page's two disconnect notifications while checking the native peer.
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { endpoints, playwright } from './lib/lib.mjs';

const { chromium } = playwright();
const { desktop, auth } = endpoints();
const [username, password] = process.argv.slice(2);
const browser = await chromium.launch({
  executablePath: '/opt/chrome-for-testing/chrome', headless: true,
  args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'],
});
const release = Promise.withResolvers();
try {
  const editor = await browser.newContext();
  const page = await browser.newPage();
  for (const context of [editor, page.context()]) {
    assert.equal((await context.request.post(auth + 'login', { data: { username, password } })).status(), 200);
  }
  const peers = async () => {
    const res = await editor.request.get(desktop + 'api/sessions');
    assert.equal(res.status(), 200);
    return (await res.json()).sessions;
  };
  await page.addInitScript(() => {
    window.testPeers = [];
    window.RTCPeerConnection = class extends RTCPeerConnection {
      constructor(...args) { super(...args); window.testPeers.push(this); }
    };
  });
  // The viewer keeps its signaling WebSocket open locally even after the
  // server closes it. Only a server-side teardown can remove the live peer.
  let signalingClosed = false;
  await page.routeWebSocket(/\/api\/(?:webrtc\/signaling|ws)\/?(?:\?|$)/, route => {
    route.connectToServer().onClose(() => { signalingClosed = true; });
  });
  await page.goto(desktop);
  const decoding = () => page.evaluate(async () => {
    for (const pc of window.testPeers) {
      const stats = await pc.getStats();
      if ([...stats.values()].some(s => s.type === 'inbound-rtp' && s.kind === 'video' && s.framesDecoded > 0)) return true;
    }
    return false;
  });
  const startup = Date.now() + 45000;
  while (!(await decoding())) {
    assert.ok(Date.now() < startup, 'the viewer did not decode a WebRTC video frame');
    await delay(100);
  }
  assert.ok((await peers()).some(peer => peer.transport === 'webrtc'));
  let checkingLogin = false;
  await page.route(auth + 'renew', async route => {
    checkingLogin = true;
    await release.promise;
    await route.continue().catch(() => {}); // the page can close during cleanup
  });
  assert.equal((await editor.request.put(auth + 'credentials', { data: { username, password, currentPassword: password } })).status(), 200);
  const deadline = Date.now() + 10000;
  while (!signalingClosed || !checkingLogin || (await peers()).length) {
    assert.ok(Date.now() < deadline, 'expected a closed signaling socket, a pending login check and no native peer');
    await delay(100);
  }
  release.resolve();
  await page.locator('body[data-mode="login"] #login-form').waitFor();
  assert.equal(page.url(), desktop);
  console.log('Decoded WebRTC video, native peer teardown and in-place login OK');
} finally {
  release.resolve();
  await browser.close();
}
