// Cross-check against FFmpeg's independent HAP implementation (skipped without ffmpeg).
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { decodeHapFrame } from '../src/codec.js';
import { HapEncoder } from '../src/encoder.js';
import { HAP_FORMATS, hapHasAlpha, type HapFormat } from '../src/formats.js';
import { HapMovReader } from '../src/mov-reader.js';
import { hasTool, psnr, run, synthFrame } from './helpers.js';

const haveFfmpeg = hasTool('ffmpeg') && hasTool('ffprobe');
const dir = mkdtempSync(join(tmpdir(), 'hap-web-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function ffmpegFrames(movie: string, width: number, height: number): Uint8Array[] {
  const raw = join(dir, 'decoded.raw');
  run('ffmpeg', ['-v', 'error', '-y', '-i', movie, '-map', '0:v', '-f', 'rawvideo', '-pix_fmt', 'rgba', raw]);
  const bytes = new Uint8Array(readFileSync(raw));
  const size = width * height * 4;
  return Array.from({ length: bytes.length / size }, (_, i) => bytes.subarray(i * size, (i + 1) * size));
}

async function encodeMovie(format: HapFormat, width: number, height: number, frames: number, chunks: number | 'auto', audio = false): Promise<string> {
  const encoder = await HapEncoder.create({ format, width, height, fps: 25, chunks });
  for (let i = 0; i < frames; i++) await encoder.addFrame({ data: synthFrame(width, height, i, frames), width, height });
  if (audio) {
    const samples = new Int16Array(48000 * 2 * frames / 25);
    for (let i = 0; i < samples.length; i++) samples[i] = Math.round(Math.sin(i / 20) * 12000);
    encoder.setAudio({ samples, sampleRate: 48000, channels: 2 });
  }
  const path = join(dir, `${format}-${chunks}.mov`);
  writeFileSync(path, new Uint8Array(await (await encoder.finish()).arrayBuffer()));
  return path;
}

describe.skipIf(!haveFfmpeg)('FFmpeg reads our movies', () => {
  const cases = HAP_FORMATS.flatMap((format) => [[format, 192, 108, 1], [format, 1024, 576, 4]] as const);

  it.each(cases)('%s %ix%i, %i chunk(s)', async (format, width, height, chunks) => {
    const frames = 4;
    const path = await encodeMovie(format, width, height, frames, chunks);
    const stream = JSON.parse(run('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', path])).streams[0];
    expect(stream).toMatchObject({ codec_name: 'hap', width, height });

    const theirs = ffmpegFrames(path, width, height);
    expect(theirs).toHaveLength(frames);
    const reader = await HapMovReader.open(new Uint8Array(readFileSync(path)));
    for (let i = 0; i < frames; i++) {
      const ours = decodeHapFrame(await reader.readFrame(i), width, height).rgba;
      expect(psnr(ours, theirs[i])).toBeGreaterThanOrEqual(45);
      if (hapHasAlpha(format)) expect(psnr(ours, theirs[i], [3])).toBeGreaterThanOrEqual(45);
      if (format !== 'hap-alpha-only') expect(psnr(synthFrame(width, height, i, frames), theirs[i])).toBeGreaterThanOrEqual(28);
    }
  });

  it('keeps PCM audio intact', async () => {
    const path = await encodeMovie('hap', 192, 108, 5, 1, true);
    const pcm = join(dir, 'audio.raw');
    run('ffmpeg', ['-v', 'error', '-y', '-i', path, '-map', '0:a', '-f', 's16le', pcm]);
    const decoded = new Int16Array(new Uint8Array(readFileSync(pcm)).buffer);
    expect(decoded.length).toBe(48000 * 2 * 5 / 25);
    for (let i = 0; i < decoded.length; i++) {
      if (decoded[i] !== Math.round(Math.sin(i / 20) * 12000)) throw new Error(`audio differs at sample ${i}`);
    }
  });
});

describe.skipIf(!haveFfmpeg)('we read FFmpeg movies', () => {
  const W = 640;
  const H = 360;
  const FRAMES = 4;
  const cases = [
    ['hap', 'hap', ['-compressor', 'snappy', '-chunks', '1']],
    ['hap', 'hap', ['-compressor', 'none']],
    ['hap_alpha', 'hap-alpha', ['-chunks', '4']],
    ['hap_q', 'hap-q', ['-chunks', '3']],
  ] as const;

  it.each(cases)('%s %j', async (ffFormat, format, extra) => {
    const src = join(dir, 'source.raw');
    writeFileSync(src, Buffer.concat(Array.from({ length: FRAMES }, (_, i) => synthFrame(W, H, i, FRAMES))));
    const movie = join(dir, `ff-${ffFormat}-${extra.join('')}.mov`);
    run('ffmpeg', ['-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${W}x${H}`, '-r', '25', '-i', src,
      '-c:v', 'hap', '-format', ffFormat, ...extra, movie]);

    const reader = await HapMovReader.open(new Uint8Array(readFileSync(movie)));
    expect(reader.info).toMatchObject({ format, width: W, height: H, frameCount: FRAMES });
    expect(reader.info.fps).toBeCloseTo(25, 6);
    const theirs = ffmpegFrames(movie, W, H);
    for (let i = 0; i < FRAMES; i++) {
      const ours = decodeHapFrame(await reader.readFrame(i), W, H).rgba;
      expect(psnr(ours, theirs[i])).toBeGreaterThanOrEqual(45);
      if (format === 'hap-alpha') expect(psnr(ours, theirs[i], [3])).toBeGreaterThanOrEqual(45);
    }
  });
});
