// HapGpuDecoder: uploads the BC blocks of a HAP frame as compressed textures
// and converts them to RGBA8 on the GPU. Only Snappy runs on the CPU, which is
// what makes HAP fast. Needs the 'texture-compression-bc' feature (desktop GPUs).

import { formatFromTextures } from './codec.js';
import { assertDimensions, blockCounts, bytesPerBlock, type HapFormat, type HapTexture } from './formats.js';
import { parseHapFrame } from './frame.js';
import { requestDevice } from './gpu-encoder.js';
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

export interface HapGpuDecoderOptions {
  width: number;
  height: number;
  /** Must have 'texture-compression-bc' enabled. By default the decoder requests its own device. */
  device?: GPUDevice;
}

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
  private readonly sampler: GPUSampler;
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
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
    });
    this.params = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
  }

  /** Rejects with the reason when WebGPU or BC textures are unavailable. */
  static async create(options: HapGpuDecoderOptions): Promise<HapGpuDecoder> {
    assertDimensions(options.width, options.height);
    if (options.device && !options.device.features.has('texture-compression-bc')) {
      throw new Error("the given GPUDevice was created without 'texture-compression-bc'");
    }
    const ownsDevice = !options.device;
    const device = options.device ?? await requestDevice(['texture-compression-bc']);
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
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      });
      this.planes.set(key, plane);
    }
    return plane;
  }

  /** Decode one sample into `texture`. */
  decode(sample: Uint8Array): void {
    if (this.destroyed) throw new Error('HapGpuDecoder is destroyed');
    const parsed = parseHapFrame(sample);
    const format = formatFromTextures(parsed.map((plane) => plane.texture));
    const { blocksX, blocksY } = blockCounts(this.width, this.height);

    const views = parsed.map((plane, index) => {
      const expected = blocksX * blocksY * bytesPerBlock(plane.texture);
      if (plane.data.length < expected) {
        throw new Error(`HAP ${plane.texture} plane has ${plane.data.length} bytes, ${this.width}x${this.height} needs ${expected}`);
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

  /** Draw the last decoded frame scaled to fill a canvas configured on this decoder's device. */
  drawTo(context: GPUCanvasContext): void {
    if (this.destroyed) throw new Error('HapGpuDecoder is destroyed');
    const target = context.getCurrentTexture();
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

  /** Read the last decoded frame back as RGBA8 (for tests and stills; slow for playback). */
  async readPixels(): Promise<Uint8Array> {
    const bytesPerRow = Math.ceil((this.width * 4) / 256) * 256;
    const buffer = this.device.createBuffer({ size: bytesPerRow * this.height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const commands = this.device.createCommandEncoder();
    commands.copyTextureToBuffer({ texture: this.texture }, { buffer, bytesPerRow }, { width: this.width, height: this.height });
    this.device.queue.submit([commands.finish()]);
    await buffer.mapAsync(GPUMapMode.READ);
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
