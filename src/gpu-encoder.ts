// WebGPU BC compressor. Compressed blocks read back 4-8x smaller than RGBA,
// so this is also cheaper than a plain pixel readback.

import { BUFFER_COPY_DST, BUFFER_COPY_SRC, BUFFER_MAP_READ, BUFFER_STORAGE, BUFFER_UNIFORM, MAP_MODE_READ, TEXTURE_BINDING, TEXTURE_COPY_DST, TEXTURE_RENDER_ATTACHMENT } from './gpu-constants.js';
import { assertDimensions, blockCounts, bytesPerBlock, hapTextures, type HapFormat, type HapTexture } from './formats.js';
import { assertGpuLimits, requestDevice, type GpuNeeds } from './gpu-device.js';
import type { HapFrameTexture } from './frame.js';
import { ENCODE_WGSL } from './gpu-shaders.js';
import { isRawImage, readPixels, sourceSize, type HapImageSource } from './image-source.js';

export type { HapImageSource, RawImage } from './image-source.js';

const ENTRY: Record<HapTexture, string> = {
  'bc1': 'encodeBc1',
  'bc3': 'encodeBc3',
  'ycocg-bc3': 'encodeYCoCgBc3',
  'bc4-alpha': 'encodeBc4Alpha',
};

interface PlanePass {
  texture: HapTexture;
  pipeline: GPUComputePipeline;
  bindGroup: GPUBindGroup;
  output: GPUBuffer;
  staging: GPUBuffer;
  bytes: number;
}

export interface HapGpuEncoderOptions {
  format: HapFormat;
  width: number;
  height: number;
  /** Device to use; by default the encoder requests its own and destroys it on destroy(). */
  device?: GPUDevice;
}

/** How long a failed readback waits for the device to report that it was lost. */
const LOST_GRACE_MS = 200;

/** Compresses frames into the BC planes of a HAP flavor on the GPU. */
export class HapGpuEncoder {
  readonly format: HapFormat;
  readonly width: number;
  readonly height: number;
  readonly device: GPUDevice;
  private readonly ownsDevice: boolean;
  private readonly source: GPUTexture;
  private readonly params: GPUBuffer;
  private readonly passes: PlanePass[];
  private readonly blocksX: number;
  private readonly blocksY: number;
  private chain: Promise<unknown> = Promise.resolve();
  private lostReason: string | null = null;
  /** Set when the GPU could not import a frame directly and frames are read through a canvas instead. */
  copyFallbackReason: string | null = null;
  private destroyed = false;

  private constructor(options: HapGpuEncoderOptions, device: GPUDevice, ownsDevice: boolean, source: GPUTexture, params: GPUBuffer, passes: PlanePass[]) {
    this.format = options.format;
    this.width = options.width;
    this.height = options.height;
    this.device = device;
    this.ownsDevice = ownsDevice;
    this.source = source;
    this.params = params;
    this.passes = passes;
    ({ blocksX: this.blocksX, blocksY: this.blocksY } = blockCounts(options.width, options.height));
    void device.lost.then((info) => {
      this.lostReason = info.message || info.reason || 'unknown';
    });
  }

  /** Rejects with the reason when WebGPU is unavailable, too small for the frame, or cannot build the kernels. */
  static async create(options: HapGpuEncoderOptions): Promise<HapGpuEncoder> {
    assertDimensions(options.width, options.height);
    const { blocksX, blocksY } = blockCounts(options.width, options.height);
    const needs: GpuNeeds = {
      textureSize: Math.max(options.width, options.height),
      storageBytes: blocksX * blocksY * Math.max(...hapTextures(options.format).map(bytesPerBlock)),
    };
    if (options.device) assertGpuLimits(options.device.limits, needs, 'the given GPUDevice');
    const ownsDevice = !options.device;
    const device = options.device ?? await requestDevice(needs);
    try {
      const source = device.createTexture({
        label: 'hap-web source',
        size: { width: options.width, height: options.height },
        format: 'rgba8unorm',
        usage: TEXTURE_COPY_DST | TEXTURE_BINDING | TEXTURE_RENDER_ATTACHMENT,
      });
      const params = device.createBuffer({
        label: 'hap-web params',
        size: 16,
        usage: BUFFER_UNIFORM | BUFFER_COPY_DST,
      });
      device.queue.writeBuffer(params, 0, new Uint32Array([blocksX, blocksY, options.width, options.height]));
      const module = device.createShaderModule({ label: 'hap-web encode', code: ENCODE_WGSL });

      const passes: PlanePass[] = [];
      for (const texture of hapTextures(options.format)) {
        const bytes = blocksX * blocksY * bytesPerBlock(texture);
        const pipeline = await device.createComputePipelineAsync({
          label: `hap-web ${texture}`,
          layout: 'auto',
          compute: { module, entryPoint: ENTRY[texture] },
        });
        const output = device.createBuffer({ size: bytes, usage: BUFFER_STORAGE | BUFFER_COPY_SRC });
        const staging = device.createBuffer({ size: bytes, usage: BUFFER_MAP_READ | BUFFER_COPY_DST });
        const bindGroup = device.createBindGroup({
          layout: pipeline.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: source.createView() },
            { binding: 1, resource: { buffer: output } },
            { binding: 2, resource: { buffer: params } },
          ],
        });
        passes.push({ texture, pipeline, bindGroup, output, staging, bytes });
      }
      return new HapGpuEncoder(options, device, ownsDevice, source, params, passes);
    } catch (error) {
      if (ownsDevice) device.destroy();
      throw error;
    }
  }

  /**
   * Compress one frame. The source is read before the promise resolves, so a
   * VideoFrame may be closed afterwards. Calls run in order.
   */
  encode(source: HapImageSource): Promise<HapFrameTexture[]> {
    const run = this.chain.catch(() => undefined).then(() => this.encodeNow(source));
    this.chain = run;
    return run;
  }

  /** Why the device was lost, or null while it is alive. Encoding then fails; HapEncoder continues on the CPU. */
  get lost(): string | null {
    return this.lostReason;
  }

  private async encodeNow(source: HapImageSource): Promise<HapFrameTexture[]> {
    if (this.destroyed) throw new Error('HapGpuEncoder is destroyed');
    if (this.lostReason) throw new Error(`WebGPU device lost: ${this.lostReason}`);
    const { width, height } = sourceSize(source);
    if (width !== this.width || height !== this.height) {
      throw new Error(`frame is ${width}x${height}, the encoder was created for ${this.width}x${this.height}`);
    }
    try {
      return await this.compress(source, width, height);
    } catch (error) {
      // A lost device fails the readback a moment before or after it reports the loss.
      await Promise.race([this.device.lost, new Promise((resolve) => setTimeout(resolve, LOST_GRACE_MS))]);
      if (this.lostReason) throw new Error(`WebGPU device lost: ${this.lostReason}`);
      throw error;
    }
  }

  private async compress(source: HapImageSource, width: number, height: number): Promise<HapFrameTexture[]> {
    if (isRawImage(source)) {
      this.upload(source.data);
    } else if (this.copyFallbackReason) {
      this.upload(readPixels(source));
    } else {
      try {
        this.device.queue.copyExternalImageToTexture(
          { source },
          { texture: this.source, premultipliedAlpha: false },
          { width, height },
        );
      } catch (error) {
        // Some drivers (and SwiftShader) cannot import every frame type; read it through a canvas from now on.
        this.copyFallbackReason = error instanceof Error ? error.message : String(error);
        console.warn(`hap-web: GPU frame import failed, reading frames through a canvas instead: ${this.copyFallbackReason}`);
        this.upload(readPixels(source));
      }
    }

    const commands = this.device.createCommandEncoder({ label: 'hap-web encode' });
    const pass = commands.beginComputePass();
    for (const plane of this.passes) {
      pass.setPipeline(plane.pipeline);
      pass.setBindGroup(0, plane.bindGroup);
      pass.dispatchWorkgroups(Math.ceil(this.blocksX / 8), Math.ceil(this.blocksY / 8));
    }
    pass.end();
    for (const plane of this.passes) commands.copyBufferToBuffer(plane.output, 0, plane.staging, 0, plane.bytes);
    this.device.queue.submit([commands.finish()]);

    await Promise.all(this.passes.map((plane) => plane.staging.mapAsync(MAP_MODE_READ)));
    return this.passes.map((plane) => {
      const data = new Uint8Array(plane.staging.getMappedRange()).slice();
      plane.staging.unmap();
      return { texture: plane.texture, data };
    });
  }

  private upload(pixels: Uint8Array | Uint8ClampedArray): void {
    if (pixels.length < this.width * this.height * 4) {
      throw new Error(`frame has ${pixels.length} bytes, ${this.width}x${this.height} RGBA needs ${this.width * this.height * 4}`);
    }
    this.device.queue.writeTexture(
      { texture: this.source },
      pixels as Uint8Array<ArrayBuffer>,
      { bytesPerRow: this.width * 4 },
      { width: this.width, height: this.height },
    );
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    void this.chain.catch(() => undefined).then(() => {
      this.source.destroy();
      this.params.destroy();
      for (const plane of this.passes) {
        plane.output.destroy();
        plane.staging.destroy();
      }
      if (this.ownsDevice) this.device.destroy();
    });
  }
}
