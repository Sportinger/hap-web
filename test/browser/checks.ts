// Browser checks run by scripts/browser-test.mjs: WebGPU encoder against the
// CPU reference, HapEncoder with workers, HapGpuDecoder, VideoFrame input.
import { decodeHapFrame } from '../../src/codec.js';
import { encodeTexture } from '../../src/bc-encode.js';
import { HAP_FORMATS, hapTextures } from '../../src/formats.js';
import { HapDecoder, HapEncoder, HapGpuDecoder, HapGpuEncoder, HapMovReader, encodeHapFrame } from '../../src/index.js';
import { psnr, sameBytes, synthFrame } from '../helpers-browser.js';

interface Result { name: string; ok: boolean; detail: string }
const results: Result[] = [];
const log = document.getElementById('log')!;

async function check(name: string, body: () => Promise<string>): Promise<void> {
  try {
    results.push({ name, ok: true, detail: await body() });
  } catch (error) {
    results.push({ name, ok: false, detail: error instanceof Error ? error.message : String(error) });
  }
  const last = results[results.length - 1];
  log.textContent += `${last.ok ? 'ok  ' : 'FAIL'} ${name}: ${last.detail}\n`;
}

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

const W = 333;
const H = 187;

async function main(): Promise<void> {
  const adapter = await navigator.gpu?.requestAdapter();
  const info = adapter?.info;
  await check('adapter', async () => `${info?.vendor ?? '?'} ${info?.architecture ?? ''} ${info?.description ?? ''}; bc=${adapter?.features.has('texture-compression-bc')}`);

  for (const format of HAP_FORMATS) {
    await check(`gpu encode == cpu encode, ${format}`, async () => {
      const gpu = await HapGpuEncoder.create({ format, width: W, height: H });
      try {
        for (let i = 0; i < 3; i++) {
          const pixels = synthFrame(W, H, i, 3);
          const planes = await gpu.encode({ data: pixels, width: W, height: H });
          const textures = hapTextures(format);
          assert(planes.length === textures.length, `${planes.length} planes`);
          for (const [p, plane] of planes.entries()) {
            const same = sameBytes(plane.data, encodeTexture(textures[p], pixels, W, H));
            assert(same === 'same', `frame ${i} plane ${plane.texture}: ${same}`);
          }
        }
      } finally {
        gpu.destroy();
      }
      return 'byte-identical, 3 frames';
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

  // Timing on SwiftShader says nothing; only measure on a real GPU.
  const realGpu = info !== undefined && info.vendor !== 'google';
  for (const format of realGpu ? (['hap', 'hap-q'] as const) : []) {
    await check(`speed 1920x1080 ${format} (info)`, async () => {
      const w = 1920;
      const h = 1080;
      const frames = Array.from({ length: 4 }, (_, i) => synthFrame(w, h, i, 4));
      const encoder = await HapEncoder.create({ format, width: w, height: h, fps: 30 });
      const count = 60;
      let start = performance.now();
      for (let i = 0; i < count; i++) await encoder.addFrame({ data: frames[i % 4], width: w, height: h });
      const movie = await encoder.finish();
      const encodeFps = count / ((performance.now() - start) / 1000);
      const reader = await HapMovReader.open(movie);
      const gpu = await HapGpuDecoder.create({ width: w, height: h });
      start = performance.now();
      for (let i = 0; i < count; i++) gpu.decode(await reader.readFrame(i));
      await gpu.device.queue.onSubmittedWorkDone();
      const decodeFps = count / ((performance.now() - start) / 1000);
      gpu.destroy();
      const cpu = new HapDecoder();
      start = performance.now();
      await Promise.all(Array.from({ length: count }, async (_, i) => cpu.decode(await reader.readFrame(i), w, h)));
      const cpuFps = count / ((performance.now() - start) / 1000);
      cpu.close();
      return `encode ${encodeFps.toFixed(0)} fps (${encoder.backend}), decode ${decodeFps.toFixed(0)} fps (GPU), ${cpuFps.toFixed(0)} fps (CPU, ${cpu.threads} workers), ${(movie.size / count / 1e6).toFixed(2)} MB/frame`;
    });
  }

  (window as unknown as { __results: Result[] }).__results = results;
}

void main();
