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

  it('refuses frames of the wrong size', async () => {
    const encoder = await HapEncoder.create({ width: W, height: H, fps: 30, gpu: false });
    expect(encoder.gpuFallbackReason).toBeNull();
    await expect(encoder.addFrame({ data: new Uint8Array(4 * 4 * 4), width: 4, height: 4 })).rejects.toThrow(/4x4/);
    encoder.close();
  });
});
