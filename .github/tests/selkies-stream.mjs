// Run inside stream-smoke. Drive the viewer through nginx and observe the
// headed browser independently over CDP, including its actual screen size.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { endpoints, playwright } from './lib/lib.mjs';

const { chromium } = playwright();
const { desktop } = endpoints();
const { DISPLAY_BACKEND: backend, SELKIES_MODE: mode } = process.env;
const dialogs = process.env.SELKIES_FILE_DIALOGS === 'true';
assert.equal(existsSync('/tmp/agentene/session-bus.sock'), dialogs);
const res = await fetch(desktop + 'api/diagnostics');
assert.equal(res.status, 200);
const { server } = await res.json();
assert.equal(server.version, process.argv[2]);
assert.equal(server.mode, mode);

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
  await viewer.goto(desktop);

  // A resize acknowledgement can precede the compositor applying the mode.
  // Check both the desktop and a decoded frame of the expected color.
  async function checkFrame(width, height, rgb) {
    await target.waitForFunction(([w, h]) => screen.width === w && screen.height === h, [width, height]);
    await viewer.waitForFunction(({ width, height, rgb }) => {
      const video = document.querySelector('video#stream, video#videoStream');
      if (!video || video.readyState < 2 || video.videoWidth !== width || video.videoHeight !== height) return false;
      const ctx = document.createElement('canvas').getContext('2d');
      ctx.drawImage(video, width * 0.75, height * 0.75, 1, 1, 0, 0, 1, 1);
      const pixel = ctx.getImageData(0, 0, 1, 1).data;
      return rgb.every((value, i) => Math.abs(pixel[i] - value) < 30);
    }, { width, height, rgb }, { polling: 100 });
  }

  await checkFrame(1280, 800, [21, 115, 76]);
  await viewer.mouse.click(640, 400);
  await viewer.keyboard.press('a');
  await target.waitForFunction(() => document.querySelector('textarea').value === 'a');
  for (const [width, height] of [[1024, 704], [1360, 768]]) {
    await viewer.setViewportSize({ width, height });
    await checkFrame(width, height, [76, 42, 184]);
  }
  console.log(`Selkies ${server.version} ${backend} ${mode} video, input and resize OK`);
  if (process.env.SELKIES_VIDEO_LOSSLESS_STILL === 'true') {
    // Adjacent red and blue pixels lose their chroma in the 4:2:0 video.
    // The still overlay must restore the exact pixels even on an idle desktop.
    await target.setContent('<style>body { background:repeating-linear-gradient(90deg, red 0 1px, blue 1px 2px) }</style>');
    await viewer.waitForFunction(() => {
      const canvas = document.getElementById('stillOverlay');
      if (canvas?.width !== 1360 || canvas.height !== 768) return false;
      const pixels = canvas.getContext('2d').getImageData(320, 320, 2, 1).data;
      return [255, 0, 0, 255, 0, 0, 255, 255].every((value, i) => pixels[i] === value);
    }, undefined, { polling: 100 });
    console.log(`Selkies ${backend} lossless still pixels OK`);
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
