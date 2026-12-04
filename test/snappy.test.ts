import { describe, expect, it } from 'vitest';
import { snappyCompress, snappyUncompress, snappyUncompressedLength } from '../src/snappy.js';
import { randomBytes } from './helpers.js';

function patterned(length: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = (i * 31 + ((i / 100) | 0)) & 0xff;
  return out;
}

describe('snappy', () => {
  const cases: [string, Uint8Array][] = [
    ['empty', new Uint8Array(0)],
    ['one byte', new Uint8Array([42])],
    ['constant 100 KB', new Uint8Array(100_000).fill(7)],
    ['patterned 200 KB', patterned(200_000)],
    ['random 150 KB', randomBytes(150_000)],
    ['short run with overlap', new Uint8Array([1, 2, 1, 2, 1, 2, 1, 2, 1, 2, 1, 2, 1, 2, 1, 2, 1, 2, 1, 2])],
  ];

  it.each(cases)('round-trips %s', (_name, source) => {
    const compressed = snappyCompress(source);
    expect(snappyUncompressedLength(compressed)).toBe(source.length);
    expect(snappyUncompress(compressed)).toEqual(source);
  });

  it('compresses repetitive data', () => {
    expect(snappyCompress(new Uint8Array(100_000).fill(7)).length).toBeLessThan(5_000);
  });

  it('decodes into a caller-provided buffer', () => {
    const source = patterned(70_000);
    const target = new Uint8Array(source.length);
    expect(snappyUncompress(snappyCompress(source), target)).toBe(target);
    expect(target).toEqual(source);
  });

  it('rejects corrupt input', () => {
    const compressed = snappyCompress(patterned(10_000));
    expect(() => snappyUncompress(compressed.subarray(0, compressed.length - 5))).toThrow(/Snappy/);
    expect(() => snappyUncompress(compressed, new Uint8Array(5))).toThrow(/target length/);
  });
});
