import { describe, expect, it } from 'vitest';
import { HapDecoder } from '../src/decoder.js';
import { HapEncoder } from '../src/encoder.js';
import { HAP_FORMATS } from '../src/formats.js';
import { HapMovReader } from '../src/mov-reader.js';
import { psnr, synthFrame } from './helpers.js';

const W = 96;
const H = 54;

describe('HapEncoder without WebGPU or workers (Node)', () => {
  it.each(HAP_FORMATS)('%s movie decodes back', async (format) => {
    const encoder = await HapEncoder.create({ format, width: W, height: H, fps: 30, maxPendingFrames: 2 });
    expect(encoder.backend).toBe('cpu');
    expect(encoder.gpuFallbackReason).toMatch(/WebGPU/);
    expect(encoder.threads).toBe(0);
    const frames = [0, 1, 2, 3, 4].map((i) => synthFrame(W, H, i, 5));
    for (const data of frames) await encoder.addFrame({ data, width: W, height: H });
    const movie = await encoder.finish();

    const reader = await HapMovReader.open(movie);
    expect(reader.info.format).toBe(format);
    expect(reader.info.frameCount).toBe(5);
    const decoder = new HapDecoder();
    const decoded = await decoder.decode(await reader.readFrame(4), W, H);
    decoder.close();
    if (format !== 'hap-alpha-only') expect(psnr(frames[4], decoded.rgba)).toBeGreaterThanOrEqual(28);
  });

  it.each([
    [{ format: 'hap-r' }, /unknown HAP format 'hap-r'/],
    [{ fps: 0 }, /positive fps/],
    [{ width: 0 }, /positive integer dimensions/],
    [{ height: 20000 }, /above 16384/],
    [{ chunks: 0 }, /chunks/],
  ])('rejects %j', async (bad, message) => {
    const options = { width: W, height: H, fps: 30, ...bad } as Parameters<typeof HapEncoder.create>[0];
    await expect(HapEncoder.create(options)).rejects.toThrow(message);
  });

  it('refuses frames of the wrong size', async () => {
    const encoder = await HapEncoder.create({ width: W, height: H, fps: 30, gpu: false });
    expect(encoder.gpuFallbackReason).toBeNull();
    await expect(encoder.addFrame({ data: new Uint8Array(4 * 4 * 4), width: 4, height: 4 })).rejects.toThrow(/4x4/);
    await expect(encoder.addFrame({ data: new Uint8Array(W * H * 3), width: W, height: H })).rejects.toThrow(/RGBA needs/);
    // A refused frame does not end the movie.
    await encoder.addFrame({ data: synthFrame(W, H, 0, 1), width: W, height: H });
    expect((await HapMovReader.open(await encoder.finish())).info.frameCount).toBe(1);
  });

  it('finish() without awaiting addFrame includes every frame', async () => {
    const encoder = await HapEncoder.create({ width: W, height: H, fps: 30, maxPendingFrames: 2 });
    for (let i = 0; i < 6; i++) void encoder.addFrame({ data: synthFrame(W, H, i, 6), width: W, height: H });
    expect((await HapMovReader.open(await encoder.finish())).info.frameCount).toBe(6);
  });
});
