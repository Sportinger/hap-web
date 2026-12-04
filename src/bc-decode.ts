// CPU BC1/BC3/BC4 decompression plus the scaled YCoCg reconstruction of HAP Q.

import type { HapTexture } from './formats.js';
import { blockCounts, bytesPerBlock } from './formats.js';

/** 'bc4-luma' writes a single-channel plane as opaque gray (how HAP Alpha-Only is shown). */
export type DecodeTarget = HapTexture | 'bc4-luma';

const colorPalette = new Uint8Array(16);
const alphaPalette = new Uint8Array(8);
const alphaIndices = new Uint8Array(16);

function expand565(c: number, offset: number): void {
  const r5 = (c >>> 11) & 0x1f;
  const g6 = (c >>> 5) & 0x3f;
  const b5 = c & 0x1f;
  colorPalette[offset] = (r5 << 3) | (r5 >>> 2);
  colorPalette[offset + 1] = (g6 << 2) | (g6 >>> 4);
  colorPalette[offset + 2] = (b5 << 3) | (b5 >>> 2);
}

/** Four-color palette; BC1 blocks with c0 <= c1 use three colors plus black (HAP stores RGB DXT1, so no alpha). */
function buildColorPalette(c0: number, c1: number, forceFourColors: boolean): void {
  expand565(c0, 0);
  expand565(c1, 4);
  if (c0 > c1 || forceFourColors) {
    for (let ch = 0; ch < 3; ch++) {
      colorPalette[8 + ch] = Math.round((2 * colorPalette[ch] + colorPalette[4 + ch]) / 3);
      colorPalette[12 + ch] = Math.round((colorPalette[ch] + 2 * colorPalette[4 + ch]) / 3);
    }
  } else {
    for (let ch = 0; ch < 3; ch++) {
      colorPalette[8 + ch] = Math.round((colorPalette[ch] + colorPalette[4 + ch]) / 2);
      colorPalette[12 + ch] = 0;
    }
  }
}

function buildChannelBlock(blocks: Uint8Array, offset: number): void {
  const a0 = blocks[offset];
  const a1 = blocks[offset + 1];
  alphaPalette[0] = a0;
  alphaPalette[1] = a1;
  if (a0 > a1) {
    for (let i = 2; i < 8; i++) alphaPalette[i] = Math.round(((8 - i) * a0 + (i - 1) * a1) / 7);
  } else {
    for (let i = 2; i < 6; i++) alphaPalette[i] = Math.round(((6 - i) * a0 + (i - 1) * a1) / 5);
    alphaPalette[6] = 0;
    alphaPalette[7] = 255;
  }
  let bitBuffer = 0;
  let bitCount = 0;
  let read = offset + 2;
  for (let i = 0; i < 16; i++) {
    while (bitCount < 3) {
      bitBuffer |= blocks[read++] << bitCount;
      bitCount += 8;
    }
    alphaIndices[i] = bitBuffer & 0x7;
    bitBuffer >>>= 3;
    bitCount -= 3;
  }
}

function clampByte(value: number): number {
  return value < 0 ? 0 : value > 255 ? 255 : Math.round(value);
}

/** Scaled YCoCg (Co, Cg, scale, Y) back to opaque RGB, in place. */
function scaledYCoCgToRgb(rgba: Uint8Array, i: number): void {
  const scale = rgba[i + 2] / 8 + 1;
  const co = (rgba[i] - 128) / scale;
  const cg = (rgba[i + 1] - 128) / scale;
  const y = rgba[i + 3];
  rgba[i] = clampByte(y + co - cg);
  rgba[i + 1] = clampByte(y + cg);
  rgba[i + 2] = clampByte(y - co - cg);
  rgba[i + 3] = 255;
}

/**
 * Decode one BC texture plane into RGBA8. With `target` the pixels are written
 * in place; a 'bc4-alpha' plane then only touches the alpha channel.
 */
export function decodeTexture(
  texture: DecodeTarget,
  blocks: Uint8Array,
  width: number,
  height: number,
  target?: Uint8Array,
): Uint8Array {
  const { blocksX, blocksY } = blockCounts(width, height);
  const size = bytesPerBlock(texture === 'bc4-luma' ? 'bc4-alpha' : texture);
  const expected = blocksX * blocksY * size;
  if (blocks.length !== expected) {
    throw new Error(`HAP ${texture} plane has ${blocks.length} bytes, a ${width}x${height} frame has ${expected}: wrong width or height?`);
  }
  const out = target ?? new Uint8Array(width * height * 4);
  if (out.length !== width * height * 4) throw new Error('HAP decode target has the wrong size');

  for (let by = 0; by < blocksY; by++) {
    for (let bx = 0; bx < blocksX; bx++) {
      const offset = (by * blocksX + bx) * size;

      if (texture === 'bc4-alpha' || texture === 'bc4-luma') {
        buildChannelBlock(blocks, offset);
        for (let py = 0; py < 4 && by * 4 + py < height; py++) {
          for (let px = 0; px < 4 && bx * 4 + px < width; px++) {
            const value = alphaPalette[alphaIndices[py * 4 + px]];
            const i = ((by * 4 + py) * width + bx * 4 + px) * 4;
            if (texture === 'bc4-alpha') {
              out[i + 3] = value;
            } else {
              out[i] = value;
              out[i + 1] = value;
              out[i + 2] = value;
              out[i + 3] = 255;
            }
          }
        }
        continue;
      }

      const hasChannelBlock = texture !== 'bc1';
      const colorOffset = hasChannelBlock ? offset + 8 : offset;
      if (hasChannelBlock) buildChannelBlock(blocks, offset);
      const c0 = blocks[colorOffset] | (blocks[colorOffset + 1] << 8);
      const c1 = blocks[colorOffset + 2] | (blocks[colorOffset + 3] << 8);
      buildColorPalette(c0, c1, hasChannelBlock);

      for (let py = 0; py < 4 && by * 4 + py < height; py++) {
        const rowBits = blocks[colorOffset + 4 + py];
        for (let px = 0; px < 4 && bx * 4 + px < width; px++) {
          const index = (rowBits >>> (px * 2)) & 0x3;
          const i = ((by * 4 + py) * width + bx * 4 + px) * 4;
          out[i] = colorPalette[index * 4];
          out[i + 1] = colorPalette[index * 4 + 1];
          out[i + 2] = colorPalette[index * 4 + 2];
          if (texture === 'bc1') {
            out[i + 3] = 255;
          } else {
            out[i + 3] = alphaPalette[alphaIndices[py * 4 + px]];
            if (texture === 'ycocg-bc3') scaledYCoCgToRgb(out, i);
          }
        }
      }
    }
  }
  return out;
}
