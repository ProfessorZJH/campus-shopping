/**
 * Phase 03 Dedicated Web Worker Entry (`runtime.worker.ts`).
 *
 * Captures the private Worker `postMessage` transport binding at boot BEFORE `INIT_WORKER` runs
 * `lockDownWorkerGlobals()`, then routes all structured `WorkerRpcRequest` messages through
 * `WorkerRpcController` (QuickJS-NG WASM).
 *
 * Universal across Browser `DedicatedWorkerGlobalScope` and Node `node:worker_threads` (for
 * multi-thread watchdog tests).
 */

import type { WorkerRpcRequest, WorkerRpcResponse } from '../protocol/runtimeProtocol.js';
import { WorkerRpcController } from './workerController.js';

const controller = new WorkerRpcController();

interface BrowserWorkerScopeLike {
  postMessage?: (message: WorkerRpcResponse) => void;
  addEventListener?: (
    type: 'message',
    listener: (ev: { data: WorkerRpcRequest }) => void,
  ) => void;
}

const g = globalThis as unknown as BrowserWorkerScopeLike & {
  process?: { versions?: { node?: string } };
};

if (!g.process?.versions?.node && typeof g.postMessage === 'function' && typeof g.addEventListener === 'function') {
  // Capture private postMessage reference BEFORE post-boot lockdown
  const rawPostMessage = g.postMessage.bind(globalThis);
  g.addEventListener('message', (event: { data: WorkerRpcRequest }) => {
    void controller.handleRpc(event.data).then((resp) => {
      rawPostMessage(resp);
    });
  });
} else if (g.process?.versions?.node) {
  // Node `worker_threads` port binding when spawned as a real OS thread in Node tests
  void import('node:worker_threads').then(({ parentPort }) => {
    if (!parentPort) return;
    parentPort.on('message', (msg: WorkerRpcRequest) => {
      void controller.handleRpc(msg).then((resp) => {
        parentPort.postMessage(resp);
      });
    });
  });
}
