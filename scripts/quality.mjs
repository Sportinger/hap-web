// Compares this encoder with FFmpeg's HAP encoder on the 24 Kodak test photos:
// PSNR against the original, both decoded by FFmpeg. Needs ffmpeg with HAP, the
// built library (npm run quality builds it) and network access for the photos,
// which are cached in the OS temp directory.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HapMovWriter, encodeHapFrame } from '../dist/index.js';

const cache = join(tmpdir(), 'hap-web-kodak');
mkdirSync(cache, { recursive: true });

function ffmpeg(args) {
  const result = spawnSync('ffmpeg', ['-v', 'error', '-y', ...args], { maxBuffer: 1 << 28 });
  if (result.status !== 0) throw new Error(`ffmpeg ${args.join(' ')}\n${result.stderr}`);
  return result.stdout;
}

function psnr(a, b) {
  let sum = 0;
  for (let i = 0; i < a.length; i += 4) {
    for (let c = 0; c < 3; c++) sum += (a[i + c] - b[i + c]) ** 2;
  }
  return 10 * Math.log10((255 * 255 * (a.length / 4) * 3) / sum);
}

const decode = (movie) => new Uint8Array(ffmpeg(['-i', movie, '-f', 'rawvideo', '-pix_fmt', 'rgba', '-']));

const totals = { hap: [0, 0], 'hap-q': [0, 0] };
const count = 24;
for (let n = 1; n <= count; n++) {
  const name = `kodim${String(n).padStart(2, '0')}`;
  const png = join(cache, `${name}.png`);
  if (!existsSync(png)) {
    const response = await fetch(`https://r0k.us/graphics/kodak/kodak/${name}.png`);
    if (!response.ok) throw new Error(`could not download ${name}.png: HTTP ${response.status}`);
    writeFileSync(png, new Uint8Array(await response.arrayBuffer()));
  }
  const probe = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', png], { encoding: 'utf8' });
  const [width, height] = probe.stdout.trim().split(',').map(Number);
  const raw = join(cache, `${name}.rgba`);
  ffmpeg(['-i', png, '-f', 'rawvideo', '-pix_fmt', 'rgba', raw]);
  const source = new Uint8Array(readFileSync(raw));

  const line = [name];
  for (const [format, ffFormat] of [['hap', 'hap'], ['hap-q', 'hap_q']]) {
    const writer = new HapMovWriter({ format, width, height, fps: 25 });
    writer.addFrame(encodeHapFrame(source, width, height, format));
    const ours = join(cache, 'ours.mov');
    writeFileSync(ours, new Uint8Array(await writer.finish().arrayBuffer()));
    const theirs = join(cache, 'theirs.mov');
    ffmpeg(['-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${width}x${height}`, '-i', raw, '-c:v', 'hap', '-format', ffFormat, theirs]);
    const a = psnr(source, decode(ours));
    const b = psnr(source, decode(theirs));
    totals[format][0] += a;
    totals[format][1] += b;
    line.push(`${format} ${a.toFixed(2)} dB (FFmpeg ${b.toFixed(2)})`);
  }
  console.log(line.join('  '));
}
for (const [format, [a, b]] of Object.entries(totals)) {
  console.log(`mean ${format}: hap-web ${(a / count).toFixed(2)} dB, FFmpeg ${(b / count).toFixed(2)} dB`);
}
