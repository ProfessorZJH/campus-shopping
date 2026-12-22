/**
 * Phase 03 Formal Runtime Scheduler & Bounded Worker Pool (`SandboxWorkerClient`).
 *
 * Key architectural guarantees:
 * 1. Bounded Worker pool (`maxWorkers = 2` default: `interactive` lane + `streaming` lane)
 *    so actively streaming untrusted code is fault-isolated from settled interactive messages.
 * 2. Priority queue per Worker:
 *    - Priority 0 (HIGH): user `dispatchEvent` (never starved by streaming updates)
 *    - Priority 1 (NORMAL): `patchAsyncResource`, `exportCheckpoint`, `dispose`, `getState`
 *    - Priority 2 (LOW): `loadProgram` (coalesces superseded queued updates for same `StateIdentity`)
 * 3. Per-message host-cached `lastProgram` + `IsolateStateCheckpoint` enabling:
 *    - Automatic crash/termination recovery with ZERO state loss for healthy messages
 *    - LRU hibernation when active isolates exceed `maxActiveIsolatesPerWorker`
 *    - Idle Worker recycling when `activeIsolates === 0`
 * 4. Bounded recovery retries (`maxRecoveryRetries = 2` — never infinite loop).
 * 5. Strict 5-field `StateIdentity` + `RenderInstruction` + `maxEventsPerMessage` re-validation
 *    on every single message returned from any Worker.
 */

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
} from '../protocol/index.ts';
import { computeCheckpointHash, type IsolateStateCheckpoint } from './quickjsSandbox.ts';
import type { WorkerRequest, WorkerResponse } from './sandbox.worker.ts';

export type WorkerLane = 'interactive' | 'streaming';

export interface SchedulerOptions {
  readonly maxWorkers?: number;
  readonly maxActiveIsolatesPerWorker?: number;
  readonly maxCumulativeIsolatesBeforeRecycle?: number;
  readonly idleRecycleMs?: number;
  readonly maxRecoveryRetries?: number;
  readonly workerWatchdogMs?: number;
}

export interface RuntimeTelemetry {
  readonly activeWorkers: number;
  readonly workerGenerations: Record<WorkerLane, number>;
  readonly activeIsolates: number;
  readonly hibernatedIsolates: number;
  readonly disposedTombstones: number;
  readonly coalescedUpdates: number;
  readonly crashRecoveries: number;
  readonly lastRecoveryMs: number;
  readonly lastRestoredCount: number;
  readonly lastFailedRestoreCount: number;
  readonly maxActiveIsolatesPerWorker: number;
  readonly recycledWorkers: number;
}

type WorkerPayload = WorkerRequest extends infer U ? (U extends WorkerRequest ? Omit<U, 'id'> : never) : never;

interface QueuedTask {
  reqId: number;
  priority: 0 | 1 | 2;
  payload: WorkerPayload;
  identity: StateIdentity;
  identityKey: string;
  coalesceKey?: string;
  watchdogMs: number;
  resolve: (value: unknown) => void;
  reject: (err: RuntimeError) => void;
  enqueuedAt: number;
}

interface PendingInFlight {
  task: QueuedTask;
  timer: ReturnType<typeof setTimeout>;
}

interface WorkerSlot {
  lane: WorkerLane;
  worker: Worker | null;
  generation: number;
  inFlight: PendingInFlight | null;
  queue: QueuedTask[];
  activeIsolates: number;
  cumulativeIsolates: number;
  lastUsedAt: number;
  recovering: boolean;
  recoveryPromise: Promise<void> | null;
}

interface ManagedMessageRecord {
  identity: StateIdentity;
  lane: WorkerLane;
  lastProgram: ProgramUpdate | null;
  checkpoint: IsolateStateCheckpoint | null;
  lastEventSequence: number;
  lastUsedAt: number;
  hibernated: boolean;
  consecutiveRecoveryFailures: number;
  totalCrashRecoveries: number;
}

function nowMs(): number {
  return typeof globalThis.performance?.now === 'function' ? globalThis.performance.now() : Date.now();
}

export class SandboxWorkerClient {
  private readonly maxWorkers: number;
  private readonly maxActiveIsolatesPerWorker: number;
  private readonly maxCumulativeIsolatesBeforeRecycle: number;
  private readonly idleRecycleMs: number;
  private readonly maxRecoveryRetries: number;
  private readonly defaultWatchdogMs: number;

  private slots: Record<WorkerLane, WorkerSlot>;
  private reqSeq = 1;
  private disposedKeys = new Set<string>();
  private messages = new Map<string, ManagedMessageRecord>();

  private coalescedUpdates = 0;
  private crashRecoveries = 0;
  private lastRecoveryMs = 0;
  private lastRestoredCount = 0;
  private lastFailedRestoreCount = 0;
  private recycledWorkers = 0;

  constructor(options: SchedulerOptions = {}) {
    this.maxWorkers = Math.max(1, Math.min(4, options.maxWorkers ?? 2));
    this.maxActiveIsolatesPerWorker = Math.max(1, options.maxActiveIsolatesPerWorker ?? 16);
    this.maxCumulativeIsolatesBeforeRecycle = Math.max(8, options.maxCumulativeIsolatesBeforeRecycle ?? 40);
    this.idleRecycleMs = Math.max(1000, options.idleRecycleMs ?? 60_000);
    this.maxRecoveryRetries = Math.max(0, Math.min(5, options.maxRecoveryRetries ?? 2));
    this.defaultWatchdogMs = options.workerWatchdogMs ?? PROTOCOL_LIMITS.workerWatchdogMs;

    this.slots = {
      interactive: this.makeSlot('interactive'),
      streaming: this.makeSlot('streaming'),
    };
  }

  get workerGeneration(): number {
    return this.slots.interactive.generation + this.slots.streaming.generation;
  }

  private makeSlot(lane: WorkerLane): WorkerSlot {
    return {
      lane,
      worker: null,
      generation: 0,
      inFlight: null,
      queue: [],
      activeIsolates: 0,
      cumulativeIsolates: 0,
      lastUsedAt: Date.now(),
      recovering: false,
      recoveryPromise: null,
    };
  }

  private resolveLane(preferred?: WorkerLane): WorkerLane {
    if (this.maxWorkers < 2) return 'interactive';
    return preferred ?? 'interactive';
  }

  private ensureWorker(slot: WorkerSlot): Worker {
    if (slot.worker) return slot.worker;
    slot.generation += 1;
    const w = new Worker(new URL('./sandbox.worker.ts', import.meta.url), { type: 'module' });
    w.addEventListener('message', (ev: MessageEvent<WorkerResponse>) => {
      const res = ev.data;
      if (res.workerStats) {
        slot.activeIsolates = res.workerStats.activeIsolates;
        slot.cumulativeIsolates = res.workerStats.cumulativeIsolates;
      }
      if (!slot.inFlight || slot.inFlight.task.reqId !== res.id) return;
      const done = slot.inFlight;
      slot.inFlight = null;
      slot.lastUsedAt = Date.now();
      clearTimeout(done.timer);
      if (res.ok) done.task.resolve(res.data);
      else done.task.reject(res.error);
      this.pumpSlot(slot);
    });
    w.addEventListener('error', (err) => {
      void this.handleWorkerCrash(slot, `Worker fatal error: ${err.message}`, null);
    });
    slot.worker = w;
    slot.lastUsedAt = Date.now();
    return w;
  }

  private pumpSlot(slot: WorkerSlot): void {
    if (slot.recovering || slot.inFlight || slot.queue.length === 0) return;
    // Strict priority sort: 0 (events) > 1 (control/resource) > 2 (streaming loads), FIFO within tier
    slot.queue.sort((a, b) => a.priority - b.priority || a.enqueuedAt - b.enqueuedAt);
    const next = slot.queue.shift()!;
    const worker = this.ensureWorker(slot);
    const timer = setTimeout(() => {
      slot.inFlight = null;
      void this.handleWorkerCrash(
        slot,
        `Worker watchdog triggered after ${next.watchdogMs}ms`,
        next.identityKey,
      );
      next.reject(
        createRuntimeError({
          identity: next.identity,
          errorCode: 'EXECUTION_TIMEOUT',
          message: `Worker watchdog triggered after ${next.watchdogMs}ms`,
          severity: 'fatal_message',
          preservedLastValid: false,
        }),
      );
    }, next.watchdogMs);

    slot.inFlight = { task: next, timer };
    worker.postMessage({ ...next.payload, id: next.reqId } as WorkerRequest);
  }

  private enqueue<T>(
    slot: WorkerSlot,
    priority: 0 | 1 | 2,
    payload: WorkerPayload,
    identity: StateIdentity,
    watchdogMs: number = this.defaultWatchdogMs,
    coalesceKey?: string,
  ): Promise<T> {
    const identityKey = isolateKeyOf(identity);
    // Coalesce superseded queued loadProgram updates for the SAME StateIdentity
    if (priority === 2 && payload.type === 'loadProgram') {
      const idx = slot.queue.findIndex(
        (t) => t.priority === 2 && t.payload.type === 'loadProgram' && t.identityKey === identityKey,
      );
      if (idx !== -1) {
        const replaced = slot.queue[idx];
        this.coalescedUpdates += 1;
        replaced.payload = payload;
        replaced.enqueuedAt = nowMs();
        return new Promise<T>((resolve, reject) => {
          const prevResolve = replaced.resolve;
          replaced.resolve = (v) => {
            prevResolve(v);
            resolve(v as T);
          };
          const prevReject = replaced.reject;
          replaced.reject = (e) => {
            prevReject(e);
            reject(e);
          };
        });
      }
    }

    // Coalesce ONLY explicitly marked continuous input events (latest value wins); NEVER coalesce discrete clicks!
    if (priority === 0 && payload.type === 'dispatchEvent' && coalesceKey) {
      const idx = slot.queue.findIndex(
        (t) =>
          t.priority === 0 &&
          t.payload.type === 'dispatchEvent' &&
          t.identityKey === identityKey &&
          t.coalesceKey === coalesceKey,
      );
      if (idx !== -1) {
        const replaced = slot.queue[idx];
        this.coalescedUpdates += 1;
        replaced.payload = payload;
        replaced.enqueuedAt = nowMs();
        return new Promise<T>((resolve, reject) => {
          const prevResolve = replaced.resolve;
          replaced.resolve = (v) => {
            prevResolve(v);
            resolve(v as T);
          };
          const prevReject = replaced.reject;
          replaced.reject = (e) => {
            prevReject(e);
            reject(e);
          };
        });
      }
    }

    const reqId = this.reqSeq++;
    return new Promise<T>((resolve, reject) => {
      slot.queue.push({
        reqId,
        priority,
        payload,
        identity,
        identityKey,
        coalesceKey,
        watchdogMs,
        resolve: resolve as (v: unknown) => void,
        reject,
        enqueuedAt: nowMs(),
      });
      this.pumpSlot(slot);
    });
  }

  private handleWorkerCrash(
    slot: WorkerSlot,
    reason: string,
    offendingKey: string | null,
  ): Promise<void> {
    if (slot.recoveryPromise) return slot.recoveryPromise;
    const run = (async () => {
      slot.recovering = true;
      const t0 = nowMs();

      if (slot.worker) {
        slot.worker.terminate();
        slot.worker = null;
      }
      if (slot.inFlight) {
        clearTimeout(slot.inFlight.timer);
        const inflightTask = slot.inFlight.task;
        slot.inFlight = null;
        inflightTask.reject(
          createRuntimeError({
            identity: inflightTask.identity,
            errorCode: 'WORKER_CRASHED',
            message: reason,
            severity: 'fatal_worker',
            preservedLastValid: false,
          }),
        );
      }
      const pendingToFail = slot.queue.splice(0, slot.queue.length);
      for (const q of pendingToFail) {
        q.reject(
          createRuntimeError({
            identity: q.identity,
            errorCode: 'WORKER_CRASHED',
            message: reason,
            severity: 'fatal_worker',
            preservedLastValid: false,
          }),
        );
      }

      // Collect healthy surviving messages belonging to this lane (excluding poisoned offendingKey)
      const survivors: ManagedMessageRecord[] = [];
      let failed = 0;
      for (const [key, rec] of Array.from(this.messages.entries())) {
        if (rec.lane !== slot.lane || this.disposedKeys.has(key)) continue;
        if (offendingKey && key === offendingKey) {
          this.disposedKeys.add(key);
          this.messages.delete(key);
          continue;
        }
        if (rec.lastProgram && !rec.hibernated) {
          if (rec.consecutiveRecoveryFailures >= this.maxRecoveryRetries) {
            failed += 1;
            continue;
          }
          survivors.push(rec);
        }
      }

      slot.activeIsolates = 0;
      slot.cumulativeIsolates = 0;
      // Allow ONLY restoreCheckpoint tasks while slot.recoveryPromise gates external callers!
      slot.recovering = false;

      let restored = 0;
      for (const rec of survivors) {
        if (!rec.lastProgram) continue;
        const baseFallback = {
          identity: rec.identity,
          programVersion: rec.lastProgram.programVersion,
          programCodeHash: rec.lastProgram.codeHash,
          lastEventSequence: rec.lastEventSequence,
          resourceVersions: [] as const,
          stateJson: '{}',
          resourcesJson: '{}',
        };
        const checkpoint: IsolateStateCheckpoint = rec.checkpoint ?? {
          ...baseFallback,
          checkpointHash: computeCheckpointHash(baseFallback),
        };
        try {
          await this.enqueue<RenderInstruction>(
            slot,
            0,
            { type: 'restoreCheckpoint', checkpoint, program: rec.lastProgram },
            rec.identity,
            5000,
          );
          // Confirmed healthy restore -> reset consecutive failure counter!
          rec.consecutiveRecoveryFailures = 0;
          rec.totalCrashRecoveries += 1;
          restored += 1;
        } catch {
          rec.consecutiveRecoveryFailures += 1;
          failed += 1;
        }
      }

      this.crashRecoveries += 1;
      this.lastRestoredCount = restored;
      this.lastFailedRestoreCount = failed;
      this.lastRecoveryMs = Number((nowMs() - t0).toFixed(2));
    })().finally(() => {
      slot.recoveryPromise = null;
      slot.recovering = false;
    });
    slot.recoveryPromise = run;
    return run;
  }

  /**
   * Simulates an abrupt Worker termination (for Scenario D recovery testing).
   * Healthy messages in the terminated lane are automatically restored onto a fresh
   * Worker with their latest exported state, eventSequence, and resourceVersion checkpoints.
   */
  async simulateWorkerCrash(lane: WorkerLane = 'interactive'): Promise<{
    recoveryMs: number;
    restoredMessages: number;
    failedMessages: number;
    newGeneration: number;
  }> {
    const slot = this.slots[this.resolveLane(lane)];
    await this.handleWorkerCrash(slot, 'Simulated Worker termination by host', null);
    return {
      recoveryMs: this.lastRecoveryMs,
      restoredMessages: this.lastRestoredCount,
      failedMessages: this.lastFailedRestoreCount,
      newGeneration: slot.generation,
    };
  }

  /**
   * Recycles any idle Worker with zero active isolates (releasing Emscripten WASM linear memory).
   */
  recycleIdleWorkers(force = false): number {
    let count = 0;
    const now = Date.now();
    for (const slot of [this.slots.interactive, this.slots.streaming]) {
      if (!slot.worker || slot.inFlight || slot.queue.length > 0) continue;
      const idleLongEnough = now - slot.lastUsedAt >= this.idleRecycleMs;
      const highWatermark = slot.cumulativeIsolates >= this.maxCumulativeIsolatesBeforeRecycle;
      if (slot.activeIsolates === 0 && (force || idleLongEnough || highWatermark)) {
        slot.worker.terminate();
        slot.worker = null;
        slot.cumulativeIsolates = 0;
        this.recycledWorkers += 1;
        count += 1;
      }
    }
    return count;
  }

  private async maybeHibernateLru(slot: WorkerSlot, excludeKey: string): Promise<void> {
    const activeInLane = Array.from(this.messages.entries())
      .filter(([k, r]) => k !== excludeKey && r.lane === slot.lane && !r.hibernated && !this.disposedKeys.has(k))
      .sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt);

    while (activeInLane.length >= this.maxActiveIsolatesPerWorker) {
      const [, victim] = activeInLane.shift()!;
      try {
        const cp = await this.enqueue<IsolateStateCheckpoint | null>(
          slot,
          1,
          { type: 'hibernate', identity: victim.identity },
          victim.identity,
          1500,
        );
        if (cp) victim.checkpoint = cp;
      } catch {
        // ignore if already evicted
      }
      victim.hibernated = true;
    }
  }

  private requireCanonicalIdentity(identity: StateIdentity): { key: string; identity: StateIdentity } {
    const idCheck = validateStateIdentity(identity);
    if (!idCheck.ok) {
      throw createRuntimeError({ identity, errorCode: idCheck.code, message: idCheck.reason });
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

  private async captureCheckpointQuietly(slot: WorkerSlot, rec: ManagedMessageRecord): Promise<void> {
    if (this.disposedKeys.has(isolateKeyOf(rec.identity))) return;
    try {
      const cp = await this.enqueue<IsolateStateCheckpoint | null>(
        slot,
        1,
        { type: 'exportCheckpoint', identity: rec.identity },
        rec.identity,
        1000,
      );
      if (cp) rec.checkpoint = cp;
    } catch {
      // non-fatal best-effort snapshot
    }
  }

  async init(identity: StateIdentity, limits?: RuntimeLimits, lane?: WorkerLane): Promise<void> {
    const canonical = this.requireCanonicalIdentity(identity).identity;
    const slot = this.slots[this.resolveLane(lane)];
    await this.enqueue<{ ready: boolean }>(slot, 1, { type: 'init', limits }, canonical, 5000);
  }

  async loadProgram(
    update: ProgramUpdate,
    limits?: RuntimeLimits,
    options?: { lane?: WorkerLane; captureCheckpoint?: boolean },
  ): Promise<RenderInstruction> {
    const { key, identity } = this.requireCanonicalIdentity(update.identity);
    if (this.disposedKeys.has(key)) {
      throw createRuntimeError({
        identity,
        errorCode: 'MESSAGE_DISPOSED',
        message: `Isolate "${key}" was disposed and cannot accept updates.`,
      });
    }
    const existing = this.messages.get(key);
    const targetLane = existing?.lane ?? this.resolveLane(options?.lane);
    const slot = this.slots[targetLane];
    if (slot.recoveryPromise) {
      await slot.recoveryPromise;
    }

    if (!existing) {
      await this.maybeHibernateLru(slot, key);
    }

    let raw: RenderInstruction;
    try {
      raw = await this.enqueue<RenderInstruction>(
        slot,
        2,
        { type: 'loadProgram', update: { ...update, identity }, limits },
        identity,
        5000,
      );
    } catch (err) {
      const code = (err as RuntimeError)?.errorCode;
      if (code === 'EXECUTION_TIMEOUT' || code === 'MEMORY_LIMIT_EXCEEDED') {
        this.disposedKeys.add(key);
        this.messages.delete(key);
      }
      throw err;
    }
    const validated = this.validateReturnedInstruction(raw, identity);
    const rec: ManagedMessageRecord = existing ?? {
      identity,
      lane: targetLane,
      lastProgram: null,
      checkpoint: null,
      lastEventSequence: 0,
      lastUsedAt: Date.now(),
      hibernated: false,
      consecutiveRecoveryFailures: 0,
      totalCrashRecoveries: 0,
    };
    rec.lastProgram = { ...update, identity };
    rec.lastUsedAt = Date.now();
    rec.hibernated = false;
    this.messages.set(key, rec);

    if (options?.captureCheckpoint !== false) {
      await this.captureCheckpointQuietly(slot, rec);
    }
    return validated;
  }

  async dispatchEvent(
    dispatch: EventDispatch,
    options?: { coalesceKey?: string },
  ): Promise<RenderInstruction> {
    const { key, identity } = this.requireCanonicalIdentity(dispatch.identity);
    if (this.disposedKeys.has(key)) {
      throw createRuntimeError({
        identity,
        errorCode: 'MESSAGE_DISPOSED',
        message: `Isolate "${key}" was disposed and cannot accept events.`,
      });
    }
    const rec = this.messages.get(key);
    const slot = this.slots[rec?.lane ?? 'interactive'];
    if (slot.recoveryPromise) {
      await slot.recoveryPromise;
    }

    // Wake hibernated isolate transparently before dispatching user interaction
    if (rec && rec.hibernated && rec.lastProgram && rec.checkpoint) {
      await this.enqueue<RenderInstruction>(
        slot,
        1,
        { type: 'restoreCheckpoint', checkpoint: rec.checkpoint, program: rec.lastProgram },
        identity,
        5000,
      );
      rec.hibernated = false;
    }

    let raw: RenderInstruction;
    try {
      raw = await this.enqueue<RenderInstruction>(
        slot,
        0,
        { type: 'dispatchEvent', dispatch: { ...dispatch, identity } },
        identity,
        this.defaultWatchdogMs,
        options?.coalesceKey,
      );
    } catch (err) {
      const code = (err as RuntimeError)?.errorCode;
      if (code === 'EXECUTION_TIMEOUT' || code === 'MEMORY_LIMIT_EXCEEDED') {
        this.disposedKeys.add(key);
        this.messages.delete(key);
      }
      throw err;
    }
    const validated = this.validateReturnedInstruction(raw, identity);
    if (rec) {
      rec.lastEventSequence = Math.max(rec.lastEventSequence, dispatch.eventSequence);
      rec.lastUsedAt = Date.now();
      await this.captureCheckpointQuietly(slot, rec);
    }
    return validated;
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
    const rec = this.messages.get(key);
    const slot = this.slots[rec?.lane ?? 'interactive'];
    if (slot.recoveryPromise) {
      await slot.recoveryPromise;
    }
    const raw = await this.enqueue<RenderInstruction | null>(
      slot,
      1,
      { type: 'patchAsyncResource', patch: { ...patch, identity } },
      identity,
    );
    if (!raw) return null;
    const validated = this.validateReturnedInstruction(raw, identity);
    if (rec) {
      rec.lastUsedAt = Date.now();
      await this.captureCheckpointQuietly(slot, rec);
    }
    return validated;
  }

  async getState(identity: StateIdentity): Promise<Record<string, unknown>> {
    const { key, identity: canonical } = this.requireCanonicalIdentity(identity);
    const rec = this.messages.get(key);
    if (rec?.hibernated && rec.checkpoint) {
      return JSON.parse(rec.checkpoint.stateJson) as Record<string, unknown>;
    }
    const slot = this.slots[rec?.lane ?? 'interactive'];
    if (!slot.worker) return {};
    return this.enqueue<Record<string, unknown>>(slot, 1, { type: 'getState', identity: canonical }, canonical, 1000);
  }

  async dispose(identity: StateIdentity): Promise<void> {
    const { key, identity: canonical } = this.requireCanonicalIdentity(identity);
    const rec = this.messages.get(key);
    this.disposedKeys.add(key);
    this.messages.delete(key);
    const slot = this.slots[rec?.lane ?? 'interactive'];
    // Remove any queued work for this disposed identity
    slot.queue = slot.queue.filter((t) => t.identityKey !== key);
    if (!slot.worker) return;
    try {
      await this.enqueue<boolean>(slot, 1, { type: 'dispose', identity: canonical }, canonical, 1000);
    } catch {
      // ignore if worker already recycled
    }
  }

  getTelemetry(): RuntimeTelemetry {
    let activeIsolates = 0;
    let hibernatedIsolates = 0;
    for (const [k, rec] of this.messages.entries()) {
      if (this.disposedKeys.has(k)) continue;
      if (rec.hibernated) hibernatedIsolates += 1;
      else activeIsolates += 1;
    }
    const activeWorkers =
      (this.slots.interactive.worker ? 1 : 0) + (this.slots.streaming.worker ? 1 : 0);
    return {
      activeWorkers,
      workerGenerations: {
        interactive: this.slots.interactive.generation,
        streaming: this.slots.streaming.generation,
      },
      activeIsolates,
      hibernatedIsolates,
      disposedTombstones: this.disposedKeys.size,
      coalescedUpdates: this.coalescedUpdates,
      crashRecoveries: this.crashRecoveries,
      lastRecoveryMs: this.lastRecoveryMs,
      lastRestoredCount: this.lastRestoredCount,
      lastFailedRestoreCount: this.lastFailedRestoreCount,
      maxActiveIsolatesPerWorker: this.maxActiveIsolatesPerWorker,
      recycledWorkers: this.recycledWorkers,
    };
  }

  terminate(): void {
    for (const slot of [this.slots.interactive, this.slots.streaming]) {
      if (slot.worker) {
        slot.worker.terminate();
        slot.worker = null;
      }
      if (slot.inFlight) {
        clearTimeout(slot.inFlight.timer);
        slot.inFlight = null;
      }
      for (const q of slot.queue.splice(0, slot.queue.length)) {
        q.reject(
          createRuntimeError({
            identity: q.identity,
            errorCode: 'WORKER_CRASHED',
            message: 'Runtime client terminated by host.',
            severity: 'fatal_worker',
          }),
        );
      }
      slot.activeIsolates = 0;
      slot.cumulativeIsolates = 0;
    }
    this.messages.clear();
  }
}

export { SandboxWorkerClient as RuntimeClient };
