// Packs the library the way `npm publish` would, installs the tarball into an
// empty project and uses it like a consumer: ESM import, require(), the worker
// script, and a TypeScript program with no extra type packages.
// Run through `npm run test:package`, which builds first.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const work = mkdtempSync(join(tmpdir(), 'hap-web-pack-'));

// Under `npm publish --dry-run` the npm commands below would inherit the dry run and pack nothing.
const env = { ...process.env, npm_config_dry_run: 'false' };

function run(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', env });
  if (result.status !== 0) {
    console.error(`${command} ${args.join(' ')} failed:\n${result.stdout}${result.stderr}`);
    process.exit(1);
  }
  return result.stdout;
}

try {
  const packed = JSON.parse(run('npm', ['pack', '--json', '--pack-destination', work], root))[0];
  const stray = packed.files.map((file) => file.path).filter((path) => !/^(dist\/|README\.md$|LICENSE$|package\.json$)/.test(path));
  if (stray.length > 0) throw new Error(`the package contains files it should not: ${stray.join(', ')}`);

  writeFileSync(join(work, 'package.json'), JSON.stringify({ name: 'consumer', private: true, type: 'module' }));
  run('npm', ['install', '--no-audit', '--no-fund', join(work, packed.filename)], work);

  writeFileSync(join(work, 'esm.mjs'), `
    import { HapEncoder, HapMovReader, decodeHapFrame } from 'hap-web';
    const width = 64, height = 36;
    const pixels = new Uint8Array(width * height * 4).map((_, i) => (i * 7) & 255);
    const encoder = await HapEncoder.create({ format: 'hap-q-alpha', width, height, fps: 25 });
    await encoder.addFrame({ data: pixels, width, height });
    const reader = await HapMovReader.open(await encoder.finish());
    const frame = decodeHapFrame(await reader.readFrame(0), width, height);
    if (reader.info.format !== 'hap-q-alpha' || frame.rgba.length !== pixels.length) throw new Error('round trip failed');
  `);
  run('node', ['esm.mjs'], work);

  writeFileSync(join(work, 'cjs.cjs'), `
    const { encodeHapFrame, parseHapFrame } = require('hap-web');
    if (parseHapFrame(encodeHapFrame(new Uint8Array(16 * 16 * 4), 16, 16, 'hap'))[0].texture !== 'bc1') throw new Error('require() failed');
  `);
  run('node', ['cjs.cjs'], work);

  const worker = run('node', ['-e', "console.log(require.resolve('hap-web/worker'))"], work).trim();
  if (!existsSync(worker) || !readFileSync(worker, 'utf8').includes('onmessage')) throw new Error(`hap-web/worker did not resolve to the worker script: ${worker}`);

  writeFileSync(join(work, 'app.ts'), `
    import { HapDecoder, HapEncoder, HapGpuDecoder, HapMovReader, pcm16FromChannels, type HapFormat, type HapMovInfo } from 'hap-web';
    export async function transcode(canvas: HTMLCanvasElement, format: HapFormat, sound: AudioBuffer): Promise<HapMovInfo> {
      const encoder = await HapEncoder.create({ format, width: canvas.width, height: canvas.height, fps: 30000 / 1001 });
      await encoder.addFrame(canvas);
      encoder.setAudio({ samples: pcm16FromChannels([sound.getChannelData(0)]), sampleRate: sound.sampleRate, channels: 1 });
      const reader = await HapMovReader.open(await encoder.finish());
      const gpu = await HapGpuDecoder.create({ width: reader.info.width, height: reader.info.height });
      gpu.decode(await reader.readFrame(0));
      gpu.drawTo(canvas);
      const cpu = new HapDecoder({ workers: 2 });
      const { rgba } = await cpu.decode(await reader.readFrame(0), reader.info.width, reader.info.height);
      cpu.close();
      return rgba.length > 0 ? reader.info : reader.info;
    }
  `);
  const tsc = join(root, 'node_modules/.bin/tsc');
  for (const [module, resolution] of [['ESNext', 'Bundler'], ['Node16', 'Node16']]) {
    writeFileSync(join(work, 'tsconfig.json'), JSON.stringify({
      compilerOptions: { target: 'ES2022', module, moduleResolution: resolution, lib: ['ES2022', 'DOM'], types: [], strict: true, noEmit: true, skipLibCheck: false },
      include: ['app.ts'],
    }));
    run(tsc, ['-p', 'tsconfig.json'], work);
  }

  console.log(`package ok: ${packed.files.length} files, ${(packed.size / 1024).toFixed(0)} kB packed, ESM, require(), worker script and types work`);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  rmSync(work, { recursive: true, force: true });
}
