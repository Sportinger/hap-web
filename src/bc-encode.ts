// CPU BC1/BC3/BC4 block compression and the scaled YCoCg transform of HAP Q.
// Range fit with a 1/16 inset, the quality tier of realtime HAP encoders.
// All decisions use integer arithmetic so the WebGPU kernel (gpu-shader.ts)
// produces byte-identical output.

import type { HapTexture } from './formats.js';
import { blockCounts, bytesPerBlock } from './formats.js';

export type RgbaPixels = Uint8Array | Uint8ClampedArray;

/** floor(x + 0.5): identical rounding in JavaScript and WGSL (WGSL round() is half-to-even). */
function roundHalfUp(value: number): number {
  return Math.floor(value + 0.5);
}

function clampByte(value: number): number {
  return value < 0 ? 0 : value > 255 ? 255 : value;
}

function pack565(r: number, g: number, b: number): number {
  const r5 = Math.min(31, roundHalfUp((r * 31) / 255));
  const g6 = Math.min(63, roundHalfUp((g * 63) / 255));
  const b5 = Math.min(31, roundHalfUp((b * 31) / 255));
  return (r5 << 11) | (g6 << 5) | b5;
}

function expand565(c: number, out: Int32Array, offset: number): void {
  const r5 = (c >>> 11) & 0x1f;
  const g6 = (c >>> 5) & 0x3f;
  const b5 = c & 0x1f;
  out[offset] = (r5 << 3) | (r5 >>> 2);
  out[offset + 1] = (g6 << 2) | (g6 >>> 4);
  out[offset + 2] = (b5 << 3) | (b5 >>> 2);
}

const block = new Uint8Array(64);
const endpoints = new Int32Array(6);
// Palette entries times 3, so every candidate is an integer.
const palette3 = new Int32Array(12);

/** Gather one 4x4 block; reads past the edge repeat the border pixel. */
function gatherBlock(rgba: RgbaPixels, width: number, height: number, blockX: number, blockY: number): void {
  for (let py = 0; py < 4; py++) {
    const sy = Math.min(height - 1, blockY * 4 + py);
    for (let px = 0; px < 4; px++) {
      const sx = Math.min(width - 1, blockX * 4 + px);
      const src = (sy * width + sx) * 4;
      const dst = (py * 4 + px) * 4;
      block[dst] = rgba[src];
      block[dst + 1] = rgba[src + 1];
      block[dst + 2] = rgba[src + 2];
      block[dst + 3] = rgba[src + 3];
    }
  }
}

/** One BC1 color block (8 bytes), always in four-color mode. */
function writeColorBlock(out: Uint8Array, offset: number): void {
  let minR = 255; let minG = 255; let minB = 255;
  let maxR = 0; let maxG = 0; let maxB = 0;
  for (let i = 0; i < 64; i += 4) {
    const r = block[i]; const g = block[i + 1]; const b = block[i + 2];
    if (r < minR) minR = r; if (r > maxR) maxR = r;
    if (g < minG) minG = g; if (g > maxG) maxG = g;
    if (b < minB) minB = b; if (b > maxB) maxB = b;
  }
  const insetR = (maxR - minR) >>> 4;
  const insetG = (maxG - minG) >>> 4;
  const insetB = (maxB - minB) >>> 4;

  let c0 = pack565(maxR - insetR, maxG - insetG, maxB - insetB);
  let c1 = pack565(minR + insetR, minG + insetG, minB + insetB);
  if (c0 < c1) {
    const swap = c0; c0 = c1; c1 = swap;
  }
  out[offset] = c0 & 0xff;
  out[offset + 1] = c0 >>> 8;
  out[offset + 2] = c1 & 0xff;
  out[offset + 3] = c1 >>> 8;
  if (c0 === c1) {
    out.fill(0, offset + 4, offset + 8);
    return;
  }

  expand565(c0, endpoints, 0);
  expand565(c1, endpoints, 3);
  for (let ch = 0; ch < 3; ch++) {
    const p0 = endpoints[ch];
    const p1 = endpoints[3 + ch];
    palette3[ch] = 3 * p0;
    palette3[3 + ch] = 3 * p1;
    palette3[6 + ch] = 2 * p0 + p1;
    palette3[9 + ch] = p0 + 2 * p1;
  }

  for (let row = 0; row < 4; row++) {
    let bits = 0;
    for (let col = 0; col < 4; col++) {
      const i = (row * 4 + col) * 4;
      const r = 3 * block[i]; const g = 3 * block[i + 1]; const b = 3 * block[i + 2];
      let best = 0;
      let bestDist = Infinity;
      for (let p = 0; p < 4; p++) {
        const dr = r - palette3[p * 3];
        const dg = g - palette3[p * 3 + 1];
        const db = b - palette3[p * 3 + 2];
        const dist = dr * dr + dg * dg + db * db;
        if (dist < bestDist) {
          bestDist = dist;
          best = p;
        }
      }
      bits |= best << (col * 2);
    }
    out[offset + 4 + row] = bits;
  }
}

/** One BC4-style single-channel block (8 bytes), eight-value ramp. */
function writeChannelBlock(channel: number, out: Uint8Array, offset: number): void {
  let min = 255;
  let max = 0;
  for (let i = channel; i < 64; i += 4) {
    if (block[i] < min) min = block[i];
    if (block[i] > max) max = block[i];
  }
  out[offset] = max;
  out[offset + 1] = min;
  if (max === min) {
    out.fill(0, offset + 2, offset + 8);
    return;
  }
  let bitBuffer = 0;
  let bitCount = 0;
  let write = offset + 2;
  for (let i = 0; i < 16; i++) {
    // Compare in sevenths: candidate p is ((8 - p) * max + (p - 1) * min) / 7.
    const value7 = 7 * block[i * 4 + channel];
    let best = 0;
    let bestDist = Math.abs(value7 - 7 * max);
    const d1 = Math.abs(value7 - 7 * min);
    if (d1 < bestDist) { bestDist = d1; best = 1; }
    for (let p = 2; p < 8; p++) {
      const d = Math.abs(value7 - ((8 - p) * max + (p - 1) * min));
      if (d < bestDist) { bestDist = d; best = p; }
    }
    bitBuffer |= best << bitCount;
    bitCount += 3;
    while (bitCount >= 8) {
      out[write++] = bitBuffer & 0xff;
      bitBuffer >>>= 8;
      bitCount -= 8;
    }
  }
}

/**
 * Turn the gathered block into scaled YCoCg in place:
 * R = Co * scale + 128, G = Cg * scale + 128, B = (scale - 1) * 8, A = Y.
 * BC3 then keeps Y in its precise alpha ramp (the HAP Q layout).
 */
function blockToScaledYCoCg(): void {
  let maxAbs = 0;
  for (let i = 0; i < 64; i += 4) {
    const r = block[i]; const g = block[i + 1]; const b = block[i + 2];
    const co = Math.abs((r - b) * 0.5);
    const cg = Math.abs((2 * g - r - b) * 0.25);
    if (co > maxAbs) maxAbs = co;
    if (cg > maxAbs) maxAbs = cg;
  }
  const scale = maxAbs < 32 ? 4 : maxAbs < 64 ? 2 : 1;
  const scaleByte = (scale - 1) * 8;
  for (let i = 0; i < 64; i += 4) {
    const r = block[i]; const g = block[i + 1]; const b = block[i + 2];
    const y = r * 0.25 + g * 0.5 + b * 0.25;
    const co = (r - b) * 0.5;
    const cg = (2 * g - r - b) * 0.25;
    block[i] = clampByte(roundHalfUp(co * scale + 128));
    block[i + 1] = clampByte(roundHalfUp(cg * scale + 128));
    block[i + 2] = scaleByte;
    block[i + 3] = clampByte(roundHalfUp(y));
  }
}

/**
 * Compress RGBA8 pixels into one BC texture plane of a HAP frame.
 * Returns the blocks in row-major order.
 */
export function encodeTexture(texture: HapTexture, rgba: RgbaPixels, width: number, height: number): Uint8Array {
  if (width <= 0 || height <= 0) throw new Error(`HAP encode needs positive dimensions, got ${width}x${height}`);
  if (rgba.length < width * height * 4) {
    throw new Error(`HAP encode got ${rgba.length} bytes, ${width}x${height} RGBA needs ${width * height * 4}`);
  }
  const { blocksX, blocksY } = blockCounts(width, height);
  const size = bytesPerBlock(texture);
  const out = new Uint8Array(blocksX * blocksY * size);
  for (let by = 0; by < blocksY; by++) {
    for (let bx = 0; bx < blocksX; bx++) {
      gatherBlock(rgba, width, height, bx, by);
      const offset = (by * blocksX + bx) * size;
      switch (texture) {
        case 'bc1':
          writeColorBlock(out, offset);
          break;
        case 'bc3':
          writeChannelBlock(3, out, offset);
          writeColorBlock(out, offset + 8);
          break;
        case 'ycocg-bc3':
          blockToScaledYCoCg();
          writeChannelBlock(3, out, offset);
          writeColorBlock(out, offset + 8);
          break;
        case 'bc4-alpha':
          writeChannelBlock(3, out, offset);
          break;
      }
    }
  }
  return out;
}
