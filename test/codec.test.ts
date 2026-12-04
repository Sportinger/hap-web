import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { decodeTexture } from '../src/bc-decode.js';
import { encodeTexture } from '../src/bc-encode.js';
import { decodeHapFrame, encodeHapFrame } from '../src/codec.js';
import { HAP_FORMATS, hapTextures, textureByteLength, type HapTexture } from '../src/formats.js';
import { buildHapFrame, parseHapFrame } from '../src/frame.js';
import { detailFrame, psnr, randomBytes, sameBytes, synthFrame } from './helpers.js';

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

describe('encoder quality', () => {
  it('follows colors that run against each other inside a block', () => {
    // Red rises while green and blue fall: the wrong box diagonal would lose all of it.
    const w = 64;
    const h = 16;
    const ramp = new Uint8Array(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      const t = ((i % w) % 4) / 3;
      ramp.set([Math.round(40 + 200 * t), Math.round(240 - 200 * t), Math.round(240 - 180 * t), 255], i * 4);
    }
    expect(psnr(ramp, decodeTexture('bc1', encodeTexture('bc1', ramp, w, h), w, h))).toBeGreaterThanOrEqual(40);
  });

  // Floors a little under what the encoder reaches today (32.6 and 37.0 dB).
  it.each([['hap', 32], ['hap-q', 36]] as const)('%s keeps photo-like detail at %i dB', (format, minDb) => {
    const photo = detailFrame(256, 144, 1);
    expect(psnr(photo, decodeHapFrame(encodeHapFrame(photo, 256, 144, format), 256, 144).rgba)).toBeGreaterThanOrEqual(minDb);
  });
});

describe('encoder output', () => {
  // Left half smooth ramps, right half noise, one flat band: integer math only, so every engine draws the same pixels.
  const W = 96;
  const H = 64;
  const pixels = randomBytes(W * H * 4, 4242);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W / 2; x++) {
      const flat = y >= 48;
      pixels.set(flat ? [90, 160, 30, 200] : [(x * 5) & 255, 255 - ((y * 4) & 255), ((x + y) * 3) & 255, (x * 6 + y) & 255], (y * W + x) * 4);
    }
  }
  const CHANGED = 'The block encoder writes other bytes than before. If that is intended: make the same change in ENCODE_WGSL '
    + '(src/gpu-shaders.ts), run npm run test:browser (it compares GPU and CPU) and npm run quality, then update this digest. See AGENTS.md, rule 1.';

  it.each([
    ['bc1', '66df0fbc39d6d84d'],
    ['bc3', '74132ed48c84fdb3'],
    ['ycocg-bc3', '15faa801fae90acf'],
    ['bc4-alpha', 'e3f8f4efbef98dab'],
  ] as [HapTexture, string][])('%s blocks are pinned', (texture, digest) => {
    const actual = createHash('sha256').update(encodeTexture(texture, pixels, W, H)).digest('hex').slice(0, 16);
    expect(actual, CHANGED).toBe(digest);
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

  it.each(HAP_FORMATS)('%s: decoding at another size than the frame has is an error', (format) => {
    const sample = encodeHapFrame(synthFrame(64, 36, 0, 1), 64, 36, format);
    expect(() => decodeHapFrame(sample, 32, 20)).toThrow(/wrong width or height/);
    expect(() => decodeHapFrame(sample, 128, 72)).toThrow(/wrong width or height/);
    // Sizes that round up to the same blocks are the same frame for a decoder.
    expect(decodeHapFrame(sample, 62, 33).rgba.length).toBe(62 * 33 * 4);
  });

  it('refuses a frame that announces an absurd size before allocating it', () => {
    // A Snappy BC1 section whose length varint says 3 GiB.
    const frame = new Uint8Array([5, 0, 0, 0xbb, 0x80, 0x80, 0x80, 0x80, 0x0c]);
    expect(() => parseHapFrame(frame)).toThrow(/larger than HAP allows/);
  });

  it('names the problem in truncated frames', () => {
    const sample = encodeHapFrame(source, W, H, 'hap');
    expect(() => decodeHapFrame(sample.subarray(0, 100), W, H)).toThrow(/HAP frame/);
  });
});
