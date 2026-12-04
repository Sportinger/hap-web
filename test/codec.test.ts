import { describe, expect, it } from 'vitest';
import { decodeTexture } from '../src/bc-decode.js';
import { encodeTexture } from '../src/bc-encode.js';
import { decodeHapFrame, encodeHapFrame } from '../src/codec.js';
import { HAP_FORMATS, hapTextures, textureByteLength, type HapTexture } from '../src/formats.js';
import { buildHapFrame, parseHapFrame } from '../src/frame.js';
import { psnr, randomBytes, sameBytes, synthFrame } from './helpers.js';

const W = 192;
const H = 108;

describe('BC textures', () => {
  const source = synthFrame(W, H, 3);
  const cases: [HapTexture, number[], number][] = [
    ['bc1', [0, 1, 2], 30],
    ['bc3', [0, 1, 2], 30],
    ['bc3', [3], 40],
    ['ycocg-bc3', [0, 1, 2], 30],
    ['bc4-alpha', [3], 40],
  ];

  it.each(cases)('%s channels %j reach %i dB', (texture, channels, minDb) => {
    const blocks = encodeTexture(texture, source, W, H);
    expect(blocks.length).toBe(textureByteLength(texture, W, H));
    const decoded = decodeTexture(texture, blocks, W, H, texture === 'bc4-alpha' ? new Uint8Array(source) : undefined);
    expect(psnr(source, decoded, channels)).toBeGreaterThanOrEqual(minDb);
  });

  it('handles sizes that are not a multiple of 4', () => {
    const w = 149;
    const h = 77;
    const odd = synthFrame(w, h, 1);
    const decoded = decodeTexture('bc3', encodeTexture('bc3', odd, w, h), w, h);
    expect(decoded.length).toBe(w * h * 4);
    expect(psnr(odd, decoded)).toBeGreaterThanOrEqual(28);
  });

  it('keeps flat blocks exact', () => {
    const flat = new Uint8Array(8 * 8 * 4);
    for (let i = 0; i < flat.length; i += 4) flat.set([255, 0, 255, 128], i);
    expect(decodeTexture('bc3', encodeTexture('bc3', flat, 8, 8), 8, 8)).toEqual(flat);
  });
});

describe('HAP frames', () => {
  const source = synthFrame(W, H, 5);

  it.each([1, 4])('round-trip with %i chunk(s)', (chunks) => {
    const blocks = encodeTexture('bc1', source, W, H);
    const big = new Uint8Array(blocks.length * 8);
    for (let i = 0; i < 8; i++) big.set(blocks, i * blocks.length);
    const frame = buildHapFrame([{ texture: 'bc1', data: big }], { chunks });
    const [plane, ...rest] = parseHapFrame(frame);
    expect(rest).toHaveLength(0);
    expect(plane.texture).toBe('bc1');
    expect(sameBytes(plane.data, big)).toBe('same');
  });

  it('packs two planes into a multiple-images section', () => {
    const planes = hapTextures('hap-q-alpha').map((texture) => ({ texture, data: encodeTexture(texture, source, W, H) }));
    const parsed = parseHapFrame(buildHapFrame(planes, { chunks: 2 }));
    expect(parsed.map((p) => p.texture)).toEqual(['ycocg-bc3', 'bc4-alpha']);
    expect(sameBytes(parsed[0].data, planes[0].data)).toBe('same');
    expect(sameBytes(parsed[1].data, planes[1].data)).toBe('same');
  });

  it('uses 8-byte section headers above 16 MiB', () => {
    const data = randomBytes(17 * 1024 * 1024);
    const frame = buildHapFrame([{ texture: 'bc3', data }]);
    expect(frame[0] | frame[1] | frame[2]).toBe(0);
    expect(sameBytes(parseHapFrame(frame)[0].data, data)).toBe('same');
  });

  it.each(HAP_FORMATS)('%s encodes and decodes', (format) => {
    const sample = encodeHapFrame(source, W, H, format);
    const decoded = decodeHapFrame(sample, W, H);
    expect(decoded.format).toBe(format);
    if (format === 'hap-alpha-only') {
      // The matte comes back as opaque gray.
      const matte = new Uint8Array(source.length);
      for (let i = 0; i < source.length; i += 4) matte.fill(source[i + 3], i, i + 3);
      expect(psnr(matte, decoded.rgba, [0])).toBeGreaterThanOrEqual(40);
      return;
    }
    expect(psnr(source, decoded.rgba)).toBeGreaterThanOrEqual(28);
    if (decoded.hasAlpha) expect(psnr(source, decoded.rgba, [3])).toBeGreaterThanOrEqual(40);
    else expect(decoded.rgba.every((v, i) => i % 4 !== 3 || v === 255)).toBe(true);
  });

  it('names the problem in truncated frames', () => {
    const sample = encodeHapFrame(source, W, H, 'hap');
    expect(() => decodeHapFrame(sample.subarray(0, 100), W, H)).toThrow(/HAP frame/);
  });
});
