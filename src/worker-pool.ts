// A small pool of Web Workers running worker-core.ts. Where workers cannot run
// (Node, workers: 0, a CSP that blocks them) the same code runs inline on the
// calling thread and `inlineReason` says why.

import { withTimeout } from './timeout.js';
import { handleRequest, type WorkerRequest, type WorkerResponse } from './worker-core.js';
import { WORKER_SOURCE } from './worker-source.js';

/** Worker settings shared by HapEncoder and HapDecoder. */
export interface WorkerPoolOptions {
  /** Worker count; 0 runs everything on the calling thread. Default: cores - 1, at most 8. */
  workers?: number;
  /**
   * URL of the packaged worker script (`hap-web/worker`, dist/worker.js), for
   * pages whose CSP forbids blob: workers. By default workers start from a Blob URL.
   */
  workerUrl?: string | URL;
}

type Request = WorkerRequest extends infer R ? (R extends { id: number } ? Omit<R, 'id'> : never) : never;
type Success = Extract<WorkerResponse, { ok: true }>;

interface Pending {
  resolve: (response: Success) => void;
  reject: (error: Error) => void;
}

const START_TIMEOUT_MS = 5000;

let blobUrl: string | null = null;

function defaultWorkerCount(): number {
  const cores = typeof navigator !== 'undefined' && navigator.hardwareConcurrency ? navigator.hardwareConcurrency : 4;
  return Math.max(1, Math.min(8, cores - 1));
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class WorkerPool {
  /** Why the pool runs inline although workers were requested, or null. */
  inlineReason: string | null = null;
  /**
   * Resolves once every worker has answered a first message, or the pool has
   * fallen back to the calling thread. Never rejects.
   */
  readonly ready: Promise<void>;
  private readonly workers: Worker[] = [];
  private readonly pending = new Map<number, Pending>();
  private count = 0;
  private nextId = 1;
  private nextWorker = 0;
  private closed = false;

  constructor(options: WorkerPoolOptions = {}) {
    const wanted = Math.floor(options.workers ?? defaultWorkerCount());
    if (!(wanted > 0)) {
      this.ready = Promise.resolve();
      return;
    }
    if (typeof Worker === 'undefined') {
      this.inlineReason = 'Web Workers are not available in this environment';
      this.ready = Promise.resolve();
      return;
    }
    try {
      for (let i = 0; i < wanted; i++) this.workers.push(this.spawn(options.workerUrl, i));
      this.count = wanted;
    } catch (error) {
      this.goInline(`could not start a worker (${messageOf(error)})`, !options.workerUrl);
      this.ready = Promise.resolve();
      return;
    }
    // A worker blocked by CSP or a wrong workerUrl only fails after construction: ask each one to answer.
    this.ready = withTimeout(
      Promise.all(this.workers.map((worker) => this.post(worker, { kind: 'ping' }, []))),
      START_TIMEOUT_MS,
      'worker start',
    ).then(
      () => undefined,
      (error: unknown) => this.goInline(`workers did not start (${messageOf(error)})`, !options.workerUrl),
    );
  }

  /**
   * Number of workers; 0 means the calling thread. Known once `ready` has resolved.
   * It drops to 0 if a worker fails later (the requests in flight are rejected,
   * new ones run on the calling thread); close() does not reset it.
   */
  get size(): number {
    return this.count;
  }

  private spawn(workerUrl: string | URL | undefined, index: number): Worker {
    let url = workerUrl;
    if (!url) {
      blobUrl ??= URL.createObjectURL(new Blob([WORKER_SOURCE], { type: 'text/javascript' }));
      url = blobUrl;
    }
    const worker = new Worker(url, { name: `hap-web-${index}` });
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
      this.goInline(`a worker failed (${event.message || 'it could not be loaded'})`, !workerUrl);
    };
    return worker;
  }

  /** Stop all workers, fail what they were doing and run later requests on the calling thread. */
  private goInline(reason: string, usedBlob: boolean): void {
    if (this.inlineReason === null) {
      this.inlineReason = usedBlob ? `${reason}; if your CSP blocks blob: workers, pass workerUrl` : reason;
      console.warn(`hap-web: running on the calling thread: ${this.inlineReason}`);
    }
    for (const worker of this.workers) worker.terminate();
    this.workers.length = 0;
    this.count = 0;
    this.failAll(new Error(`hap-web worker pool: ${reason}`));
  }

  private post(worker: Worker, request: Request, transfer: ArrayBuffer[]): Promise<Success> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      worker.postMessage({ ...request, id } as WorkerRequest, transfer);
    });
  }

  /** Run one request on the next worker (or inline). `transfer` lists the buffers to hand over. */
  async run(request: Request, transfer: ArrayBuffer[]): Promise<Success> {
    await this.ready;
    if (this.closed) throw new Error('hap-web worker pool is closed');
    if (this.workers.length === 0) {
      const { response } = handleRequest({ ...request, id: this.nextId++ } as WorkerRequest);
      if (!response.ok) throw new Error(response.error);
      return response;
    }
    const worker = this.workers[this.nextWorker % this.workers.length];
    this.nextWorker = (this.nextWorker + 1) % this.workers.length;
    return this.post(worker, request, transfer);
  }

  private failAll(error: Error): void {
    for (const entry of this.pending.values()) entry.reject(error);
    this.pending.clear();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const worker of this.workers) worker.terminate();
    this.workers.length = 0;
    this.failAll(new Error('hap-web worker pool closed'));
  }
}

/** A standalone copy of `data`'s bytes whose buffer can be transferred. */
export function transferableCopy(data: Uint8Array | Uint8ClampedArray): ArrayBuffer {
  return new Uint8Array(data).buffer as ArrayBuffer;
}
