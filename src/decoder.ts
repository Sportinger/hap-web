// HapDecoder: HAP samples to RGBA8 on the CPU, in workers.
// For playback on WebGPU, HapGpuDecoder uploads the BC blocks directly.

import type { DecodedHapFrame } from './codec.js';
import { assertDimensions } from './formats.js';
import { WorkerPool, transferableCopy, type WorkerPoolOptions } from './worker-pool.js';

/** Options of HapDecoder: how many workers, and where their script comes from. */
export type HapDecoderOptions = WorkerPoolOptions;

/** Decodes HAP samples to RGBA8 on the CPU, in workers where the environment has them. */
export class HapDecoder {
  private readonly pool: WorkerPool;

  /** Resolves once the workers run (or the decoder has fallen back to the calling thread). decode() waits for it itself. */
  readonly ready: Promise<void>;

  constructor(options: HapDecoderOptions = {}) {
    this.pool = new WorkerPool(options);
    this.ready = this.pool.ready;
  }

  /** Worker threads in use; 0 means the calling thread. Final once `ready` has resolved. */
  get threads(): number {
    return this.pool.size;
  }

  /** Why decoding runs on the calling thread although workers were requested, or null. */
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
