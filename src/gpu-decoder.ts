// HapGpuDecoder: uploads the BC blocks of a HAP frame as compressed textures
// and converts them to RGBA8 on the GPU. Only Snappy runs on the CPU, which is
// what makes HAP fast. Needs the 'texture-compression-bc' feature (desktop GPUs).

import { BUFFER_COPY_DST, BUFFER_MAP_READ, BUFFER_UNIFORM, MAP_MODE_READ, TEXTURE_BINDING, TEXTURE_COPY_DST, TEXTURE_COPY_SRC, TEXTURE_RENDER_ATTACHMENT } from './gpu-constants.js';
import { formatFromTextures } from './codec.js';
import { assertDimensions, blockCounts, bytesPerBlock, type HapFormat, type HapTexture } from './formats.js';
import { parseHapFrame } from './frame.js';
import { assertGpuLimits, requestDevice, type GpuNeeds } from './gpu-device.js';
import { BLIT_WGSL, DECODE_WGSL } from './gpu-shaders.js';

const GPU_FORMAT: Record<HapTexture, GPUTextureFormat> = {
  'bc1': 'bc1-rgba-unorm',
  'bc3': 'bc3-rgba-unorm',
  'ycocg-bc3': 'bc3-rgba-unorm',
  'bc4-alpha': 'bc4-r-unorm',
};

const MODE: Record<HapFormat, { mode: number; hasAlphaPlane: number; forceOpaque: number }> = {
  'hap': { mode: 0, hasAlphaPlane: 0, forceOpaque: 1 },
  'hap-alpha': { mode: 0, hasAlphaPlane: 0, forceOpaque: 0 },
  'hap-q': { mode: 1, hasAlphaPlane: 0, forceOpaque: 1 },
  'hap-q-alpha': { mode: 1, hasAlphaPlane: 1, forceOpaque: 0 },
  'hap-alpha-only': { mode: 2, hasAlphaPlane: 0, forceOpaque: 1 },
};

/** Options of HapGpuDecoder.create(): the movie's size and optionally your own device. */
export interface HapGpuDecoderOptions {
  width: number;
  height: number;
  /** Must have 'texture-compression-bc' enabled. By default the decoder requests its own device. */
  device?: GPUDevice;
}

/**
 * Decodes HAP samples on the GPU into an rgba8unorm texture: the BC blocks are
 * uploaded as compressed textures, so only Snappy runs on the CPU.
 */
export class HapGpuDecoder {
  readonly width: number;
  readonly height: number;
  readonly device: GPUDevice;
  /** rgba8unorm, straight alpha; holds the last decoded frame. */
  readonly texture: GPUTexture;
  /** Flavor of the last decoded frame. */
  format: HapFormat | null = null;
  private readonly ownsDevice: boolean;
  private readonly params: GPUBuffer;
  private readonly decodePipeline: GPURenderPipeline;
  private readonly planes = new Map<string, GPUTexture>();
  private readonly blitPipelines = new Map<GPUTextureFormat, GPURenderPipeline>();
  private readonly contexts = new WeakMap<HTMLCanvasElement | OffscreenCanvas, GPUCanvasContext>();
  private readonly sampler: GPUSampler;
  private lostReason: string | null = null;
  private destroyed = false;

  private constructor(options: HapGpuDecoderOptions, device: GPUDevice, ownsDevice: boolean, decodePipeline: GPURenderPipeline) {
    this.width = options.width;
    this.height = options.height;
    this.device = device;
    this.ownsDevice = ownsDevice;
    this.decodePipeline = decodePipeline;
    this.texture = device.createTexture({
      label: 'hap-web frame',
      size: { width: options.width, height: options.height },
      format: 'rgba8unorm',
      usage: TEXTURE_RENDER_ATTACHMENT | TEXTURE_BINDING | TEXTURE_COPY_SRC,
    });
    this.params = device.createBuffer({ size: 16, usage: BUFFER_UNIFORM | BUFFER_COPY_DST });
    this.sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
    void device.lost.then((info) => {
      this.lostReason = info.message || info.reason || 'unknown';
    });
  }

  /** Why the device was lost, or null while it is alive. A lost decoder throws on every call: create a new one. */
  get lost(): string | null {
    return this.lostReason;
  }

  private checkUsable(): void {
    if (this.destroyed) throw new Error('HapGpuDecoder is destroyed');
    // A lost device accepts every call and does nothing, which would show as a frozen or black picture.
    if (this.lostReason) throw new Error(`WebGPU device lost: ${this.lostReason}`);
  }

  /** Rejects with the reason when WebGPU or BC textures are unavailable. */
  static async create(options: HapGpuDecoderOptions): Promise<HapGpuDecoder> {
    assertDimensions(options.width, options.height);
    const { blocksX, blocksY } = blockCounts(options.width, options.height);
    const needs: GpuNeeds = { textureSize: Math.max(blocksX, blocksY) * 4, storageBytes: 0, features: ['texture-compression-bc'] };
    if (options.device) {
      if (!options.device.features.has('texture-compression-bc')) {
        throw new Error("the given GPUDevice was created without 'texture-compression-bc'");
      }
      assertGpuLimits(options.device.limits, needs, 'the given GPUDevice');
    }
    const ownsDevice = !options.device;
    const device = options.device ?? await requestDevice(needs);
    try {
      const module = device.createShaderModule({ label: 'hap-web decode', code: DECODE_WGSL });
      const pipeline = await device.createRenderPipelineAsync({
        label: 'hap-web decode',
        layout: 'auto',
        vertex: { module, entryPoint: 'vs' },
        fragment: { module, entryPoint: 'fs', targets: [{ format: 'rgba8unorm' }] },
      });
      return new HapGpuDecoder(options, device, ownsDevice, pipeline);
    } catch (error) {
      if (ownsDevice) device.destroy();
      throw error;
    }
  }

  private planeTexture(index: number, texture: HapTexture): GPUTexture {
    const key = `${index}:${texture}`;
    let plane = this.planes.get(key);
    if (!plane) {
      const { blocksX, blocksY } = blockCounts(this.width, this.height);
      plane = this.device.createTexture({
        label: `hap-web plane ${key}`,
        size: { width: blocksX * 4, height: blocksY * 4 },
        format: GPU_FORMAT[texture],
        usage: TEXTURE_BINDING | TEXTURE_COPY_DST,
      });
      this.planes.set(key, plane);
    }
    return plane;
  }

  /** Decode one sample into `texture`. */
  decode(sample: Uint8Array): void {
    this.checkUsable();
    const parsed = parseHapFrame(sample);
    const format = formatFromTextures(parsed.map((plane) => plane.texture));
    const { blocksX, blocksY } = blockCounts(this.width, this.height);

    const views = parsed.map((plane, index) => {
      const expected = blocksX * blocksY * bytesPerBlock(plane.texture);
      if (plane.data.length !== expected) {
        throw new Error(`HAP ${plane.texture} plane has ${plane.data.length} bytes, a ${this.width}x${this.height} frame has ${expected}: wrong width or height?`);
      }
      const texture = this.planeTexture(index, plane.texture);
      this.device.queue.writeTexture(
        { texture },
        plane.data as Uint8Array<ArrayBuffer>,
        { bytesPerRow: blocksX * bytesPerBlock(plane.texture), rowsPerImage: blocksY },
        { width: blocksX * 4, height: blocksY * 4 },
      );
      return texture.createView();
    });

    const mode = MODE[format];
    this.device.queue.writeBuffer(this.params, 0, new Uint32Array([mode.mode, mode.hasAlphaPlane, mode.forceOpaque, 0]));
    const bindGroup = this.device.createBindGroup({
      layout: this.decodePipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: views[0] },
        { binding: 1, resource: views[1] ?? views[0] },
        { binding: 2, resource: { buffer: this.params } },
      ],
    });
    const commands = this.device.createCommandEncoder({ label: 'hap-web decode' });
    const pass = commands.beginRenderPass({
      colorAttachments: [{ view: this.texture.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }],
    });
    pass.setPipeline(this.decodePipeline);
    pass.setBindGroup(0, bindGroup);
    pass.draw(3);
    pass.end();
    this.device.queue.submit([commands.finish()]);
    this.format = format;
  }

  /**
   * Draw the last decoded frame scaled to fill a canvas. Pass the canvas (it
   * must not have a 2D or WebGL context; it is configured for this decoder's
   * device on first use, with premultiplied alpha) or a GPUCanvasContext you
   * configured on `device` yourself.
   */
  drawTo(canvas: HTMLCanvasElement | OffscreenCanvas | GPUCanvasContext): void {
    this.checkUsable();
    const target = this.contextOf(canvas).getCurrentTexture();
    let pipeline = this.blitPipelines.get(target.format);
    if (!pipeline) {
      const module = this.device.createShaderModule({ label: 'hap-web blit', code: BLIT_WGSL });
      pipeline = this.device.createRenderPipeline({
        label: 'hap-web blit',
        layout: 'auto',
        vertex: { module, entryPoint: 'vs' },
        fragment: { module, entryPoint: 'fs', targets: [{ format: target.format }] },
      });
      this.blitPipelines.set(target.format, pipeline);
    }
    const bindGroup = this.device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: this.texture.createView() },
        { binding: 1, resource: this.sampler },
      ],
    });
    const commands = this.device.createCommandEncoder({ label: 'hap-web draw' });
    const pass = commands.beginRenderPass({
      colorAttachments: [{ view: target.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }],
    });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bindGroup);
    pass.draw(3);
    pass.end();
    this.device.queue.submit([commands.finish()]);
  }

  private contextOf(canvas: HTMLCanvasElement | OffscreenCanvas | GPUCanvasContext): GPUCanvasContext {
    if ('getCurrentTexture' in canvas) return canvas;
    let context = this.contexts.get(canvas);
    if (!context) {
      const created = canvas.getContext('webgpu') as GPUCanvasContext | null;
      if (!created) throw new Error('drawTo needs a canvas without a 2D or WebGL context');
      created.configure({ device: this.device, format: navigator.gpu.getPreferredCanvasFormat(), alphaMode: 'premultiplied' });
      this.contexts.set(canvas, created);
      context = created;
    }
    return context;
  }

  /** Read the last decoded frame back as RGBA8 (for tests and stills; slow for playback). */
  async readPixels(): Promise<Uint8Array> {
    this.checkUsable();
    const bytesPerRow = Math.ceil((this.width * 4) / 256) * 256;
    if (bytesPerRow * this.height > this.device.limits.maxBufferSize) {
      throw new Error(`readPixels needs ${bytesPerRow * this.height} bytes, this GPUDevice allows buffers up to ${this.device.limits.maxBufferSize}`);
    }
    const buffer = this.device.createBuffer({ size: bytesPerRow * this.height, usage: BUFFER_COPY_DST | BUFFER_MAP_READ });
    const commands = this.device.createCommandEncoder();
    commands.copyTextureToBuffer({ texture: this.texture }, { buffer, bytesPerRow }, { width: this.width, height: this.height });
    this.device.queue.submit([commands.finish()]);
    await buffer.mapAsync(MAP_MODE_READ);
    const padded = new Uint8Array(buffer.getMappedRange());
    const out = new Uint8Array(this.width * this.height * 4);
    for (let y = 0; y < this.height; y++) {
      out.set(padded.subarray(y * bytesPerRow, y * bytesPerRow + this.width * 4), y * this.width * 4);
    }
    buffer.unmap();
    buffer.destroy();
    return out;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.texture.destroy();
    this.params.destroy();
    for (const plane of this.planes.values()) plane.destroy();
    if (this.ownsDevice) this.device.destroy();
  }
}
