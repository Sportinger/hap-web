// HapEncoder: frames in, HAP .mov out. BC compression runs on WebGPU when it
// can, otherwise on the CPU; Snappy packing and CPU compression run in workers,
// or on the calling thread where there are none. Both paths write the same
// bytes from the same pixels, so a lost GPU device mid-movie is not an error.
// A worker that dies mid-movie is one: its frames are gone, so the movie fails.

import { encodeHapFrame, resolveChunks } from './codec.js';
import { HAP_FORMATS, hapTextures, isHapFormat, textureByteLength, type HapFormat } from './formats.js';
import type { HapFrameTexture } from './frame.js';
import { HapGpuEncoder } from './gpu-encoder.js';
import { isRawImage, readPixels, sourceSize, type HapImageSource } from './image-source.js';
import { HapMovWriter, type HapMovAudio } from './mov-writer.js';
import { WorkerPool, transferableCopy, type WorkerPoolOptions } from './worker-pool.js';

/** Options of HapEncoder.create(). `width`, `height` and `fps` are required. */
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
  /**
   * Why WebGPU is not used although it was allowed, or null. Set at creation,
   * or later when the device is lost and the encoder continues on the CPU.
   */
  gpuFallbackReason: string | null;
  private gpu: HapGpuEncoder | null;
  private readonly pool: WorkerPool;
  private readonly writer: HapMovWriter;
  private readonly chunks: number;
  private readonly maxPending: number;
  private readonly queue: Promise<Uint8Array>[] = [];
  private tail: Promise<unknown> = Promise.resolve();
  private warnedLargeFrame = false;
  private failure: Error | null = null;
  private closed = false;

  private constructor(
    writer: HapMovWriter,
    pool: WorkerPool,
    gpu: HapGpuEncoder | null,
    gpuFallbackReason: string | null,
    settings: { format: HapFormat; width: number; height: number; fps: number; chunks: number; maxPending: number },
  ) {
    this.format = settings.format;
    this.width = settings.width;
    this.height = settings.height;
    this.fps = settings.fps;
    this.chunks = settings.chunks;
    this.maxPending = settings.maxPending;
    this.writer = writer;
    this.pool = pool;
    this.gpu = gpu;
    this.gpuFallbackReason = gpuFallbackReason;
  }

  /** Rejects on invalid options. A GPU that cannot be used is not an error: see `backend` and `gpuFallbackReason`. */
  static async create(options: HapEncoderOptions): Promise<HapEncoder> {
    const format = options.format ?? 'hap';
    if (!isHapFormat(format)) {
      throw new Error(`unknown HAP format '${String(format)}', expected one of: ${HAP_FORMATS.join(', ')}`);
    }
    const { width, height, fps } = options;
    // Everything that can reject the options runs before a GPU device or a worker exists.
    const writer = new HapMovWriter({ format, width, height, fps });
    const chunks = resolveChunks(options.chunks, textureByteLength(hapTextures(format)[0], width, height));
    const maxPending = Math.max(1, Math.floor(options.maxPendingFrames ?? 8));

    let gpu: HapGpuEncoder | null = null;
    let reason: string | null = null;
    if (options.gpu !== false) {
      try {
        gpu = await HapGpuEncoder.create({ format, width, height, device: typeof options.gpu === 'object' ? options.gpu : undefined });
      } catch (error) {
        reason = error instanceof Error ? error.message : String(error);
      }
    }
    const pool = new WorkerPool(options);
    await pool.ready;
    return new HapEncoder(writer, pool, gpu, reason, { format, width, height, fps, chunks, maxPending });
  }

  /** Where BC compression runs. */
  get backend(): 'webgpu' | 'cpu' {
    return this.gpu ? 'webgpu' : 'cpu';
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

  /** Frames added so far, written or still in work. */
  get frameCount(): number {
    return this.writer.sampleCount + this.queue.length;
  }

  /**
   * Add the next frame (must match the encoder size). Resolves once the source
   * has been read, so a VideoFrame can be closed then. Frames land in the movie
   * in the order of the calls, awaited or not; awaiting each call is what keeps
   * the number of frames in memory bounded.
   */
  addFrame(source: HapImageSource): Promise<void> {
    return this.inOrder(() => this.addFrameNow(source));
  }

  /** Runs `work` after everything queued before it, whether or not the caller awaits. */
  private inOrder<T>(work: () => Promise<T>): Promise<T> {
    const run = this.tail.then(() => {
      this.checkOpen();
      return work();
    });
    this.tail = run.catch(() => undefined);
    return run;
  }

  private async addFrameNow(source: HapImageSource): Promise<void> {
    const { width, height } = sourceSize(source);
    if (width !== this.width || height !== this.height) {
      throw new Error(`frame is ${width}x${height}, the encoder was created for ${this.width}x${this.height}`);
    }
    if (isRawImage(source) && source.data.length < width * height * 4) {
      throw new Error(`frame has ${source.data.length} bytes, ${width}x${height} RGBA needs ${width * height * 4}`);
    }

    let planes: HapFrameTexture[] | null = null;
    if (this.gpu) {
      try {
        planes = await this.gpu.encode(source);
      } catch (error) {
        if (!this.gpu.lost) throw error;
        // The CPU writes the same bytes from the same pixels, so the movie just continues.
        // (Sources that are not raw RGBA now reach it through a 2D canvas, see readPixels.)
        this.gpuFallbackReason = `WebGPU device lost after ${this.frameCount} frames (${this.gpu.lost})`;
        console.warn(`hap-web: ${this.gpuFallbackReason}; continuing on the CPU`);
        this.gpu.destroy();
        this.gpu = null;
      }
    }

    let frame: Promise<Uint8Array>;
    if (planes) {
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
    // A frame that fails in a worker ends the movie: release everything now, finish() reports it.
    frame.catch((error: unknown) => {
      if (this.closed) return; // close() itself fails the frames that were still pending
      this.failure = error instanceof Error ? error : new Error(String(error));
      this.close();
    });
    this.queue.push(frame);
    while (this.queue.length >= this.maxPending) await this.flushOne();
  }

  /** Set or clear the PCM sound track (16-bit interleaved, see pcm16FromChannels). */
  setAudio(audio: HapMovAudio | null): void {
    this.checkOpen();
    this.writer.setAudio(audio);
  }

  /** Wait for all frames and return the movie. Closes the encoder, also when it rejects. */
  finish(): Promise<Blob> {
    return this.inOrder(async () => {
      try {
        while (this.queue.length > 0) await this.flushOne();
        return this.writer.finish();
      } finally {
        this.close();
      }
    });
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
    const sample = await next;
    // Three zero bytes at the start mean a section above 16 MiB with an 8-byte header.
    // That is valid HAP, but FFmpeg's decoder (checked with 8.0) expects 4 bytes in two-plane frames.
    if (!this.warnedLargeFrame && this.format === 'hap-q-alpha' && sample[0] === 0 && sample[1] === 0 && sample[2] === 0) {
      this.warnedLargeFrame = true;
      console.warn(`hap-web: frame ${this.writer.sampleCount} is larger than 16 MiB. FFmpeg cannot decode hap-q-alpha frames of that size, so players built on it will reject this movie.`);
    }
    this.writer.addFrame(sample);
  }

  private checkOpen(): void {
    if (this.failure) throw this.failure;
    if (this.closed) throw new Error('HapEncoder is closed');
  }
}
