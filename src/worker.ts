// Web Worker entry. Bundled into worker-source.ts by scripts/build-worker.mjs.

import { handleRequest, type WorkerRequest } from './worker-core.js';

const scope = self as unknown as {
  onmessage: ((event: MessageEvent<WorkerRequest>) => void) | null;
  postMessage(message: unknown, transfer: Transferable[]): void;
};

scope.onmessage = (event) => {
  const { response, transfer } = handleRequest(event.data);
  scope.postMessage(response, transfer);
};
