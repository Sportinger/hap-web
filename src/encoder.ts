// HapEncoder: frames in, HAP .mov out. BC compression runs on WebGPU when it
// can, otherwise on the CPU in workers; Snappy packing always runs in workers.

import { encodeHapFrame, resolveChunks } from './codec.js';
import { assertDimensions, hapTextures, textureByteLength, type HapFormat } from './formats.js';
import { HapGpuEncoder } from './gpu-encoder.js';
import { readPixels, sourceSize, type HapImageSource } from './image-source.js';
import { HapMovWriter, type HapMovAudio } from './mov-writer.js';
import { WorkerPool, transferableCopy, type WorkerPoolOptions } from './worker-pool.js';

export interface HapEncoderOptions extends WorkerPoolOptions {
  /** Default 'hap'. */
  format?: HapFormat;
  width: number;
  height: number;
  /** Frames per second, e.g. 25 or 30000 / 1001. */
  fps: number;
  /** Chunks per texture plane, or 'auto' (about 1 MiB each, at most 16). Default 'auto'. */
  chunks?: number | 'auto';
  /** true (default) tries WebGPU and falls back to the CPU; false forces the CPU; a GPUDevice is used as given. */
  gpu?: boolean | GPUDevice;
  /** Frames that may be in flight before addFrame waits. Default 8. */
  maxPendingFrames?: number;
}

/** Encodes frames into a HAP QuickTime movie. */
export class HapEncoder {
  readonly format: HapFormat;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  /** Where BC compression runs. */
  readonly backend: 'webgpu' | 'cpu';
  /** Why WebGPU was not used although it was allowed, or null. */
  readonly gpuFallbackReason: string | null;
  private readonly gpu: HapGpuEncoder | null;
  private readonly pool: WorkerPool;
  private readonly writer: HapMovWriter;
  private readonly chunks: number;
  private readonly maxPending: number;
  private readonly queue: Promise<Uint8Array>[] = [];
  private failure: Error | null = null;
  private closed = false;

  private constructor(options: HapEncoderOptions, gpu: HapGpuEncoder | null, gpuFallbackReason: string | null) {
    this.format = options.format ?? 'hap';
    this.width = options.width;
    this.height = options.height;
    this.fps = options.fps;
    this.gpu = gpu;
    this.backend = gpu ? 'webgpu' : 'cpu';
    this.gpuFallbackReason = gpuFallbackReason;
    this.pool = new WorkerPool(options);
    this.writer = new HapMovWriter({ format: this.format, width: this.width, height: this.height, fps: this.fps });
    this.chunks = resolveChunks(options.chunks, textureByteLength(hapTextures(this.format)[0], this.width, this.height));
    this.maxPending = Math.max(1, Math.floor(options.maxPendingFrames ?? 8));
  }

  static async create(options: HapEncoderOptions): Promise<HapEncoder> {
    const format = options.format ?? 'hap';
    assertDimensions(options.width, options.height);
    let gpu: HapGpuEncoder | null = null;
    let reason: string | null = null;
    if (options.gpu !== false) {
      try {
        gpu = await HapGpuEncoder.create({
          format,
          width: options.width,
          height: options.height,
          device: typeof options.gpu === 'object' ? options.gpu : undefined,
        });
      } catch (error) {
        reason = error instanceof Error ? error.message : String(error);
      }
    }
    return new HapEncoder({ ...options, format }, gpu, reason);
  }

  /** Worker threads used for packing (and CPU encoding); 0 means the calling thread. */
  get threads(): number {
    return this.pool.size;
  }

  /** Why the pool runs on the calling thread although workers were requested, or null. */
  get workerFallbackReason(): string | null {
    return this.pool.inlineReason;
  }

  /** Why the GPU reads frames through a canvas instead of importing them directly, or null. */
  get gpuCopyFallbackReason(): string | null {
    return this.gpu?.copyFallbackReason ?? null;
  }

  get frameCount(): number {
    return this.writer.sampleCount + this.queue.length;
  }

  /**
   * Add the next frame (must match the encoder size). Resolves once the source
   * has been read, so a VideoFrame can be closed right after.
   */
  async addFrame(source: HapImageSource): Promise<void> {
    this.checkOpen();
    const { width, height } = sourceSize(source);
    if (width !== this.width || height !== this.height) {
      throw new Error(`frame is ${width}x${height}, the encoder was created for ${this.width}x${this.height}`);
    }

    let frame: Promise<Uint8Array>;
    if (this.gpu) {
      const planes = await this.gpu.encode(source);
      frame = this.pool
        .run(
          { kind: 'pack', planes: planes.map((p) => ({ texture: p.texture, data: p.data.buffer as ArrayBuffer })), chunks: this.chunks },
          planes.map((p) => p.data.buffer as ArrayBuffer),
        )
        .then((r) => new Uint8Array(r.bytes));
    } else if (this.pool.size === 0) {
      frame = Promise.resolve(encodeHapFrame(readPixels(source), width, height, this.format, { chunks: this.chunks }));
    } else {
      const pixels = transferableCopy(readPixels(source));
      frame = this.pool
        .run({ kind: 'encode', pixels, width, height, format: this.format, chunks: this.chunks }, [pixels])
        .then((r) => new Uint8Array(r.bytes));
    }
    frame.catch((error: unknown) => {
      this.failure ??= error instanceof Error ? error : new Error(String(error));
    });
    this.queue.push(frame);
    while (this.queue.length >= this.maxPending) await this.flushOne();
  }

  /** Set or clear the PCM sound track (16-bit interleaved, see pcm16FromChannels). */
  setAudio(audio: HapMovAudio | null): void {
    this.checkOpen();
    this.writer.setAudio(audio);
  }

  /** Wait for all frames and return the movie. Closes the encoder. */
  async finish(): Promise<Blob> {
    this.checkOpen();
    try {
      while (this.queue.length > 0) await this.flushOne();
      return this.writer.finish();
    } finally {
      this.close();
    }
  }

  /** Stop and release GPU and workers without producing a movie. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.gpu?.destroy();
    this.pool.close();
  }

  private async flushOne(): Promise<void> {
    const next = this.queue.shift();
    if (!next) return;
    this.writer.addFrame(await next);
  }

  private checkOpen(): void {
    if (this.failure) throw this.failure;
    if (this.closed) throw new Error('HapEncoder is closed');
  }
}
