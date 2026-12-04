// Work done off the main thread: frame packing, CPU encode and CPU decode.
// worker.ts runs this in a Web Worker; WorkerPool calls it inline where
// workers are unavailable (Node, workers: 0).

import { encodeHapFrame, decodeHapFrame } from './codec.js';
import type { HapFormat, HapTexture } from './formats.js';
import { buildHapFrame } from './frame.js';

export type WorkerRequest =
  | { id: number; kind: 'pack'; planes: { texture: HapTexture; data: ArrayBuffer }[]; chunks: number }
  | { id: number; kind: 'encode'; pixels: ArrayBuffer; width: number; height: number; format: HapFormat; chunks: number }
  | { id: number; kind: 'decode'; sample: ArrayBuffer; width: number; height: number }
  /** Answered with an empty result; WorkerPool uses it to see that a worker really started. */
  | { id: number; kind: 'ping' };

export type WorkerResponse =
  | { id: number; ok: true; bytes: ArrayBuffer; format?: HapFormat; hasAlpha?: boolean }
  | { id: number; ok: false; error: string };

export function handleRequest(request: WorkerRequest): { response: WorkerResponse; transfer: ArrayBuffer[] } {
  try {
    let bytes: Uint8Array;
    let extra: { format?: HapFormat; hasAlpha?: boolean } = {};
    if (request.kind === 'ping') {
      bytes = new Uint8Array(0);
    } else if (request.kind === 'pack') {
      bytes = buildHapFrame(
        request.planes.map((plane) => ({ texture: plane.texture, data: new Uint8Array(plane.data) })),
        { chunks: request.chunks },
      );
    } else if (request.kind === 'encode') {
      bytes = encodeHapFrame(new Uint8Array(request.pixels), request.width, request.height, request.format, {
        chunks: request.chunks,
      });
    } else {
      const decoded = decodeHapFrame(new Uint8Array(request.sample), request.width, request.height);
      bytes = decoded.rgba;
      extra = { format: decoded.format, hasAlpha: decoded.hasAlpha };
    }
    // Results are freshly allocated, so their buffers transfer without a copy.
    const buffer = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
      ? bytes.buffer as ArrayBuffer
      : bytes.slice().buffer as ArrayBuffer;
    return { response: { id: request.id, ok: true, bytes: buffer, ...extra }, transfer: [buffer] };
  } catch (error) {
    return {
      response: { id: request.id, ok: false, error: error instanceof Error ? error.message : String(error) },
      transfer: [],
    };
  }
}
