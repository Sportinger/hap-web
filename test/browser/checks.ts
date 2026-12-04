// Browser checks run by scripts/browser-test.mjs: WebGPU encoder against the
// CPU reference, HapEncoder with workers, HapGpuDecoder, frame sources, and
// what happens when the GPU or the workers fail.
import { decodeHapFrame } from '../../src/codec.js';
import { encodeTexture } from '../../src/bc-encode.js';
import { HAP_FORMATS, hapTextures } from '../../src/formats.js';
import { HapDecoder, HapEncoder, HapGpuDecoder, HapGpuEncoder, HapMovReader, encodeHapFrame } from '../../src/index.js';
import { detailFrame, psnr, randomBytes, sameBytes, synthFrame } from '../helpers-browser.js';
import { assert, check, finish, skip } from './harness.js';

const W = 333;
const H = 187;

async function main(): Promise<void> {
  const adapter = await navigator.gpu?.requestAdapter();
  const info = adapter?.info;
  const software = /swiftshader|llvmpipe|software/i.test(`${info?.vendor} ${info?.architecture} ${info?.device} ${info?.description}`);
  const adapterName = [info?.vendor, info?.architecture, info?.description].filter(Boolean).join(' ') || 'not named by this browser';
  await check('adapter', async () => `${adapterName}; bc=${adapter?.features.has('texture-compression-bc')}${software ? '; software' : ''}`);

  for (const format of HAP_FORMATS) {
    await check(`gpu encode == cpu encode, ${format}`, async () => {
      const gpu = await HapGpuEncoder.create({ format, width: W, height: H });
      try {
        // Smooth, photo-like and pure noise: together they reach every branch of the block fit.
        const frames = [synthFrame(W, H, 0, 3), synthFrame(W, H, 2, 3), detailFrame(W, H, 1), detailFrame(W, H, 2), randomBytes(W * H * 4)];
        for (const [i, pixels] of frames.entries()) {
          const planes = await gpu.encode({ data: pixels, width: W, height: H });
          const textures = hapTextures(format);
          assert(planes.length === textures.length, `${planes.length} planes`);
          for (const [p, plane] of planes.entries()) {
            const same = sameBytes(plane.data, encodeTexture(textures[p], pixels, W, H));
            assert(same === 'same', `frame ${i} plane ${plane.texture}: ${same} (GPU vs CPU). src/bc-encode.ts and ENCODE_WGSL have to change together, see AGENTS.md rule 1`);
          }
        }
      } finally {
        gpu.destroy();
      }
      return 'byte-identical, 5 frames';
    });
  }

  await check('HapEncoder on WebGPU with workers', async () => {
    const encoder = await HapEncoder.create({ format: 'hap-q', width: W, height: H, fps: 30 });
    assert(encoder.backend === 'webgpu', `backend ${encoder.backend}: ${encoder.gpuFallbackReason}`);
    assert(encoder.threads > 0, `threads ${encoder.threads}: ${encoder.workerFallbackReason}`);
    const frames = Array.from({ length: 12 }, (_, i) => synthFrame(W, H, i, 12));
    for (const data of frames) await encoder.addFrame({ data, width: W, height: H });
    const reader = await HapMovReader.open(await encoder.finish());
    assert(reader.info.frameCount === 12, `${reader.info.frameCount} frames`);
    const decoder = new HapDecoder();
    const decoded = await decoder.decode(await reader.readFrame(7), W, H);
    decoder.close();
    const db = psnr(frames[7], decoded.rgba);
    assert(db >= 28, `psnr ${db.toFixed(1)}`);
    return `backend webgpu, ${encoder.threads} workers, psnr ${db.toFixed(1)} dB`;
  });

  await check('HapEncoder takes VideoFrame and canvas', async () => {
    const canvas = new OffscreenCanvas(W, H);
    const context = canvas.getContext('2d')!;
    const opaque = synthFrame(W, H, 2, 3);
    for (let i = 3; i < opaque.length; i += 4) opaque[i] = 255;
    context.putImageData(new ImageData(new Uint8ClampedArray(opaque), W, H), 0, 0);
    const results: string[] = [];
    for (const gpu of [true, false]) {
      const encoder = await HapEncoder.create({ format: 'hap', width: W, height: H, fps: 30, gpu });
      const frame = new VideoFrame(canvas, { timestamp: 0 });
      await encoder.addFrame(frame);
      frame.close();
      await encoder.addFrame(canvas);
      const reader = await HapMovReader.open(await encoder.finish());
      for (let i = 0; i < 2; i++) {
        const db = psnr(opaque, decodeHapFrame(await reader.readFrame(i), W, H).rgba);
        assert(db >= 30, `${encoder.backend} frame ${i} psnr ${db.toFixed(1)}`);
      }
      results.push(encoder.gpuCopyFallbackReason ? `${encoder.backend} (canvas fallback: ${encoder.gpuCopyFallbackReason})` : encoder.backend);
    }
    return results.join(' + ');
  });


  await check('canvas alpha arrives as straight alpha', async () => {
    const canvas = new OffscreenCanvas(W, H);
    const context = canvas.getContext('2d')!;
    context.fillStyle = 'rgba(200, 100, 50, 0.5)';
    context.fillRect(0, 0, W, H);
    const seen: string[] = [];
    for (const gpu of [true, false]) {
      const encoder = await HapEncoder.create({ format: 'hap-alpha', width: W, height: H, fps: 30, gpu });
      const backend = encoder.backend;
      await encoder.addFrame(canvas);
      const reader = await HapMovReader.open(await encoder.finish());
      const { rgba } = decodeHapFrame(await reader.readFrame(0), W, H);
      const at = (Math.floor(H / 2) * W + Math.floor(W / 2)) * 4;
      const [r, g, b, a] = rgba.subarray(at, at + 4);
      // 5:6:5 endpoints and the canvas's premultiplied storage cost a few steps.
      assert(Math.abs(r - 200) <= 8 && Math.abs(g - 100) <= 8 && Math.abs(b - 50) <= 8 && Math.abs(a - 128) <= 2, `${backend}: got ${r},${g},${b},${a}`);
      seen.push(`${backend} ${r},${g},${b},${a}`);
    }
    return seen.join(' | ');
  });

  await check('addFrame without await keeps the frame order', async () => {
    // Noise keeps a worker busy much longer than a flat frame, so the workers finish out of order.
    const frames = Array.from({ length: 16 }, (_, i) => (i % 2 === 0 ? randomBytes(W * H * 4) : new Uint8Array(W * H * 4).fill(i * 15)));
    const encoder = await HapEncoder.create({ format: 'hap-q-alpha', width: W, height: H, fps: 30, gpu: false, workers: 4, maxPendingFrames: 2 });
    const adds = frames.map((data) => encoder.addFrame({ data, width: W, height: H }));
    const reader = await HapMovReader.open(await encoder.finish());
    await Promise.all(adds);
    assert(reader.info.frameCount === frames.length, `${reader.info.frameCount} frames`);
    for (const [i, data] of frames.entries()) {
      const same = sameBytes(await reader.readFrame(i), encodeHapFrame(data, W, H, 'hap-q-alpha'));
      assert(same === 'same', `frame ${i} of the movie is not the frame added as number ${i}`);
    }
    return `${frames.length} frames in order from ${encoder.threads} workers`;
  });

  await check('a GPU device lost mid-movie continues on the CPU with the same bytes', async () => {
    const device = await (await navigator.gpu.requestAdapter())!.requestDevice();
    const encoder = await HapEncoder.create({ format: 'hap-q', width: W, height: H, fps: 30, gpu: device });
    assert(encoder.backend === 'webgpu', `backend ${encoder.backend}: ${encoder.gpuFallbackReason}`);
    const frames = Array.from({ length: 6 }, (_, i) => detailFrame(W, H, i + 1));
    for (let i = 0; i < 3; i++) await encoder.addFrame({ data: frames[i], width: W, height: H });
    device.destroy();
    for (let i = 3; i < 6; i++) await encoder.addFrame({ data: frames[i], width: W, height: H });
    assert(encoder.backend === 'cpu', 'still reports webgpu');
    const reason = encoder.gpuFallbackReason ?? '';
    assert(/lost after 3 frames/.test(reason), `reason: ${reason}`);
    const reader = await HapMovReader.open(await encoder.finish());
    assert(reader.info.frameCount === 6, `${reader.info.frameCount} frames`);
    for (const [i, data] of frames.entries()) {
      const same = sameBytes(await reader.readFrame(i), encodeHapFrame(data, W, H, 'hap-q'));
      assert(same === 'same', `frame ${i}: ${same}`);
    }
    return reason;
  });

  await check('frames wider than the default 8192 px texture limit', async () => {
    const w = 8200;
    const h = 8;
    const pixels = detailFrame(w, h, 3);
    const encoder = await HapEncoder.create({ format: 'hap', width: w, height: h, fps: 30 });
    const backend = encoder.backend;
    const reason = encoder.gpuFallbackReason;
    if (backend === 'cpu') assert(/textures up to/.test(reason ?? ''), `unexpected fallback: ${reason}`);
    await encoder.addFrame({ data: pixels, width: w, height: h });
    const sample = await (await HapMovReader.open(await encoder.finish())).readFrame(0);
    const same = sameBytes(sample, encodeHapFrame(pixels, w, h, 'hap'));
    assert(same === 'same', `${backend} differs from the CPU reference: ${same}`);
    let decode: string;
    try {
      const gpu = await HapGpuDecoder.create({ width: w, height: h });
      gpu.decode(sample);
      const out = await gpu.readPixels();
      gpu.destroy();
      const db = psnr(decodeHapFrame(sample, w, h).rgba, out);
      assert(db >= 40, `GPU decode psnr ${db.toFixed(1)}`);
      decode = 'GPU decode ok';
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!/textures up to/.test(message)) throw error;
      decode = `GPU decoder refused (${message})`;
    }
    return `encode on ${backend}${reason ? ` (${reason})` : ''}; ${decode}`;
  });

  await check('workerUrl loads the packaged worker', async () => {
    const sample = encodeHapFrame(detailFrame(W, H, 4), W, H, 'hap-q-alpha');
    const decoder = new HapDecoder({ workers: 2, workerUrl: '/dist/worker.js' });
    await decoder.ready;
    const threads = decoder.threads;
    const decoded = await decoder.decode(sample, W, H);
    decoder.close();
    assert(threads === 2, `threads ${threads}: ${decoder.workerFallbackReason}`);
    assert(sameBytes(decoded.rgba, decodeHapFrame(sample, W, H).rgba) === 'same', 'worker decode differs');
    return '2 workers from /dist/worker.js';
  });

  await check('a worker script that cannot load falls back to the calling thread', async () => {
    const sample = encodeHapFrame(detailFrame(W, H, 5), W, H, 'hap');
    const decoder = new HapDecoder({ workers: 2, workerUrl: '/no-such-worker.js' });
    const decoded = await decoder.decode(sample, W, H);
    const threads = decoder.threads;
    const reason = decoder.workerFallbackReason;
    decoder.close();
    assert(threads === 0, `threads ${threads}`);
    assert(reason !== null, 'no fallback reason');
    assert(sameBytes(decoded.rgba, decodeHapFrame(sample, W, H).rgba) === 'same', 'inline decode differs');
    return reason!;
  });

  await check('HapGpuDecoder.drawTo paints a canvas', async () => {
    const pixels = synthFrame(W, H, 1, 3);
    const sample = encodeHapFrame(pixels, W, H, 'hap-q-alpha', { chunks: 1 });
    const expected = decodeHapFrame(sample, W, H).rgba;
    const gpu = await HapGpuDecoder.create({ width: W, height: H });
    try {
      gpu.decode(sample);
      // Once with a plain canvas, once with a context the caller configured.
      const plain = new OffscreenCanvas(W, H);
      const own = new OffscreenCanvas(W, H);
      const context = own.getContext('webgpu') as GPUCanvasContext;
      context.configure({ device: gpu.device, format: navigator.gpu.getPreferredCanvasFormat(), alphaMode: 'premultiplied' });
      let worst = 0;
      for (const [canvas, target] of [[plain, plain], [own, context]] as const) {
        gpu.drawTo(target);
        gpu.drawTo(target);
        try {
          await gpu.device.queue.onSubmittedWorkDone();
        } catch (error) {
          // A software adapter next to a hardware compositor loses its device when it has to show a canvas.
          await Promise.race([gpu.device.lost, new Promise((resolve) => setTimeout(resolve, 500))]);
          if (gpu.lost && software) skip(`this software adapter cannot present to a canvas (device lost: ${gpu.lost})`);
          throw error;
        }
        // Copy the canvas while its frame is still current, then compare straight-alpha colors.
        const probe = new OffscreenCanvas(W, H).getContext('2d')!;
        probe.drawImage(canvas.transferToImageBitmap(), 0, 0);
        const shown = probe.getImageData(0, 0, W, H).data;
        for (const [x, y] of [[W - 20, 20], [W >> 1, H >> 1], [W - 40, H - 30]]) {
          const i = (y * W + x) * 4;
          for (let c = 0; c < 4; c++) worst = Math.max(worst, Math.abs(shown[i + c] - expected[i + c]));
        }
      }
      assert(worst <= 6, `canvas differs from the decoded frame by up to ${worst}`);
      return `largest difference ${worst} of 255`;
    } finally {
      gpu.destroy();
    }
  });

  await check('a HapGpuDecoder whose device is lost says so', async () => {
    const device = await (await navigator.gpu.requestAdapter())!.requestDevice({ requiredFeatures: ['texture-compression-bc'] });
    const gpu = await HapGpuDecoder.create({ width: W, height: H, device });
    const sample = encodeHapFrame(synthFrame(W, H, 1, 3), W, H, 'hap');
    gpu.decode(sample);
    device.destroy();
    await device.lost;
    let message = 'no error';
    try {
      gpu.decode(sample);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    assert(/device lost/.test(message), `decode after the loss: ${message}`);
    assert(gpu.lost !== null, 'lost is still null');
    return message;
  });

  for (const format of HAP_FORMATS) {
    await check(`HapGpuDecoder ${format}`, async () => {
      const pixels = synthFrame(W, H, 1, 3);
      const sample = encodeHapFrame(pixels, W, H, format, { chunks: 1 });
      const cpu = decodeHapFrame(sample, W, H).rgba;
      const gpu = await HapGpuDecoder.create({ width: W, height: H });
      try {
        gpu.decode(sample);
        const out = await gpu.readPixels();
        const channels = format === 'hap-alpha' || format === 'hap-q-alpha' ? [0, 1, 2, 3] : [0, 1, 2];
        const db = psnr(cpu, out, channels);
        assert(db >= 40, `psnr vs cpu ${db.toFixed(1)}`);
        if (!channels.includes(3)) assert(out.every((v, i) => i % 4 !== 3 || v === 255), 'alpha not opaque');
        return `psnr vs cpu ${db === Infinity ? 'inf' : db.toFixed(1)} dB`;
      } finally {
        gpu.destroy();
      }
    });
  }

  finish();
}

void main();
