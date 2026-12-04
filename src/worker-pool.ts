// A small pool of Web Workers running worker-core.ts. Without Worker support
// (Node, or workers: 0) the same code runs inline on the calling thread.

import { handleRequest, type WorkerRequest, type WorkerResponse } from './worker-core.js';
import { WORKER_SOURCE } from './worker-source.js';

export interface WorkerPoolOptions {
  /** Worker count; 0 runs everything on the calling thread. Default: cores - 1, at most 4. */
  workers?: number;
  /** URL of a built worker.js, for pages whose CSP forbids blob: workers. */
  workerUrl?: string | URL;
}

type Request = WorkerRequest extends infer R ? (R extends { id: number } ? Omit<R, 'id'> : never) : never;
type Success = Extract<WorkerResponse, { ok: true }>;

interface Pending {
  resolve: (response: Success) => void;
  reject: (error: Error) => void;
}

let blobUrl: string | null = null;

function defaultWorkerCount(): number {
  const cores = typeof navigator !== 'undefined' && navigator.hardwareConcurrency ? navigator.hardwareConcurrency : 4;
  return Math.max(1, Math.min(4, cores - 1));
}

export class WorkerPool {
  /** Number of workers; 0 means inline. */
  readonly size: number;
  /** Why the pool runs inline although workers were requested, if it does. */
  readonly inlineReason: string | null = null;
  private readonly workers: Worker[] = [];
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private nextWorker = 0;
  private closed = false;

  constructor(options: WorkerPoolOptions = {}) {
    const wanted = options.workers ?? defaultWorkerCount();
    if (wanted <= 0) {
      this.size = 0;
      return;
    }
    if (typeof Worker === 'undefined') {
      this.size = 0;
      this.inlineReason = 'Web Workers are not available in this environment';
      return;
    }
    try {
      for (let i = 0; i < wanted; i++) this.workers.push(this.spawn(options.workerUrl, i));
    } catch (error) {
      for (const worker of this.workers) worker.terminate();
      this.workers.length = 0;
      this.inlineReason = `could not start a worker (${error instanceof Error ? error.message : String(error)}); pass workerUrl if your CSP blocks blob: workers`;
    }
    this.size = this.workers.length;
  }

  private spawn(workerUrl: string | URL | undefined, index: number): Worker {
    let url: string | URL;
    let type: WorkerType = 'classic';
    if (workerUrl) {
      url = workerUrl;
      type = 'module';
    } else {
      blobUrl ??= URL.createObjectURL(new Blob([WORKER_SOURCE], { type: 'text/javascript' }));
      url = blobUrl;
    }
    const worker = new Worker(url, { type, name: `hap-web-${index}` });
    worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
      const response = event.data;
      const entry = this.pending.get(response.id);
      if (!entry) return;
      this.pending.delete(response.id);
      if (response.ok) entry.resolve(response);
      else entry.reject(new Error(response.error));
    };
    worker.onerror = (event) => {
      event.preventDefault();
      this.failAll(new Error(`hap-web worker failed: ${event.message || 'unknown error'} (a CSP that blocks blob: workers needs the workerUrl option)`));
    };
    return worker;
  }

  run(request: Request, transfer: ArrayBuffer[]): Promise<Success> {
    if (this.closed) return Promise.reject(new Error('hap-web worker pool is closed'));
    const id = this.nextId++;
    const full = { ...request, id } as WorkerRequest;
    if (this.size === 0) {
      const { response } = handleRequest(full);
      return response.ok ? Promise.resolve(response) : Promise.reject(new Error(response.error));
    }
    const worker = this.workers[this.nextWorker];
    this.nextWorker = (this.nextWorker + 1) % this.size;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      worker.postMessage(full, transfer);
    });
  }

  private failAll(error: Error): void {
    for (const entry of this.pending.values()) entry.reject(error);
    this.pending.clear();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.failAll(new Error('hap-web worker pool closed'));
    for (const worker of this.workers) worker.terminate();
    this.workers.length = 0;
  }
}

/** A standalone copy of `data`'s bytes whose buffer can be transferred. */
export function transferableCopy(data: Uint8Array | Uint8ClampedArray): ArrayBuffer {
  return new Uint8Array(data).buffer as ArrayBuffer;
}
