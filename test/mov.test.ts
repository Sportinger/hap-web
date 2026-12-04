import { describe, expect, it } from 'vitest';
import { encodeHapFrame } from '../src/codec.js';
import { HapMovReader } from '../src/mov-reader.js';
import { HapMovWriter, frameTiming, pcm16FromChannels } from '../src/mov-writer.js';
import { synthFrame } from './helpers.js';

const W = 64;
const H = 36;

describe('QuickTime writer and reader', () => {
  it('round-trips frames, timing and audio info', async () => {
    const writer = new HapMovWriter({ format: 'hap-q', width: W, height: H, fps: 25 });
    const samples = [0, 1, 2, 3].map((i) => encodeHapFrame(synthFrame(W, H, i, 4), W, H, 'hap-q'));
    for (const sample of samples) writer.addFrame(sample);
    writer.setAudio({ samples: new Int16Array(48000 * 2), sampleRate: 48000, channels: 2 });
    const reader = await HapMovReader.open(writer.finish());

    expect(reader.info).toMatchObject({ format: 'hap-q', fourCC: 'HapY', width: W, height: H, frameCount: 4, hasAlpha: false });
    expect(reader.info.fps).toBeCloseTo(25, 6);
    expect(reader.info.duration).toBeCloseTo(0.16, 6);
    expect(reader.info.audio).toEqual({ fourCC: 'sowt', sampleRate: 48000, channels: 2 });
    for (let i = 0; i < samples.length; i++) expect(await reader.readFrame(i)).toEqual(samples[i]);
    expect(reader.frameAt(0)).toBe(0);
    expect(reader.frameAt(0.079)).toBe(1);
    expect(reader.frameAt(99)).toBe(3);
    expect(reader.frameTime(2)).toBeCloseTo(0.08, 9);
  });

  it('reads from an ArrayBuffer as well as a Blob', async () => {
    const writer = new HapMovWriter({ format: 'hap', width: W, height: H, fps: 30 });
    writer.addFrame(encodeHapFrame(synthFrame(W, H), W, H, 'hap'));
    const buffer = await writer.finish().arrayBuffer();
    expect((await HapMovReader.open(buffer)).info.frameCount).toBe(1);
  });

  it('uses exact NTSC timing', () => {
    expect(frameTiming(30000 / 1001)).toEqual({ timescale: 30000, delta: 1001 });
    expect(frameTiming(24000 / 1001)).toEqual({ timescale: 24000, delta: 1001 });
    expect(frameTiming(25)).toEqual({ timescale: 25000, delta: 1000 });
  });

  it('rejects movies that are not HAP', async () => {
    const bogus = new Uint8Array([0, 0, 0, 8, 0x66, 0x72, 0x65, 0x65]);
    await expect(HapMovReader.open(bogus)).rejects.toThrow(/no moov/);
  });

  it('interleaves float channels into 16-bit PCM', () => {
    const pcm = pcm16FromChannels([new Float32Array([1, -1]), new Float32Array([0, 2])]);
    expect(Array.from(pcm)).toEqual([32767, 0, -32767, 32767]);
  });
});
