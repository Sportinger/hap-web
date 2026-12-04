// HapDecoder: HAP samples to RGBA8 on the CPU, in workers.
// For playback on WebGPU, HapGpuDecoder uploads the BC blocks directly.

import type { DecodedHapFrame } from './codec.js';
import { assertDimensions } from './formats.js';
import { WorkerPool, transferableCopy, type WorkerPoolOptions } from './worker-pool.js';

export type HapDecoderOptions = WorkerPoolOptions;

export class HapDecoder {
  private readonly pool: WorkerPool;

  constructor(options: HapDecoderOptions = {}) {
    this.pool = new WorkerPool(options);
  }

  /** Worker threads in use; 0 means the calling thread. */
  get threads(): number {
    return this.pool.size;
  }

  get workerFallbackReason(): string | null {
    return this.pool.inlineReason;
  }

  /** Decode one sample (from HapMovReader.readFrame) of a width x height movie. */
  async decode(sample: Uint8Array, width: number, height: number): Promise<DecodedHapFrame> {
    assertDimensions(width, height);
    const copy = transferableCopy(sample);
    const result = await this.pool.run({ kind: 'decode', sample: copy, width, height }, [copy]);
    return {
      rgba: new Uint8Array(result.bytes),
      width,
      height,
      format: result.format!,
      hasAlpha: result.hasAlpha!,
    };
  }

  close(): void {
    this.pool.close();
  }
}
