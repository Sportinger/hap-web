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

  it('stores high sample rates and more than two channels', async () => {
    const writer = new HapMovWriter({ format: 'hap', width: W, height: H, fps: 30 });
    writer.addFrame(encodeHapFrame(synthFrame(W, H), W, H, 'hap'));
    writer.setAudio({ samples: new Int16Array(9600 * 6), sampleRate: 96000, channels: 6 });
    const reader = await HapMovReader.open(writer.finish());
    expect(reader.info.audio).toEqual({ fourCC: 'lpcm', sampleRate: 96000, channels: 6 });
  });

  it('names the problem in corrupt or truncated movies', async () => {
    const writer = new HapMovWriter({ format: 'hap', width: W, height: H, fps: 30 });
    for (let i = 0; i < 3; i++) writer.addFrame(encodeHapFrame(synthFrame(W, H, i), W, H, 'hap'));
    const movie = new Uint8Array(await writer.finish().arrayBuffer());
    const stsz = movie.findIndex((_, i) => String.fromCharCode(...movie.subarray(i, i + 4)) === 'stsz');
    expect(stsz).toBeGreaterThan(0);
    const count = new DataView(movie.buffer, stsz + 12, 4);

    const tooMany = movie.slice();
    new DataView(tooMany.buffer, stsz + 12, 4).setUint32(0, count.getUint32(0) + 1000);
    await expect(HapMovReader.open(tooMany)).rejects.toThrow(/MOV: the sample size table is truncated/);

    const absurd = movie.slice();
    new DataView(absurd.buffer, stsz + 12, 4).setUint32(0, 0xffffffff);
    await expect(HapMovReader.open(absurd)).rejects.toThrow(/MOV: the video track claims/);

    await expect(HapMovReader.open(movie.subarray(0, movie.length - 40))).rejects.toThrow(/^MOV: /);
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
