// Synchronous CPU encode and decode of single HAP frames. Works in browsers,
// workers and Node. HapEncoder and HapDecoder build on these.

import { decodeTexture } from './bc-decode.js';
import { encodeTexture, type RgbaPixels } from './bc-encode.js';
import {
  assertDimensions,
  autoChunkCount,
  hapHasAlpha,
  hapTextures,
  type HapFormat,
  type HapTexture,
} from './formats.js';
import { buildHapFrame, parseHapFrame, type HapFrameTexture } from './frame.js';

/** Options of encodeHapFrame(). */
export interface EncodeHapFrameOptions {
  /** Chunks per texture plane, or 'auto' (about 1 MiB each). Default 'auto'. */
  chunks?: number | 'auto';
}

export function resolveChunks(chunks: number | 'auto' | undefined, textureBytes: number): number {
  if (chunks === undefined || chunks === 'auto') return autoChunkCount(textureBytes);
  if (!Number.isFinite(chunks) || chunks < 1) throw new Error(`HAP chunks must be 'auto' or at least 1, got ${chunks}`);
  return Math.floor(chunks);
}

/** Encode one RGBA8 picture (straight alpha) into a HAP sample. */
export function encodeHapFrame(
  rgba: RgbaPixels,
  width: number,
  height: number,
  format: HapFormat,
  options: EncodeHapFrameOptions = {},
): Uint8Array {
  assertDimensions(width, height);
  const planes: HapFrameTexture[] = hapTextures(format).map((texture) => ({
    texture,
    data: encodeTexture(texture, rgba, width, height),
  }));
  return buildHapFrame(planes, { chunks: resolveChunks(options.chunks, planes[0].data.length) });
}

/** HAP flavor implied by the texture planes of a parsed frame. */
export function formatFromTextures(textures: readonly HapTexture[]): HapFormat {
  const key = textures.join('+');
  switch (key) {
    case 'bc1': return 'hap';
    case 'bc3': return 'hap-alpha';
    case 'ycocg-bc3': return 'hap-q';
    case 'ycocg-bc3+bc4-alpha': return 'hap-q-alpha';
    case 'bc4-alpha': return 'hap-alpha-only';
    default: throw new Error(`HAP frame has an unknown plane layout: ${key}`);
  }
}

/** One decoded frame. */
export interface DecodedHapFrame {
  /** RGBA8, straight alpha, width * height * 4 bytes. */
  rgba: Uint8Array;
  width: number;
  height: number;
  format: HapFormat;
  hasAlpha: boolean;
}

/**
 * Decode one HAP sample to RGBA8. HAP Alpha-Only frames come out as opaque gray
 * (the matte), like FFmpeg's gray output.
 */
export function decodeHapFrame(
  sample: Uint8Array,
  width: number,
  height: number,
  target?: Uint8Array,
): DecodedHapFrame {
  assertDimensions(width, height);
  const planes = parseHapFrame(sample);
  const format = formatFromTextures(planes.map((plane) => plane.texture));
  const rgba = target ?? new Uint8Array(width * height * 4);
  for (const plane of planes) {
    const as = format === 'hap-alpha-only' ? 'bc4-luma' : plane.texture;
    decodeTexture(as, plane.data, width, height, rgba);
  }
  return { rgba, width, height, format, hasAlpha: hapHasAlpha(format) };
}
