// Hardware-only test, run by lib/nvidia-wayland-smoke.sh with local clips.
// A "video_decode: enabled" feature flag doesn't prove a player uses NVDEC.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { playwright } from './lib/lib.mjs';

const { chromium } = playwright();
const endpoint = 'http://127.0.0.1:9222';
const remote = await chromium.connectOverCDP(endpoint);
try {
  const browser = await remote.newBrowserCDPSession();
  const { gpu } = await browser.send('SystemInfo.getInfo');
  assert.equal(gpu.featureStatus.gpu_compositing, 'enabled');
  assert.equal(gpu.featureStatus.rasterization, 'enabled');
  await checkBrowser(remote.contexts()[0], 'main');
  const context = await remote.newContext({ noDefaultViewport: true });
  await checkBrowser(context, 'isolated');
  await context.close();
  await checkLiveDecode();
} finally {
  await remote.close();
}

async function checkBrowser(context, label) {
  const page = await context.newPage();
  // Loopback gives WebGPU a secure context even with networking disabled.
  await page.goto(endpoint + '/json/version');
  await page.setContent('<video muted loop playsinline></video>');
  await page.bringToFront();
  const graphics = await page.evaluate(async () => {
    const gl = document.createElement('canvas').getContext('webgl2');
    const renderer = gl.getParameter(gl.getExtension('WEBGL_debug_renderer_info').UNMASKED_RENDERER_WEBGL);
    const adapter = await navigator.gpu.requestAdapter();
    const device = await adapter.requestDevice();
    const buffer = device.createBuffer({ size: 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
    const output = device.createBuffer({ size: 4, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const module = device.createShaderModule({ code: `
      @group(0) @binding(0) var<storage, read_write> value: u32;
      @compute @workgroup_size(1) fn main() { value = 42u; }
    ` });
    const pipeline = device.createComputePipeline({ layout: 'auto', compute: { module } });
    const commands = device.createCommandEncoder();
    const pass = commands.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer } }],
    }));
    pass.dispatchWorkgroups(1);
    pass.end();
    commands.copyBufferToBuffer(buffer, 0, output, 0, 4);
    device.queue.submit([commands.finish()]);
    await output.mapAsync(GPUMapMode.READ);
    const value = new Uint32Array(output.getMappedRange())[0];
    device.destroy();
    return { renderer, vendor: adapter.info.vendor, value };
  });
  assert.match(graphics.renderer, /NVIDIA/);
  assert.equal(graphics.vendor, 'nvidia');
  assert.equal(graphics.value, 42);
  console.log(`${label} WebGL2 and WebGPU compute OK on ${graphics.renderer}`);

  const cdp = await context.newCDPSession(page);
  let player = {};
  cdp.on('Media.playerPropertiesChanged', ({ properties }) => {
    for (const { name, value } of properties) player[name] = value;
  });
  await cdp.send('Media.enable');
  for (const clip of ['small.mp4', 'h264.mp4', 'vp8.webm', 'vp9.webm']) {
    const data = await readFile('/clips/' + clip, 'base64');
    const type = clip.endsWith('.mp4') ? 'mp4' : 'webm';
    player = {};
    await page.evaluate(async src => {
      const video = document.querySelector('video');
      video.src = src;
      await video.play();
    }, `data:video/${type};base64,${data}`);
    await page.waitForFunction(() => {
      const video = document.querySelector('video');
      if (video.currentTime < 0.5) return false;
      const ctx = document.createElement('canvas').getContext('2d');
      ctx.drawImage(video, 0, 0, 2, 1);
      const [r1, , b1, , r2, , b2] = ctx.getImageData(0, 0, 2, 1).data;
      return r1 - b1 > 150 && b2 - r2 > 150;
    });
    // Chrome batches media log events independently of frame presentation.
    for (let i = 0; i < 50 && !player.kIsPlatformVideoDecoder; ++i) await delay(100);
    assert.equal(player.kVideoDecoderName, 'VaapiVideoDecoder', `${label} ${clip} used ${player.kVideoDecoderName}`);
    assert.equal(player.kIsPlatformVideoDecoder, 'true');
    console.log(`${label} ${clip} decoded by ${player.kVideoDecoderName}, pixels OK`);
  }
  await checkFrameOrder(page, label);
  await page.close();
}

async function checkFrameOrder(page, label) {
  const data = await readFile('/clips/alternate.h264');
  const delimiter = Buffer.from([0, 0, 0, 1, 9]);
  const chunks = [];
  for (let start = 0; start < data.length;) {
    const next = data.indexOf(delimiter, start + delimiter.length);
    const end = next === -1 ? data.length : next;
    chunks.push(data.subarray(start, end).toString('base64'));
    start = end;
  }
  assert.equal(chunks.length, 60);
  // A delayed sample can hide an unfinished DMA-BUF write. Read the
  // current frame inside the WebCodecs output callback on first access.
  const result = await page.evaluate(async chunks => {
    const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
    const samples = [];
    let error;
    const decoder = new VideoDecoder({
      output(frame) {
        ctx.drawImage(frame, 960, 540, 1, 1, 0, 0, 1, 1);
        const [red, , blue] = ctx.getImageData(0, 0, 1, 1).data;
        samples.push({ format: frame.format, red, blue });
        frame.close();
      },
      error(e) { error = e.message; },
    });
    decoder.configure({ codec: 'avc1.640028', hardwareAcceleration: 'prefer-hardware', optimizeForLatency: true });
    for (const [i, chunk] of chunks.entries()) {
      decoder.decode(new EncodedVideoChunk({
        type: i ? 'delta' : 'key', timestamp: i * 33333, data: Uint8Array.fromBase64(chunk),
      }));
      await new Promise(resolve => setTimeout(resolve, 6));
    }
    await decoder.flush();
    decoder.close();
    return { samples, error };
  }, chunks);
  assert.equal(result.error, undefined);
  assert.equal(result.samples.length, chunks.length);
  for (const [i, { format, red, blue }] of result.samples.entries()) {
    assert.equal(format, 'NV12');
    assert.ok((i % 2 ? blue - red : red - blue) > 150, `${label} stale or black WebCodecs frame ${i}`);
  }
  console.log(`${label} WebCodecs first read of all ${chunks.length} alternating frames OK`);
}

async function checkLiveDecode() {
  const sender = await chromium.connectOverCDP('http://127.0.0.1:19222');
  const viewer = await remote.contexts()[0].newPage();
  try {
    // Move a bar on the left to keep producing inter frames. Sample the
    // unchanged right side past NVENC's long-term reference refresh.
    const page = await sender.contexts()[0].newPage();
    await page.setContent(`<style>
      body { background: #15734c }
      div { width: 5vw; height: 85vh; background: blue; animation: move 2s infinite linear alternate }
      @keyframes move { to { transform: translateX(55vw) } }
    </style><div></div>`);
    await page.bringToFront();
    await viewer.goto('http://127.0.0.1:18080/browser/');
    await viewer.bringToFront();
    await viewer.waitForFunction(() => {
      const video = document.getElementById('videoStream');
      return video?.getVideoPlaybackQuality().totalVideoFrames >= 100 && window.stream_client?.decoder;
    });
    const result = await viewer.evaluate(() => {
      const video = document.getElementById('videoStream');
      const ctx = document.createElement('canvas').getContext('2d');
      ctx.drawImage(video, video.videoWidth * 0.85, video.videoHeight * 0.75, 1, 1, 0, 0, 1, 1);
      return { info: window.stream_info, decoder: window.stream_client.decoder,
        pixel: [...ctx.getImageData(0, 0, 1, 1).data] };
    });
    assert.equal(result.info.encoder, 'NVENC');
    assert.equal(result.info.fullcolor, false);
    assert.equal(result.info.zero_copy, true);
    assert.equal(result.decoder, 'hardware');
    assert.ok([21, 115, 76].every((x, i) => Math.abs(x - result.pixel[i]) < 25),
      `bad live H.264 reference after refresh: ${result.pixel}`);
    console.log('Selkies 4:2:0 NVENC to hardware WebCodecs, long-term reference pixels OK');
  } finally {
    await viewer.close();
    await sender.close();
  }
}
