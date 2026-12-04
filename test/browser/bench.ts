// Speed on this machine, run by `npm run bench`. Photo-like frames, so Snappy
// gains little and the numbers are close to real footage.
import { HapDecoder, HapEncoder, HapGpuDecoder, HapMovReader, type HapFormat } from '../../src/index.js';
import { detailFrame } from '../helpers-browser.js';
import { check, finish } from './harness.js';

const SIZES = [[1920, 1080], [3840, 2160]] as const;
const FORMATS: HapFormat[] = ['hap', 'hap-q'];

async function encode(format: HapFormat, width: number, height: number, frames: Uint8Array[], count: number, gpu: boolean) {
  const encoder = await HapEncoder.create({ format, width, height, fps: 30, gpu });
  const start = performance.now();
  for (let i = 0; i < count; i++) await encoder.addFrame({ data: frames[i % frames.length], width, height });
  const movie = await encoder.finish();
  return { movie, fps: count / ((performance.now() - start) / 1000), backend: encoder.backend, threads: encoder.threads };
}

async function main(): Promise<void> {
  const adapter = await navigator.gpu?.requestAdapter();
  await check('machine', async () => `${adapter?.info.vendor ?? 'no WebGPU'} ${adapter?.info.architecture ?? ''}, ${navigator.hardwareConcurrency} cores`);

  for (const [width, height] of SIZES) {
    const frames = Array.from({ length: 4 }, (_, i) => detailFrame(width, height, i + 1));
    for (const format of FORMATS) {
      await check(`${width}x${height} ${format}`, async () => {
        const count = 60;
        const gpuRun = await encode(format, width, height, frames, count, true);
        // Enough frames that worker start-up and JIT warm-up stop mattering.
        const cpuCount = width > 1920 ? 32 : 96;
        const cpuRun = await encode(format, width, height, frames, cpuCount, false);

        const reader = await HapMovReader.open(gpuRun.movie);
        const samples = await Promise.all(Array.from({ length: count }, (_, i) => reader.readFrame(i)));
        let gpuDecode = 'n/a';
        try {
          const gpu = await HapGpuDecoder.create({ width, height });
          const start = performance.now();
          for (const sample of samples) gpu.decode(sample);
          await gpu.device.queue.onSubmittedWorkDone();
          gpuDecode = `${(count / ((performance.now() - start) / 1000)).toFixed(0)} fps`;
          gpu.destroy();
        } catch (error) {
          gpuDecode = `n/a (${error instanceof Error ? error.message : String(error)})`;
        }
        const cpu = new HapDecoder();
        await cpu.ready;
        const start = performance.now();
        await Promise.all(samples.map((sample) => cpu.decode(sample, width, height)));
        const cpuDecode = count / ((performance.now() - start) / 1000);
        const threads = cpu.threads;
        cpu.close();

        return [
          `encode ${gpuRun.fps.toFixed(0)} fps on ${gpuRun.backend}`,
          `${cpuRun.fps.toFixed(1)} fps on the CPU (${cpuRun.threads} workers)`,
          `decode ${gpuDecode} on WebGPU`,
          `${cpuDecode.toFixed(0)} fps on the CPU (${threads} workers)`,
          `${(gpuRun.movie.size / count / 1e6).toFixed(2)} MB per frame`,
        ].join(', ');
      });
    }
  }
  finish();
}

void main();
