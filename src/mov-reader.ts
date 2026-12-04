// Minimal QuickTime / MP4 reader for HAP movies. Reads only the moov atom and
// the requested samples, so large files on disk or behind a Blob stay cheap.
// Fragmented MP4 (moof) and edit lists are not supported.

import { hapFormatFromFourCC, hapHasAlpha, type HapFormat } from './formats.js';

type ReadRange = (start: number, end: number) => Promise<Uint8Array>;

/** What HapMovReader.open() reads from. A Blob or File is read in ranges, not as a whole. */
export type HapMovSource = Blob | ArrayBuffer | ArrayBufferView;

/** The first sound track of a movie as stored. The reader lists it and does not decode it. */
export interface HapMovAudioInfo {
  fourCC: string;
  sampleRate: number;
  channels: number;
}

/** What HapMovReader knows about a movie after open(). */
export interface HapMovInfo {
  format: HapFormat;
  /** Sample-description FourCC as stored, e.g. 'Hap1'. */
  fourCC: string;
  width: number;
  height: number;
  frameCount: number;
  /** Average frames per second. */
  fps: number;
  /** Seconds. */
  duration: number;
  hasAlpha: boolean;
  /** First sound track, if any (the reader does not decode audio). */
  audio: HapMovAudioInfo | null;
}

interface Atom {
  type: string;
  /** Payload start and end, relative to the buffer it was read from. */
  start: number;
  end: number;
}

function fourCCAt(data: Uint8Array, offset: number): string {
  return String.fromCharCode(data[offset], data[offset + 1], data[offset + 2], data[offset + 3]);
}

function makeReader(source: HapMovSource): { read: ReadRange; size: number } {
  if (typeof Blob !== 'undefined' && source instanceof Blob) {
    return {
      size: source.size,
      read: async (start, end) => new Uint8Array(await source.slice(start, end).arrayBuffer()),
    };
  }
  const bytes = source instanceof ArrayBuffer
    ? new Uint8Array(source)
    : new Uint8Array((source as ArrayBufferView).buffer, (source as ArrayBufferView).byteOffset, (source as ArrayBufferView).byteLength);
  return { size: bytes.length, read: async (start, end) => bytes.subarray(start, end) };
}

function childAtoms(data: Uint8Array, start: number, end: number): Atom[] {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const atoms: Atom[] = [];
  let offset = start;
  while (offset + 8 <= end) {
    let size = view.getUint32(offset);
    const type = fourCCAt(data, offset + 4);
    let header = 8;
    if (size === 1) {
      if (offset + 16 > end) break;
      size = view.getUint32(offset + 8) * 0x100000000 + view.getUint32(offset + 12);
      header = 16;
    } else if (size === 0) {
      size = end - offset;
    }
    if (size < header || offset + size > end) throw new Error(`MOV: atom '${type}' at ${offset} is malformed`);
    atoms.push({ type, start: offset + header, end: offset + size });
    offset += size;
  }
  return atoms;
}

function child(data: Uint8Array, parent: Atom, type: string): Atom | undefined {
  return childAtoms(data, parent.start, parent.end).find((atom) => atom.type === type);
}

function path(data: Uint8Array, parent: Atom, types: string[]): Atom | undefined {
  let current: Atom | undefined = parent;
  for (const type of types) {
    if (!current) return undefined;
    current = child(data, current, type);
  }
  return current;
}

interface TrackTables {
  handler: string;
  fourCC: string;
  timescale: number;
  entryWidth: number;
  entryHeight: number;
  /** Sound sample entry fields. */
  channels: number;
  sampleRate: number;
  stbl: Atom;
}

function readTrack(data: Uint8Array, trak: Atom): TrackTables | null {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const mdia = child(data, trak, 'mdia');
  const hdlr = mdia && child(data, mdia, 'hdlr');
  const mdhd = mdia && child(data, mdia, 'mdhd');
  const stbl = mdia && path(data, mdia, ['minf', 'stbl']);
  const stsd = stbl && child(data, stbl, 'stsd');
  if (!hdlr || !mdhd || !stbl || !stsd) return null;

  const handler = fourCCAt(data, hdlr.start + 8);
  const timescale = data[mdhd.start] === 1 ? view.getUint32(mdhd.start + 20) : view.getUint32(mdhd.start + 12);
  const entryCount = view.getUint32(stsd.start + 4);
  if (entryCount < 1) return null;
  const entry = stsd.start + 8;
  const fourCC = fourCCAt(data, entry + 4);
  // Visual sample entry: width and height follow 24 bytes of fixed fields.
  const entryWidth = handler === 'vide' ? view.getUint16(entry + 32) : 0;
  const entryHeight = handler === 'vide' ? view.getUint16(entry + 34) : 0;
  let channels = 0;
  let sampleRate = 0;
  if (handler === 'soun') {
    if (view.getUint16(entry + 16) === 2) {
      // Version 2 sound description: 64-bit float rate, 32-bit channel count.
      sampleRate = view.getFloat64(entry + 40);
      channels = view.getUint32(entry + 48);
    } else {
      // Version 0/1: channels, sample size, ..., 16.16 rate.
      channels = view.getUint16(entry + 24);
      sampleRate = (view.getUint32(entry + 32) >>> 16) || timescale;
    }
  }
  return { handler, fourCC, timescale, entryWidth, entryHeight, channels, sampleRate, stbl };
}

interface SampleTable {
  offsets: Float64Array;
  sizes: Uint32Array;
  /** Presentation start of each sample in timescale units, plus the end of the last one. */
  times: Float64Array;
}

// About 150 hours at 30 fps; more comes from a corrupt count.
const MAX_SAMPLES = 1 << 24;

function checkTable(atom: Atom, bytes: number, name: string): void {
  if (atom.start + bytes > atom.end) throw new Error(`MOV: the ${name} table is truncated`);
}

function readSampleTable(data: Uint8Array, stbl: Atom): SampleTable {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const stsz = child(data, stbl, 'stsz');
  const stsc = child(data, stbl, 'stsc');
  const stts = child(data, stbl, 'stts');
  const stco = child(data, stbl, 'stco');
  const co64 = child(data, stbl, 'co64');
  if (!stsz || !stsc || !stts || (!stco && !co64)) {
    throw new Error('MOV: video track has no sample table (fragmented MP4 is not supported)');
  }

  const constantSize = view.getUint32(stsz.start + 4);
  const count = view.getUint32(stsz.start + 8);
  if (count > MAX_SAMPLES) throw new Error(`MOV: the video track claims ${count} frames (corrupt file?)`);
  if (!constantSize) checkTable(stsz, 12 + count * 4, 'sample size');
  const sizes = new Uint32Array(count);
  for (let i = 0; i < count; i++) sizes[i] = constantSize || view.getUint32(stsz.start + 12 + i * 4);

  const chunkCount = view.getUint32((stco ?? co64)!.start + 4);
  checkTable((stco ?? co64)!, 8 + chunkCount * (stco ? 4 : 8), 'chunk offset');
  const chunkOffsets = new Float64Array(chunkCount);
  for (let i = 0; i < chunkCount; i++) {
    chunkOffsets[i] = stco
      ? view.getUint32(stco.start + 8 + i * 4)
      : view.getUint32(co64!.start + 8 + i * 8) * 0x100000000 + view.getUint32(co64!.start + 12 + i * 8);
  }

  const stscCount = view.getUint32(stsc.start + 4);
  checkTable(stsc, 8 + stscCount * 12, 'sample-to-chunk');
  const offsets = new Float64Array(count);
  let sample = 0;
  for (let e = 0; e < stscCount && sample < count; e++) {
    const firstChunk = view.getUint32(stsc.start + 8 + e * 12) - 1;
    const perChunk = view.getUint32(stsc.start + 12 + e * 12);
    const nextFirst = e + 1 < stscCount ? Math.min(chunkCount, view.getUint32(stsc.start + 8 + (e + 1) * 12) - 1) : chunkCount;
    for (let c = firstChunk; c < nextFirst && sample < count; c++) {
      let offset = chunkOffsets[c];
      for (let s = 0; s < perChunk && sample < count; s++) {
        offsets[sample] = offset;
        offset += sizes[sample];
        sample++;
      }
    }
  }
  if (sample !== count) throw new Error(`MOV: sample-to-chunk table covers ${sample} of ${count} samples`);

  const times = new Float64Array(count + 1);
  const sttsCount = view.getUint32(stts.start + 4);
  checkTable(stts, 8 + sttsCount * 8, 'time-to-sample');
  let t = 0;
  let index = 0;
  for (let e = 0; e < sttsCount; e++) {
    const n = view.getUint32(stts.start + 8 + e * 8);
    const delta = view.getUint32(stts.start + 12 + e * 8);
    for (let i = 0; i < n && index < count; i++) {
      times[index++] = t;
      t += delta;
    }
  }
  if (index !== count) throw new Error(`MOV: time-to-sample table covers ${index} of ${count} samples`);
  times[count] = t;
  return { offsets, sizes, times };
}

/** Reads frames of a HAP movie (.mov or .mp4). */
export class HapMovReader {
  readonly info: HapMovInfo;
  private readonly read: ReadRange;
  private readonly table: SampleTable;
  private readonly timescale: number;

  private constructor(info: HapMovInfo, read: ReadRange, table: SampleTable, timescale: number) {
    this.info = info;
    this.read = read;
    this.table = table;
    this.timescale = timescale;
  }

  static async open(source: HapMovSource): Promise<HapMovReader> {
    const { read, size } = makeReader(source);
    let moov: Uint8Array | null = null;
    let offset = 0;
    let sawFragments = false;
    while (offset + 8 <= size) {
      const head = await read(offset, Math.min(size, offset + 16));
      const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
      let atomSize = view.getUint32(0);
      const type = fourCCAt(head, 4);
      let header = 8;
      if (atomSize === 1) {
        atomSize = view.getUint32(8) * 0x100000000 + view.getUint32(12);
        header = 16;
      } else if (atomSize === 0) {
        atomSize = size - offset;
      }
      if (atomSize < header) throw new Error(`MOV: atom '${type}' at ${offset} is malformed`);
      if (type === 'moov') {
        moov = (await read(offset, offset + atomSize)).slice();
        break;
      }
      if (type === 'moof') sawFragments = true;
      offset += atomSize;
    }
    if (!moov) {
      throw new Error(sawFragments ? 'MOV: fragmented MP4 is not supported' : 'MOV: no moov atom, not a QuickTime or MP4 file');
    }

    try {
      return HapMovReader.fromMoov(moov, read);
    } catch (error) {
      // Reads past the end of an atom: the tables do not hold what their counts claim.
      if (error instanceof RangeError) throw new Error(`MOV: the file is truncated or corrupt (${error.message})`);
      throw error;
    }
  }

  private static fromMoov(moov: Uint8Array, read: ReadRange): HapMovReader {
    const root: Atom = { type: 'moov', start: 8, end: moov.length };
    if (new DataView(moov.buffer).getUint32(0) === 1) root.start = 16;
    const tracks = childAtoms(moov, root.start, root.end)
      .filter((atom) => atom.type === 'trak')
      .map((trak) => readTrack(moov, trak))
      .filter((track): track is TrackTables => track !== null);

    const videos = tracks.filter((track) => track.handler === 'vide');
    if (videos.length === 0) throw new Error('MOV: no video track');
    // The first HAP track wins; other video tracks (a proxy, a thumbnail) are ignored.
    const video = videos.find((track) => hapFormatFromFourCC(track.fourCC) !== undefined);
    const format = video && hapFormatFromFourCC(video.fourCC);
    if (!video || !format) throw new Error(`MOV: video codec '${videos[0].fourCC}' is not HAP`);
    const table = readSampleTable(moov, video.stbl);
    const frameCount = table.sizes.length;
    if (frameCount === 0) throw new Error('MOV: the video track has no frames');
    const duration = table.times[frameCount] / video.timescale;
    const sound = tracks.find((track) => track.handler === 'soun');

    const info: HapMovInfo = {
      format,
      fourCC: video.fourCC,
      width: video.entryWidth,
      height: video.entryHeight,
      frameCount,
      fps: duration > 0 ? frameCount / duration : 0,
      duration,
      hasAlpha: hapHasAlpha(format),
      audio: sound ? { fourCC: sound.fourCC, sampleRate: sound.sampleRate, channels: sound.channels } : null,
    };
    return new HapMovReader(info, read, table, video.timescale);
  }

  /** Start time of a frame in seconds. */
  frameTime(index: number): number {
    this.checkIndex(index);
    return this.table.times[index] / this.timescale;
  }

  /** Index of the frame on screen at `seconds` (clamped to the movie). */
  frameAt(seconds: number): number {
    const t = seconds * this.timescale;
    const times = this.table.times;
    let lo = 0;
    let hi = this.info.frameCount - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >>> 1;
      if (times[mid] <= t) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  /** Encoded HAP sample of one frame. */
  async readFrame(index: number): Promise<Uint8Array> {
    this.checkIndex(index);
    const start = this.table.offsets[index];
    return this.read(start, start + this.table.sizes[index]);
  }

  private checkIndex(index: number): void {
    if (!Number.isInteger(index) || index < 0 || index >= this.info.frameCount) {
      throw new RangeError(`HAP frame index ${index} is outside 0..${this.info.frameCount - 1}`);
    }
  }
}
