// Getting a WebGPU device that can hold frames of a given size.

import { withTimeout } from './timeout.js';

// Limits every WebGPU device has without asking.
const DEFAULT_TEXTURE_DIMENSION = 8192;
const DEFAULT_STORAGE_BINDING_BYTES = 134217728;
const DEFAULT_BUFFER_BYTES = 268435456;

export interface GpuNeeds {
  /** Longest texture edge in pixels. */
  textureSize: number;
  /** Largest storage buffer in bytes, 0 if none. */
  storageBytes: number;
  features?: GPUFeatureName[];
}

/** Throws with the reason when `limits` cannot hold the frame. */
export function assertGpuLimits(limits: GPUSupportedLimits, needs: GpuNeeds, whose: string): void {
  if (needs.textureSize > limits.maxTextureDimension2D) {
    throw new Error(`${whose} handles textures up to ${limits.maxTextureDimension2D} px, the frame needs ${needs.textureSize}`);
  }
  const maxStorage = Math.min(limits.maxStorageBufferBindingSize, limits.maxBufferSize);
  if (needs.storageBytes > maxStorage) {
    throw new Error(`${whose} handles buffers up to ${maxStorage} bytes, the frame needs ${needs.storageBytes}`);
  }
}

/**
 * An own device with the features and limits the frame needs. Has a timeout:
 * some drivers stall requestAdapter forever.
 */
export async function requestDevice(needs: GpuNeeds): Promise<GPUDevice> {
  if (typeof navigator === 'undefined' || !navigator.gpu) throw new Error('WebGPU is not available');
  const adapter = await withTimeout(navigator.gpu.requestAdapter(), 4000, 'WebGPU requestAdapter');
  if (!adapter) throw new Error('WebGPU returned no adapter');
  const features = needs.features ?? [];
  for (const feature of features) {
    if (!adapter.features.has(feature)) throw new Error(`this GPU does not support ${feature}`);
  }
  assertGpuLimits(adapter.limits, needs, 'this GPU');
  const requiredLimits: Record<string, number> = {};
  if (needs.textureSize > DEFAULT_TEXTURE_DIMENSION) requiredLimits.maxTextureDimension2D = needs.textureSize;
  if (needs.storageBytes > DEFAULT_STORAGE_BINDING_BYTES) requiredLimits.maxStorageBufferBindingSize = needs.storageBytes;
  if (needs.storageBytes > DEFAULT_BUFFER_BYTES) requiredLimits.maxBufferSize = needs.storageBytes;
  const pending = adapter.requestDevice({ requiredFeatures: features, requiredLimits });
  try {
    return await withTimeout(pending, 4000, 'WebGPU requestDevice');
  } catch (error) {
    // A device that still arrives after the timeout has no owner: release it.
    void pending.then((late) => late.destroy(), () => undefined);
    throw error;
  }
}
