import {
  createRuntimeError,
  isSameStateIdentity,
  isolateKeyOf,
  PROTOCOL_LIMITS,
  validateRenderInstruction,
  validateStateIdentity,
  type AsyncResourcePatch,
  type EventDispatch,
  type ProgramUpdate,
  type RenderInstruction,
  type RuntimeError,
  type RuntimeLimits,
  type StateIdentity,
} from '../../protocol/index.ts';
import type { WorkerRequest, WorkerResponse } from './sandbox.worker.ts';

type WorkerPayload = WorkerRequest extends infer U ? (U extends WorkerRequest ? Omit<U, 'id'> : never) : never;

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (err: RuntimeError) => void;
  timer: ReturnType<typeof setTimeout>;
  identity: StateIdentity;
}

/**
 * Browser main-thread client communicating with the Dedicated Web Worker running QuickJS-NG WASM.
 * Enforces defense-in-depth re-validation of every `RenderInstruction` received from the worker.
 */
export class SandboxWorkerClient {
  private worker: Worker | null = null;
  private reqId = 1;
  private pending = new Map<number, PendingCall>();
  private disposedKeys = new Set<string>();
  private activeIdentities = new Map<string, StateIdentity>();
  public workerGeneration = 0;

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    this.workerGeneration += 1;
    const w = new Worker(new URL('./sandbox.worker.ts', import.meta.url), { type: 'module' });
    w.addEventListener('message', (ev: MessageEvent<WorkerResponse>) => {
      const res = ev.data;
      const entry = this.pending.get(res.id);
      if (!entry) return;
      clearTimeout(entry.timer);
      this.pending.delete(res.id);
      if (res.ok) entry.resolve(res.data);
      else entry.reject(res.error);
    });
    w.addEventListener('error', (err) => {
      this.resetWorker(`Worker fatal error: ${err.message}`);
    });
    this.worker = w;
    return w;
  }

  private resetWorker(reason: string): void {
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    for (const key of this.activeIdentities.keys()) this.disposedKeys.add(key);
    this.activeIdentities.clear();
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(
        createRuntimeError({
          identity: p.identity,
          errorCode: 'WORKER_CRASHED',
          message: reason,
          severity: 'fatal_worker',
          preservedLastValid: false,
        }),
      );
    }
    this.pending.clear();
  }

  private call<T>(payload: WorkerPayload, identity: StateIdentity, watchdogMs: number = PROTOCOL_LIMITS.workerWatchdogMs): Promise<T> {
    const worker = this.ensureWorker();
    const id = this.reqId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.resetWorker(`Worker watchdog triggered after ${watchdogMs}ms`);
        reject(
          createRuntimeError({
            identity,
            errorCode: 'EXECUTION_TIMEOUT',
            message: `Worker watchdog triggered after ${watchdogMs}ms`,
            severity: 'fatal_message',
            preservedLastValid: false,
          }),
        );
      }, watchdogMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer, identity });
      worker.postMessage({ ...payload, id } as WorkerRequest);
    });
  }

  async init(identity: StateIdentity, limits?: RuntimeLimits): Promise<void> {
    await this.call<{ ready: boolean }>({ type: 'init', limits }, identity, 5000);
  }

  private requireCanonicalIdentity(identity: StateIdentity): { key: string; identity: StateIdentity } {
    const idCheck = validateStateIdentity(identity);
    if (!idCheck.ok) {
      throw createRuntimeError({
        identity,
        errorCode: idCheck.code,
        message: idCheck.reason,
      });
    }
    const canonical = Object.freeze(idCheck.value);
    return { key: isolateKeyOf(canonical), identity: canonical };
  }

  private validateReturnedInstruction(raw: RenderInstruction, expectedIdentity: StateIdentity): RenderInstruction {
    const expected = this.requireCanonicalIdentity(expectedIdentity);
    const valid = validateRenderInstruction(raw);
    if (!valid.ok) {
      throw createRuntimeError({
        identity: expected.identity,
        errorCode: valid.code,
        message: `Host rejected malformed RenderInstruction: ${valid.reason}`,
      });
    }
    if (!isSameStateIdentity(valid.value.identity, expected.identity)) {
      throw createRuntimeError({
        identity: expected.identity,
        errorCode: 'MESSAGE_ISOLATION_VIOLATION',
        message: 'Host rejected RenderInstruction with mismatched StateIdentity.',
      });
    }
    return valid.value;
  }

  async loadProgram(update: ProgramUpdate, limits?: RuntimeLimits): Promise<RenderInstruction> {
    const { key, identity } = this.requireCanonicalIdentity(update.identity);
    if (this.disposedKeys.has(key)) {
      throw createRuntimeError({
        identity,
        errorCode: 'MESSAGE_DISPOSED',
        message: `Isolate "${key}" was disposed and cannot accept updates.`,
      });
    }
    const raw = await this.call<RenderInstruction>(
      { type: 'loadProgram', update: { ...update, identity }, limits },
      identity,
      5000,
    );
    const validated = this.validateReturnedInstruction(raw, identity);
    this.activeIdentities.set(key, identity);
    return validated;
  }

  async dispatchEvent(dispatch: EventDispatch): Promise<RenderInstruction> {
    const { key, identity } = this.requireCanonicalIdentity(dispatch.identity);
    if (this.disposedKeys.has(key)) {
      throw createRuntimeError({
        identity,
        errorCode: 'MESSAGE_DISPOSED',
        message: `Isolate "${key}" was disposed and cannot accept events.`,
      });
    }
    const raw = await this.call<RenderInstruction>(
      { type: 'dispatchEvent', dispatch: { ...dispatch, identity } },
      identity,
    );
    return this.validateReturnedInstruction(raw, identity);
  }

  async patchAsyncResource(patch: AsyncResourcePatch): Promise<RenderInstruction | null> {
    const { key, identity } = this.requireCanonicalIdentity(patch.identity);
    if (this.disposedKeys.has(key)) {
      throw createRuntimeError({
        identity,
        errorCode: 'MESSAGE_DISPOSED',
        message: `Isolate "${key}" was disposed and cannot accept async resources.`,
      });
    }
    const raw = await this.call<RenderInstruction | null>(
      { type: 'patchAsyncResource', patch: { ...patch, identity } },
      identity,
    );
    if (!raw) return null;
    return this.validateReturnedInstruction(raw, identity);
  }

  async dispose(identity: StateIdentity): Promise<void> {
    const idCheck = validateStateIdentity(identity);
    if (!idCheck.ok) {
      throw createRuntimeError({
        identity,
        errorCode: idCheck.code,
        message: idCheck.reason,
      });
    }
    const canonical = Object.freeze(idCheck.value);
    const key = isolateKeyOf(canonical);
    this.disposedKeys.add(key);
    this.activeIdentities.delete(key);
    if (!this.worker) return;
    try {
      await this.call<boolean>({ type: 'dispose', identity: canonical }, canonical, 1000);
    } catch {
      // ignore if worker already recycled
    }
  }

  terminate(): void {
    this.resetWorker('Client terminated by host');
  }
}
