// Run inside stream-smoke. Drive the viewer through nginx and observe the
// headed browser independently over CDP, including its actual screen size.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { endpoints, playwright } from './lib/lib.mjs';

const { chromium } = playwright();
const { desktop } = endpoints();
const { DISPLAY_BACKEND: backend, SELKIES_MODE: mode } = process.env;
const dialogs = process.env.SELKIES_FILE_DIALOGS === 'true';
const lossless = process.env.SELKIES_VIDEO_LOSSLESS_STILL === 'true';
assert.equal(existsSync('/tmp/agentene/session-bus.sock'), dialogs);
const res = await fetch(desktop + 'api/diagnostics');
assert.equal(res.status, 200);
const { server } = await res.json();
assert.equal(server.version, process.argv[2]);
assert.equal(server.mode, mode);
// A request for PNG tiles needs 4:2:0.
assert.equal(server.settings.video_fullcolor, !lossless);
assert.equal(server.settings.video_streaming_mode, lossless && backend === 'wayland');
assert.equal(server.settings.rate_control_mode, server.gpu.gpu_present ? 'cbr' : 'crf');
assert.deepEqual(server.settings.video_bitrate, [100, 4000]);
assert.equal(server.settings.congestion_control, true);

const remote = await chromium.connectOverCDP('http://127.0.0.1:9222');
const browser = await chromium.launch({
  executablePath: '/opt/chrome-for-testing/chrome', headless: true,
  args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'],
});
try {
  const target = await remote.contexts()[0].newPage();
  await target.setContent(`
    <style>textarea { position:fixed; inset:0; width:100%; height:100%; background:#15734c }</style>
    <textarea oninput="this.style.background='#4c2ab8'"></textarea>`);
  await target.bringToFront();
  const viewer = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  let mediaBytes = 0;
  viewer.on('websocket', socket => {
    if (!new URL(socket.url()).pathname.endsWith('/api/websockets')) return;
    socket.on('framereceived', ({ payload }) => {
      // Count Opus, JPEG, video, PNG tiles and fragmented video. Exclude
      // control traffic and bandwidth probes, which can outlast the picture.
      if (Buffer.isBuffer(payload) && [1, 3, 4, 8, 9].includes(payload[0])) mediaBytes += payload.length;
    });
  });
  await viewer.goto(desktop);

  // A resize acknowledgement can precede the compositor applying the mode.
  // Check both the desktop and a decoded frame of the expected color.
  async function checkFrame(width, height, rgb) {
    await target.waitForFunction(([w, h]) => screen.width === w && screen.height === h, [width, height]);
    await viewer.waitForFunction(({ width, height, rgb, mode }) => {
      const video = document.querySelector('video#stream, video#videoStream');
      // On an idle WebSocket desktop the first decoded frame can stay
      // on the visible canvas until the video track gets another frame.
      const frame = video?.readyState >= 2 ? video :
        mode === 'websockets' && document.querySelector('canvas#videoCanvas');
      if (!frame?.offsetWidth || (frame.videoWidth ?? frame.width) !== width ||
          (frame.videoHeight ?? frame.height) !== height) return false;
      const ctx = document.createElement('canvas').getContext('2d');
      ctx.drawImage(frame, width * 0.75, height * 0.75, 1, 1, 0, 0, 1, 1);
      const pixel = ctx.getImageData(0, 0, 1, 1).data;
      return rgb.every((value, i) => Math.abs(pixel[i] - value) < 30);
    }, { width, height, rgb, mode }, { polling: 100 });
  }

  await checkFrame(1280, 800, [21, 115, 76]);
  if (process.argv[3] === '--nvidia') {
    await viewer.waitForFunction(() => window.stream_info?.encoder);
    const info = await viewer.evaluate(() => window.stream_info);
    assert.equal(info.driver, 'nvidia');
    assert.equal(info.renderer, 'gl');
    assert.equal(info.capture, 'dmabuf');
    assert.equal(info.zero_copy, true);
    assert.equal(info.encoder, 'NVENC');
    assert.match(info.render_node, /^\/dev\/dri\/renderD\d+$/);
    assert.equal(info.encode_node, info.render_node);
    console.log(`Selkies DMA-BUF and NVENC on ${info.render_node} OK`);
  }
  assert.equal(await viewer.evaluate(() => window.framerate), 24);
  await viewer.mouse.click(640, 400);
  await viewer.keyboard.press('a');
  await target.waitForFunction(() => document.querySelector('textarea').value === 'a');
  for (const [width, height] of [[1024, 704], [1360, 768]]) {
    await viewer.setViewportSize({ width, height });
    await checkFrame(width, height, [76, 42, 184]);
  }
  console.log(`Selkies ${server.version} ${backend} ${mode} video, input and resize OK`);
  await target.setContent('<style>body { background:repeating-linear-gradient(90deg, red 0 1px, blue 1px 2px) }</style>');
  if (lossless) {
    // Adjacent red and blue pixels lose their chroma in the 4:2:0 video.
    // The still overlay must restore the exact pixels even on an idle desktop.
    await viewer.waitForFunction(() => {
      const canvas = document.getElementById('stillOverlay');
      if (canvas?.width !== 1360 || canvas.height !== 768) return false;
      const pixels = canvas.getContext('2d').getImageData(320, 320, 2, 1).data;
      return [255, 0, 0, 255, 0, 0, 255, 255].every((value, i) => pixels[i] === value);
    }, undefined, { polling: 100 });
    console.log(`Selkies ${backend} lossless still pixels OK`);
  } else {
    // The default 4:4:4 video itself must separate adjacent colored strokes.
    await viewer.waitForFunction(() => {
      const video = document.querySelector('video#stream, video#videoStream');
      if (!window.stream_info?.fullcolor || !video || video.readyState < 2) return false;
      const ctx = document.createElement('canvas').getContext('2d');
      ctx.drawImage(video, 320, 320, 2, 1, 0, 0, 2, 1);
      const [r1, , b1, , r2, , b2] = ctx.getImageData(0, 0, 2, 1).data;
      return r1 - b1 > 150 && b2 - r2 > 150;
    }, undefined, { polling: 100 });

    // Allow the encoder to finish its refresh and Chrome to finish any
    // toolbar animation. Require a quiet interval, then prove it can resume.
    if (mode === 'websockets') assert.ok(mediaBytes > 0, 'observed media on the desktop socket');
    const frames = () => viewer.evaluate(() =>
      document.querySelector('video#stream, video#videoStream').getVideoPlaybackQuality().totalVideoFrames);
    const deadline = Date.now() + 15000;
    for (;;) {
      const before = await frames();
      const bytes = mediaBytes;
      await delay(1500);
      if (before === await frames() && bytes === mediaBytes) break;
      assert.ok(Date.now() < deadline, 'static desktop kept streaming');
    }
    await target.setContent('<style>body { background:#15734c }</style>');
    await checkFrame(1360, 768, [21, 115, 76]);
    console.log(`Selkies ${backend} ${mode} full color, idle and resume OK`);
  }
  if (dialogs) await checkFileDialogs(target, viewer);
} finally {
  await browser.close();
  await remote.close();
}

async function checkFileDialogs(target, viewer) {
  // A file input in the headed browser must ask the viewer for a file.
  await target.setContent(`<label style="display:block;width:90vw;height:80vh">
    <input type="file" accept="text/plain"></label>`);
  await viewer.mouse.click(640, 400);
  const [chooser] = await Promise.all([
    viewer.waitForEvent('filechooser'),
    viewer.getByRole('button', { name: 'Choose from this computer' }).click(),
  ]);
  await chooser.setFiles({ name: 'test.txt', mimeType: 'text/plain', buffer: Buffer.from('Selkies upload') });
  await target.waitForFunction(() => document.querySelector('input').files.length === 1);
  assert.equal(await target.locator('input').evaluate(input => input.files[0].text()), 'Selkies upload');

  // The remote save picker needs a trustworthy origin. In the headless
  // viewer use the download fallback instead of a native OS save dialog.
  await target.goto(desktop + 'api/diagnostics');
  await target.setContent('<button style="width:90vw;height:80vh">Save</button>');
  await target.evaluate(() => {
    document.querySelector('button').onclick = async () => {
      const handle = await showSaveFilePicker({ suggestedName: 'result.txt' });
      // Separate Chrome's empty placeholder from the actual save.
      await new Promise(resolve => setTimeout(resolve, 100));
      const file = await handle.createWritable();
      await file.write('Selkies download');
      await file.close();
    };
  });
  await viewer.evaluate(() => {
    Object.defineProperty(window, 'showSaveFilePicker', { value: undefined });
  });
  await viewer.mouse.click(640, 400);
  const [download] = await Promise.all([
    viewer.waitForEvent('download'),
    viewer.getByRole('button', { name: 'Save to this computer' }).click(),
  ]);
  assert.equal(download.suggestedFilename(), 'result.txt');
  assert.equal(await readFile(await download.path(), 'utf8'), 'Selkies download');
  console.log(`Selkies ${backend} file open and save OK`);
}
