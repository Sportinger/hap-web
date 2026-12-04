// HAP frame bitstream: parsing and building one video sample.
// A frame is one top-level section: a texture section, or a multiple-images
// section (HAP Q Alpha) with one texture section per plane. Texture payloads
// are raw BC blocks, optionally Snappy-compressed and optionally split into
// chunks so players can decode one frame on several threads.
// Reference: Vidvox HAP specification, https://github.com/Vidvox/hap

import type { HapTexture } from './formats.js';
import { snappyCompress, snappyUncompress, snappyUncompressedLength } from './snappy.js';

// Low nibble of a texture section type.
const FORMAT_NIBBLE: Record<HapTexture, number> = {
  'bc1': 0xb,
  'bc3': 0xe,
  'ycocg-bc3': 0xf,
  'bc4-alpha': 0x1,
};

// High nibble of a texture section type.
const COMPRESSOR_NONE = 0xa;
const COMPRESSOR_SNAPPY = 0xb;
const COMPRESSOR_CHUNKED = 0xc;

const SECTION_DECODE_INSTRUCTIONS = 0x01;
const SECTION_CHUNK_COMPRESSORS = 0x02;
const SECTION_CHUNK_SIZES = 0x03;
const SECTION_CHUNK_OFFSETS = 0x04;
const SECTION_MULTIPLE_IMAGES = 0x0d;

const CHUNK_NONE = 0x0a;
const CHUNK_SNAPPY = 0x0b;

const MAX_CHUNKS = 64;
const MIN_CHUNK_BYTES = 65536;
// A 16384 x 16384 BC3 plane. Larger announced sizes come from corrupt data and
// must fail before anything that big is allocated.
const MAX_TEXTURE_BYTES = 4096 * 4096 * 16;

function checkTextureBytes(bytes: number): number {
  if (bytes > MAX_TEXTURE_BYTES) throw new Error(`HAP frame: a texture of ${bytes} bytes is larger than HAP allows (corrupt frame?)`);
  return bytes;
}

function textureFromNibble(nibble: number): HapTexture | undefined {
  return (Object.keys(FORMAT_NIBBLE) as HapTexture[]).find((name) => FORMAT_NIBBLE[name] === nibble);
}

/** One texture plane of a HAP frame: which BC format, and its blocks. */
export interface HapFrameTexture {
  texture: HapTexture;
  /** Raw BC blocks, row-major. From parseHapFrame this is a view into the sample when the frame was stored without Snappy. */
  data: Uint8Array;
}

interface Section {
  type: number;
  start: number;
  end: number;
}

function readU32(data: Uint8Array, offset: number): number {
  return (data[offset] | (data[offset + 1] << 8) | (data[offset + 2] << 16) | (data[offset + 3] << 24)) >>> 0;
}

function readSection(frame: Uint8Array, offset: number, limit: number): Section {
  if (offset + 4 > limit) throw new Error('HAP frame: truncated section header');
  let size = frame[offset] | (frame[offset + 1] << 8) | (frame[offset + 2] << 16);
  const type = frame[offset + 3];
  let headerSize = 4;
  if (size === 0) {
    if (offset + 8 > limit) throw new Error('HAP frame: truncated section header');
    size = readU32(frame, offset + 4);
    headerSize = 8;
  }
  const start = offset + headerSize;
  const end = start + size;
  if (end > limit) throw new Error(`HAP frame: section ends at ${end}, data ends at ${limit}`);
  return { type, start, end };
}

interface ChunkTables {
  compressors: Uint8Array;
  sizes: Uint8Array;
  offsets: Uint8Array | null;
  dataStart: number;
}

function readChunkTables(frame: Uint8Array, section: Section): ChunkTables {
  const instructions = readSection(frame, section.start, section.end);
  if (instructions.type !== SECTION_DECODE_INSTRUCTIONS) {
    throw new Error(`HAP frame: expected decode instructions, got section 0x${instructions.type.toString(16)}`);
  }
  let compressors: Uint8Array | null = null;
  let sizes: Uint8Array | null = null;
  let offsets: Uint8Array | null = null;
  let cursor = instructions.start;
  while (cursor < instructions.end) {
    const sub = readSection(frame, cursor, instructions.end);
    if (sub.type === SECTION_CHUNK_COMPRESSORS) compressors = frame.subarray(sub.start, sub.end);
    else if (sub.type === SECTION_CHUNK_SIZES) sizes = frame.subarray(sub.start, sub.end);
    else if (sub.type === SECTION_CHUNK_OFFSETS) offsets = frame.subarray(sub.start, sub.end);
    cursor = sub.end;
  }
  if (!compressors || !sizes) throw new Error('HAP frame: chunked texture without compressor or size table');
  if (sizes.length !== compressors.length * 4) throw new Error('HAP frame: chunk size table has the wrong length');
  if (offsets && offsets.length !== compressors.length * 4) {
    throw new Error('HAP frame: chunk offset table has the wrong length');
  }
  return { compressors, sizes, offsets, dataStart: instructions.end };
}

function decodeChunked(frame: Uint8Array, section: Section): Uint8Array {
  const { compressors, sizes, offsets, dataStart } = readChunkTables(frame, section);
  const stored: Uint8Array[] = [];
  let total = 0;
  let running = 0;
  for (let i = 0; i < compressors.length; i++) {
    const size = readU32(sizes, i * 4);
    const start = dataStart + (offsets ? readU32(offsets, i * 4) : running);
    if (start + size > section.end) throw new Error('HAP frame: chunk runs past its section');
    const bytes = frame.subarray(start, start + size);
    if (compressors[i] === CHUNK_SNAPPY) total += snappyUncompressedLength(bytes);
    else if (compressors[i] === CHUNK_NONE) total += bytes.length;
    else throw new Error(`HAP frame: unknown chunk compressor 0x${compressors[i].toString(16)}`);
    stored.push(bytes);
    running += size;
    checkTextureBytes(total);
  }
  const out = new Uint8Array(total);
  let write = 0;
  for (let i = 0; i < stored.length; i++) {
    if (compressors[i] === CHUNK_SNAPPY) {
      const length = snappyUncompressedLength(stored[i]);
      snappyUncompress(stored[i], out.subarray(write, write + length));
      write += length;
    } else {
      out.set(stored[i], write);
      write += stored[i].length;
    }
  }
  return out;
}

function decodeTextureSection(frame: Uint8Array, section: Section): HapFrameTexture {
  const compressor = section.type >>> 4;
  const texture = textureFromNibble(section.type & 0xf);
  if (!texture) {
    throw new Error(`HAP frame: unsupported texture format 0x${(section.type & 0xf).toString(16)} (HAP R / BC7 is not supported)`);
  }
  let data: Uint8Array;
  if (compressor === COMPRESSOR_NONE) data = frame.subarray(section.start, section.end);
  else if (compressor === COMPRESSOR_SNAPPY) {
    const stored = frame.subarray(section.start, section.end);
    checkTextureBytes(snappyUncompressedLength(stored));
    data = snappyUncompress(stored);
  }
  else if (compressor === COMPRESSOR_CHUNKED) data = decodeChunked(frame, section);
  else throw new Error(`HAP frame: unknown compressor 0x${compressor.toString(16)}`);
  return { texture, data };
}

/** Parse one HAP sample into its texture planes (Snappy is undone, BC blocks stay compressed). */
export function parseHapFrame(frame: Uint8Array): HapFrameTexture[] {
  const top = readSection(frame, 0, frame.length);
  if (top.type !== SECTION_MULTIPLE_IMAGES) return [decodeTextureSection(frame, top)];
  const textures: HapFrameTexture[] = [];
  let cursor = top.start;
  while (cursor < top.end) {
    const inner = readSection(frame, cursor, top.end);
    textures.push(decodeTextureSection(frame, inner));
    cursor = inner.end;
  }
  if (textures.length === 0) throw new Error('HAP frame: empty multiple-images section');
  return textures;
}

function headerBytes(size: number): number {
  return size < 0xffffff ? 4 : 8;
}

function writeHeader(out: Uint8Array, offset: number, size: number, type: number): number {
  if (size < 0xffffff) {
    out[offset] = size & 0xff;
    out[offset + 1] = (size >>> 8) & 0xff;
    out[offset + 2] = (size >>> 16) & 0xff;
    out[offset + 3] = type;
    return offset + 4;
  }
  out.fill(0, offset, offset + 3);
  out[offset + 3] = type;
  out[offset + 4] = size & 0xff;
  out[offset + 5] = (size >>> 8) & 0xff;
  out[offset + 6] = (size >>> 16) & 0xff;
  out[offset + 7] = (size >>> 24) & 0xff;
  return offset + 8;
}

function buildTextureSection(texture: HapTexture, data: Uint8Array, requestedChunks: number): Uint8Array {
  const chunkCount = Math.min(MAX_CHUNKS, requestedChunks, Math.max(1, Math.floor(data.length / MIN_CHUNK_BYTES)));
  const formatNibble = FORMAT_NIBBLE[texture];

  if (chunkCount <= 1) {
    const compressed = snappyCompress(data);
    const useSnappy = compressed.length < data.length;
    const payload = useSnappy ? compressed : data;
    const out = new Uint8Array(headerBytes(payload.length) + payload.length);
    const start = writeHeader(out, 0, payload.length, ((useSnappy ? COMPRESSOR_SNAPPY : COMPRESSOR_NONE) << 4) | formatNibble);
    out.set(payload, start);
    return out;
  }

  const chunkSize = Math.ceil(data.length / chunkCount);
  const chunks: { bytes: Uint8Array; compressor: number }[] = [];
  for (let start = 0; start < data.length; start += chunkSize) {
    const raw = data.subarray(start, Math.min(data.length, start + chunkSize));
    const compressed = snappyCompress(raw);
    chunks.push(compressed.length < raw.length
      ? { bytes: compressed, compressor: CHUNK_SNAPPY }
      : { bytes: raw, compressor: CHUNK_NONE });
  }
  const count = chunks.length;
  const instructionsSize = headerBytes(count) + count + headerBytes(count * 4) + count * 4;
  const chunkBytes = chunks.reduce((sum, chunk) => sum + chunk.bytes.length, 0);
  const topSize = headerBytes(instructionsSize) + instructionsSize + chunkBytes;

  const out = new Uint8Array(headerBytes(topSize) + topSize);
  let cursor = writeHeader(out, 0, topSize, (COMPRESSOR_CHUNKED << 4) | formatNibble);
  cursor = writeHeader(out, cursor, instructionsSize, SECTION_DECODE_INSTRUCTIONS);
  cursor = writeHeader(out, cursor, count, SECTION_CHUNK_COMPRESSORS);
  for (const chunk of chunks) out[cursor++] = chunk.compressor;
  cursor = writeHeader(out, cursor, count * 4, SECTION_CHUNK_SIZES);
  for (const chunk of chunks) {
    const size = chunk.bytes.length;
    out[cursor++] = size & 0xff;
    out[cursor++] = (size >>> 8) & 0xff;
    out[cursor++] = (size >>> 16) & 0xff;
    out[cursor++] = (size >>> 24) & 0xff;
  }
  for (const chunk of chunks) {
    out.set(chunk.bytes, cursor);
    cursor += chunk.bytes.length;
  }
  return out;
}

/** Options of buildHapFrame(). */
export interface BuildHapFrameOptions {
  /**
   * Chunks per texture plane. Above 1, players can decode one frame on several
   * threads. Limited to 64 and to one chunk per 64 KiB of texture data.
   */
  chunks?: number;
}

/** Build one HAP sample from BC texture planes (two planes produce a HAP Q Alpha frame). */
export function buildHapFrame(textures: HapFrameTexture[], options: BuildHapFrameOptions = {}): Uint8Array {
  if (textures.length === 0) throw new Error('HAP frame needs at least one texture plane');
  const chunks = Math.max(1, Math.floor(options.chunks ?? 1));
  const sections = textures.map((plane) => buildTextureSection(plane.texture, plane.data, chunks));
  if (sections.length === 1) return sections[0];

  const innerSize = sections.reduce((sum, section) => sum + section.length, 0);
  const out = new Uint8Array(headerBytes(innerSize) + innerSize);
  let cursor = writeHeader(out, 0, innerSize, SECTION_MULTIPLE_IMAGES);
  for (const section of sections) {
    out.set(section, cursor);
    cursor += section.length;
  }
  return out;
}
