// HapEncoder with workers that finish out of order or fail. Node has no Worker,
// so a stand-in pool runs the real worker code after a delay of its choosing.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { decodeHapFrame } from '../src/codec.js';
import { HapEncoder } from '../src/encoder.js';
import { HapMovReader } from '../src/mov-reader.js';
import type { WorkerRequest } from '../src/worker-core.js';

const pool = vi.hoisted(() => ({
  delays: [0],
  fail: false,
  sample: null as Uint8Array | null,
  closed: 0,
}));

vi.mock('../src/worker-pool.js', async (original) => {
  const real = await original<typeof import('../src/worker-pool.js')>();
  const { handleRequest } = await import('../src/worker-core.js');
  class WorkerPool {
    readonly ready = Promise.resolve();
    readonly inlineReason = null;
    readonly size = 2;
    private calls = 0;
    run(request: Omit<WorkerRequest, 'id'>): Promise<unknown> {
      const delay = pool.delays[this.calls++ % pool.delays.length];
      return new Promise((resolve, reject) => {
        setTimeout(() => {
          if (pool.fail) reject(new Error('worker crashed'));
          else if (pool.sample) resolve({ id: 0, ok: true, bytes: pool.sample.slice().buffer });
          else resolve(handleRequest({ ...request, id: 0 } as WorkerRequest).response);
        }, delay);
      });
    }
    close(): void {
      pool.closed++;
    }
  }
  return { ...real, WorkerPool };
});

const W = 16;
const H = 16;

/** A flat gray frame whose brightness says which frame it is. */
function numbered(index: number): { data: Uint8Array; width: number; height: number } {
  const data = new Uint8Array(W * H * 4).fill(index * 16 + 8);
  for (let i = 3; i < data.length; i += 4) data[i] = 255;
  return { data, width: W, height: H };
}

async function frameNumbers(movie: Blob): Promise<number[]> {
  const reader = await HapMovReader.open(movie);
  const numbers: number[] = [];
  for (let i = 0; i < reader.info.frameCount; i++) {
    numbers.push(Math.round((decodeHapFrame(await reader.readFrame(i), W, H).rgba[0] - 8) / 16));
  }
  return numbers;
}

afterEach(() => {
  Object.assign(pool, { delays: [0], fail: false, sample: null, closed: 0 });
  vi.restoreAllMocks();
});

describe('HapEncoder with workers', () => {
  it('writes frames in call order when addFrame is not awaited and workers finish out of order', async () => {
    pool.delays = [30, 2, 18, 0, 9, 24];
    const encoder = await HapEncoder.create({ format: 'hap', width: W, height: H, fps: 30, gpu: false, maxPendingFrames: 3 });
    expect(encoder.threads).toBe(2);
    const adds = Array.from({ length: 12 }, (_, i) => encoder.addFrame(numbered(i)));
    // finish() is called while every frame is still on its way.
    const movie = await encoder.finish();
    await Promise.all(adds);
    expect(await frameNumbers(movie)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  });

  it('a frame that fails in a worker closes the encoder, and finish() reports it', async () => {
    pool.fail = true;
    const encoder = await HapEncoder.create({ format: 'hap', width: W, height: H, fps: 30, gpu: false });
    await encoder.addFrame(numbered(0));
    await expect(encoder.finish()).rejects.toThrow('worker crashed');
    expect(pool.closed).toBe(1);
    await expect(encoder.addFrame(numbered(1))).rejects.toThrow('worker crashed');
  });

  it('close() while frames are pending leaves a closed encoder, not a failed one', async () => {
    pool.delays = [20];
    const encoder = await HapEncoder.create({ format: 'hap', width: W, height: H, fps: 30, gpu: false });
    await encoder.addFrame(numbered(0));
    encoder.close();
    await expect(encoder.addFrame(numbered(1))).rejects.toThrow('HapEncoder is closed');
    await expect(encoder.finish()).rejects.toThrow('HapEncoder is closed');
  });

  it.each([
    ['hap-q-alpha', 1],
    ['hap-alpha', 0],
  ] as const)('%s frames above 16 MiB: %i warning about FFmpeg', async (format, warnings) => {
    // The first bytes of a section with an 8-byte header; the writer does not look further.
    pool.sample = Uint8Array.of(0, 0, 0, 0x0d, 0x10, 0, 0, 1, 0, 0, 0, 0);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const encoder = await HapEncoder.create({ format, width: W, height: H, fps: 30, gpu: false });
    await encoder.addFrame(numbered(0));
    await encoder.addFrame(numbered(1));
    await encoder.finish();
    expect(warn.mock.calls.filter(([message]) => /larger than 16 MiB/.test(String(message)))).toHaveLength(warnings);
  });
});
