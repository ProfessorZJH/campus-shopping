import {
  LIMITS,
  type AsyncResourcePatch,
  type EventDispatch,
  type ProgramUpdate,
  type RenderInstruction,
  type RuntimeLimits,
  type SandboxError,
} from '../shared/protocol.ts';
import { validateRenderTree } from '../shared/validator.ts';
import type { WorkerRequest, WorkerResponse } from './sandbox.worker.ts';

type WorkerRequestPayload = WorkerRequest extends infer U
  ? U extends WorkerRequest
    ? Omit<U, 'id'>
    : never
  : never;

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (err: SandboxError) => void;
  timer: ReturnType<typeof setTimeout>;
  messageId: string;
}

/**
 * Browser main-thread RPC client talking to the Dedicated Web Worker running QuickJS-NG WASM.
 * Performs host-side defense-in-depth re-validation of all RenderInstructions coming back from
 * the worker and enforces a hard watchdog timeout that terminates & respawns a wedged worker.
 */
export class SandboxWorkerClient {
  private worker: Worker | null = null;
  private reqId = 1;
  private pending = new Map<number, PendingCall>();
  private disposedMessageIds = new Set<string>();
  private highestCommittedVersion = new Map<string, number>();
  public workerGeneration = 0;
  public lastInitMs = 0;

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
      if (res.ok) {
        entry.resolve(res.data);
      } else {
        entry.reject(res.error);
      }
    });
    w.addEventListener('error', (err) => {
      this.resetWorker('WORKER_CRASHED', `Worker fatal error: ${err.message}`);
    });
    this.worker = w;
    return w;
  }

  private resetWorker(code: SandboxError['code'], reason: string): void {
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    // Mark all previously active messages as disposed on worker crash so stale traffic cannot silently revive them
    for (const msgId of this.highestCommittedVersion.keys()) {
      this.disposedMessageIds.add(msgId);
    }
    this.highestCommittedVersion.clear();
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject({ code, message: reason, messageId: p.messageId, preservedLastValid: false });
    }
    this.pending.clear();
  }

  /**
   * Simulates a worker crash / watchdog recovery cycle (for browser recovery testing).
   */
  simulateWorkerCrashForTest(): void {
    this.resetWorker('WORKER_CRASHED', 'Worker crashed and reset by host');
  }

  private call<T>(
    payload: WorkerRequestPayload,
    messageId: string,
    watchdogMs: number = LIMITS.workerWatchdogMs,
  ): Promise<T> {
    const worker = this.ensureWorker();
    const id = this.reqId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.resetWorker('EXECUTION_TIMEOUT', `Worker watchdog triggered after ${watchdogMs}ms`);
        reject({
          code: 'EXECUTION_TIMEOUT',
          message: `Worker watchdog triggered after ${watchdogMs}ms`,
          messageId,
        } satisfies SandboxError);
      }, watchdogMs);

      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
        messageId,
      });

      worker.postMessage({ ...payload, id } as WorkerRequest);
    });
  }

  async init(limits?: RuntimeLimits): Promise<number> {
    const t0 = performance.now();
    await this.call<{ ready: boolean }>({ type: 'init', limits }, 'init', 5000);
    this.lastInitMs = Number((performance.now() - t0).toFixed(2));
    return this.lastInitMs;
  }

  private hostRevalidate(inst: RenderInstruction): RenderInstruction {
    const check = validateRenderTree(inst.tree);
    if (!check.ok) {
      throw {
        code: check.code,
        message: check.reason,
        messageId: inst.messageId,
        programVersion: inst.programVersion,
      } satisfies SandboxError;
    }
    return { ...inst, tree: check.value };
  }

  async loadProgram(update: ProgramUpdate, limits?: RuntimeLimits): Promise<RenderInstruction> {
    if (this.disposedMessageIds.has(update.messageId)) {
      throw {
        code: 'MESSAGE_DISPOSED',
        message: `Message "${update.messageId}" was disposed on host client`,
        messageId: update.messageId,
        programVersion: update.programVersion,
        preservedLastValid: false,
      } satisfies SandboxError;
    }
    const inst = await this.call<RenderInstruction>(
      { type: 'loadProgram', update, limits },
      update.messageId,
      2000,
    );
    const validated = this.hostRevalidate(inst);
    const prevVer = this.highestCommittedVersion.get(update.messageId) ?? 0;
    if (validated.programVersion < prevVer) {
      throw {
        code: 'VERSION_REGRESSION',
        message: `Dropped late worker response v${validated.programVersion} < committed v${prevVer}`,
        messageId: update.messageId,
        programVersion: validated.programVersion,
        activeProgramVersion: prevVer,
        preservedLastValid: true,
      } satisfies SandboxError;
    }
    this.highestCommittedVersion.set(update.messageId, validated.programVersion);
    return validated;
  }

  async dispatchEvent(dispatch: EventDispatch): Promise<RenderInstruction> {
    if (this.disposedMessageIds.has(dispatch.messageId)) {
      throw {
        code: 'MESSAGE_DISPOSED',
        message: `Message "${dispatch.messageId}" was disposed`,
        messageId: dispatch.messageId,
        programVersion: dispatch.programVersion,
        preservedLastValid: false,
      } satisfies SandboxError;
    }
    const inst = await this.call<RenderInstruction>(
      { type: 'dispatchEvent', dispatch },
      dispatch.messageId,
      1000,
    );
    return this.hostRevalidate(inst);
  }

  async patchAsyncResource(patch: AsyncResourcePatch): Promise<RenderInstruction | null> {
    if (this.disposedMessageIds.has(patch.messageId)) {
      throw {
        code: 'MESSAGE_DISPOSED',
        message: `Message "${patch.messageId}" was disposed`,
        messageId: patch.messageId,
        preservedLastValid: false,
      } satisfies SandboxError;
    }
    const inst = await this.call<RenderInstruction | null>(
      { type: 'patchAsyncResource', patch },
      patch.messageId,
      1000,
    );
    return inst ? this.hostRevalidate(inst) : null;
  }

  async getState(messageId: string): Promise<Record<string, unknown> | null> {
    return this.call<Record<string, unknown> | null>({ type: 'getState', messageId }, messageId, 1000);
  }

  async disposeMessage(messageId: string): Promise<boolean> {
    this.disposedMessageIds.add(messageId);
    this.highestCommittedVersion.delete(messageId);
    if (!this.worker) return false;
    return this.call<boolean>({ type: 'disposeMessage', messageId }, messageId, 1000);
  }

  async evalSecurityProbe(
    messageId: string,
    code: string,
    limits?: RuntimeLimits,
  ): Promise<unknown> {
    return this.call<unknown>(
      { type: 'evalSecurityProbe', messageId, code, limits },
      messageId,
      1000,
    );
  }

  terminate(): void {
    this.resetWorker('RUNTIME_ERROR', 'Worker terminated by host');
  }
}
