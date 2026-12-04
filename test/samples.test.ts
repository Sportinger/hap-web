// HAP files written by other encoders (FFmpeg's FATE suite, which includes
// movies from the Vidvox QuickTime codec), decoded here and by FFmpeg.
// Needs network access and ffmpeg, so it only runs with HAP_WEB_SAMPLES=1.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { decodeHapFrame } from '../src/codec.js';
import type { HapFormat } from '../src/formats.js';
import { HapMovReader } from '../src/mov-reader.js';
import { hasTool, psnr, run } from './helpers.js';

const SAMPLES: [string, HapFormat][] = [
  ['hap1.mov', 'hap'],
  ['hap5.mov', 'hap-alpha'],
  ['hapy.mov', 'hap-q'],
  ['hapy-12-chunks.mov', 'hap-q'],
  ['HAPQA_NoSnappy_127x1.mov', 'hap-q-alpha'],
  ['HAPQA_Snappy_1chunk_127x1.mov', 'hap-q-alpha'],
  ['HAPQA_Snappy_16chunk_127x1.mov', 'hap-q-alpha'],
  ['HapAlphaOnly_NoSnappy_128x72.mov', 'hap-alpha-only'],
  ['HapAlphaOnly_snappy1chunk_127x71.mov', 'hap-alpha-only'],
];

const enabled = process.env.HAP_WEB_SAMPLES === '1' && hasTool('ffmpeg');
const cache = join(tmpdir(), 'hap-web-samples');

describe.skipIf(!enabled)('movies from other encoders', () => {
  it.each(SAMPLES)('%s decodes like FFmpeg decodes it', async (name, format) => {
    mkdirSync(cache, { recursive: true });
    const path = join(cache, name);
    if (!existsSync(path)) {
      const response = await fetch(`https://fate-suite.ffmpeg.org/hap/${name}`);
      expect(response.ok, `download of ${name}: HTTP ${response.status}`).toBe(true);
      writeFileSync(path, new Uint8Array(await response.arrayBuffer()));
    }
    const reader = await HapMovReader.open(new Uint8Array(readFileSync(path)));
    const { width, height, frameCount } = reader.info;
    expect(reader.info.format).toBe(format);

    const raw = join(cache, 'decoded.raw');
    run('ffmpeg', ['-v', 'error', '-y', '-i', path, '-f', 'rawvideo', '-pix_fmt', 'rgba', raw]);
    const theirs = new Uint8Array(readFileSync(raw));
    const size = width * height * 4;
    expect(theirs.length).toBe(frameCount * size);
    for (let i = 0; i < frameCount; i++) {
      const ours = decodeHapFrame(await reader.readFrame(i), width, height).rgba;
      const channels = reader.info.hasAlpha ? [0, 1, 2, 3] : [0, 1, 2];
      expect(psnr(ours, theirs.subarray(i * size, (i + 1) * size), channels)).toBeGreaterThanOrEqual(45);
    }
  });
});
