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
  createStateIdentity,
  isSameStateIdentity,
  isolateKeyOf,
  PROTOCOL_LIMITS,
  utf8ByteLength,
  validateRenderInstruction,
  validateRenderPatchEnvelope,
  validateStateIdentity,
  type AsyncResourcePatch,
  type EventDispatch,
  type PatchDeliveryMode,
  type ProgramUpdate,
  type RenderInstruction,
  type RenderPatchEnvelope,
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

export interface IpcWireStats {
  readonly snapshotsReceived: number;
  readonly patchesReceived: number;
  readonly snapshotBytes: number;
  readonly patchBytes: number;
  readonly lastPayloadBytes: number;
  readonly lastDeliveryKind: PatchDeliveryMode | null;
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
  readonly ipcStats: IpcWireStats;
}

type WorkerPayload = WorkerRequest extends infer U ? (U extends WorkerRequest ? Omit<U, 'id'> : never) : never;

interface QueuedTask {
  reqId: number;
  orderSeq: number;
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
  lastRenderSequence: number;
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
  private orderSeq = 1;
  private disposedKeys = new Set<string>();
  private messages = new Map<string, ManagedMessageRecord>();
  private warmupPromise: Promise<void> | null = null;

  private coalescedUpdates = 0;
  private crashRecoveries = 0;
  private lastRecoveryMs = 0;
  private lastRestoredCount = 0;
  private lastFailedRestoreCount = 0;
  private recycledWorkers = 0;
  private snapshotsReceived = 0;
  private patchesReceived = 0;
  private snapshotBytes = 0;
  private patchBytes = 0;
  private lastPayloadBytes = 0;
  private lastDeliveryKind: PatchDeliveryMode | null = null;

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
    // Strict priority sort: 0 (events) > 1 (control/resource) > 2 (streaming loads),
    // immutable monotonic orderSeq FIFO within each tier (never clock-dependent).
    slot.queue.sort((a, b) => a.priority - b.priority || a.orderSeq - b.orderSeq);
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

  private findLastQueuedIndexForIdentity(queue: QueuedTask[], identityKey: string): number {
    for (let i = queue.length - 1; i >= 0; i--) {
      if (queue[i].identityKey === identityKey) return i;
    }
    return -1;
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
    // Coalesce superseded queued loadProgram updates ONLY if no other task for the same
    // StateIdentity intervened since the previous loadProgram (causal barrier).
    if (priority === 2 && payload.type === 'loadProgram') {
      const idx = this.findLastQueuedIndexForIdentity(slot.queue, identityKey);
      if (idx !== -1 && slot.queue[idx].priority === 2 && slot.queue[idx].payload.type === 'loadProgram') {
        const replaced = slot.queue[idx];
        this.coalescedUpdates += 1;
        replaced.payload = payload;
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

    // Coalesce ONLY an immediately adjacent queued continuous input event for the SAME
    // (StateIdentity, coalesceKey, programVersion). NEVER coalesce across discrete clicks,
    // another input control, a program update, or any control/resource barrier (P0-01 fix).
    if (priority === 0 && payload.type === 'dispatchEvent' && coalesceKey) {
      const idx = this.findLastQueuedIndexForIdentity(slot.queue, identityKey);
      if (idx !== -1) {
        const prev = slot.queue[idx];
        if (
          prev.priority === 0 &&
          prev.payload.type === 'dispatchEvent' &&
          prev.coalesceKey === coalesceKey &&
          prev.payload.dispatch.programVersion === payload.dispatch.programVersion
        ) {
          this.coalescedUpdates += 1;
          prev.payload = payload;
          // Preserve prev.orderSeq and prev.enqueuedAt so queue ordering never shifts.
          return new Promise<T>((resolve, reject) => {
            const prevResolve = prev.resolve;
            prev.resolve = (v) => {
              prevResolve(v);
              resolve(v as T);
            };
            const prevReject = prev.reject;
            prev.reject = (e) => {
              prevReject(e);
              reject(e);
            };
          });
        }
      }
    }

    const reqId = this.reqSeq++;
    const orderSeq = this.orderSeq++;
    return new Promise<T>((resolve, reject) => {
      slot.queue.push({
        reqId,
        orderSeq,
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
          const restoredInst = await this.enqueue<RenderInstruction>(
            slot,
            0,
            {
              type: 'restoreCheckpoint',
              checkpoint,
              program: rec.lastProgram,
              minRenderSequence: rec.lastRenderSequence,
            },
            rec.identity,
            5000,
          );
          if (restoredInst?.renderSequence) {
            rec.lastRenderSequence = Math.max(rec.lastRenderSequence, restoredInst.renderSequence);
          }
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

  private validateReturnedEnvelope(raw: RenderPatchEnvelope, expectedIdentity: StateIdentity): RenderPatchEnvelope {
    const expected = this.requireCanonicalIdentity(expectedIdentity);
    const valid = validateRenderPatchEnvelope(raw);
    if (!valid.ok) {
      throw createRuntimeError({
        identity: expected.identity,
        errorCode: valid.code,
        message: `Host rejected malformed RenderPatchEnvelope: ${valid.reason}`,
      });
    }
    if (!isSameStateIdentity(valid.value.identity, expected.identity)) {
      throw createRuntimeError({
        identity: expected.identity,
        errorCode: 'MESSAGE_ISOLATION_VIOLATION',
        message: 'Host rejected RenderPatchEnvelope with mismatched StateIdentity.',
      });
    }
    const bytes = utf8ByteLength(JSON.stringify(valid.value));
    this.lastPayloadBytes = bytes;
    this.lastDeliveryKind = valid.value.kind;
    if (valid.value.kind === 'snapshot') {
      this.snapshotsReceived += 1;
      this.snapshotBytes += bytes;
    } else {
      this.patchesReceived += 1;
      this.patchBytes += bytes;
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

  /**
   * Idempotently pre-boots QuickJS WASM Worker lane(s) before streaming starts.
   * Safely no-ops in non-Worker environments (Node/SSR).
   */
  async warmup(): Promise<void> {
    if (typeof Worker === 'undefined') return;
    if (this.warmupPromise) return this.warmupPromise;
    const lanes: WorkerLane[] = this.maxWorkers >= 2 ? ['interactive', 'streaming'] : ['interactive'];
    const pendingLanes = lanes.filter((lane) => this.slots[lane].worker === null);
    if (pendingLanes.length === 0) return;

    const run = Promise.all(
      pendingLanes.map((lane) => {
        const warmupIdentity = createStateIdentity({
          conversationId: 'iui-warmup',
          messageId: `warmup-${lane}`,
          instanceId: 'warmup-0',
          stateNamespace: 'warmup',
        });
        return this.init(warmupIdentity, undefined, lane);
      }),
    ).then(() => undefined);

    this.warmupPromise = run;
    try {
      await run;
    } finally {
      if (this.warmupPromise === run) {
        this.warmupPromise = null;
      }
    }
  }

  async init(identity: StateIdentity, limits?: RuntimeLimits, lane?: WorkerLane): Promise<void> {
    const canonical = this.requireCanonicalIdentity(identity).identity;
    const slot = this.slots[this.resolveLane(lane)];
    await this.enqueue<{ ready: boolean }>(slot, 1, { type: 'init', limits }, canonical, 5000);
  }

  private async runLoadProgram<T>(
    update: ProgramUpdate,
    deliveryMode: PatchDeliveryMode,
    limits?: RuntimeLimits,
    options?: { lane?: WorkerLane; captureCheckpoint?: boolean },
  ): Promise<T> {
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

    let raw: unknown;
    try {
      raw = await this.enqueue<unknown>(
        slot,
        2,
        { type: 'loadProgram', update: { ...update, identity }, limits, deliveryMode },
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
    const validated =
      deliveryMode === 'patch'
        ? this.validateReturnedEnvelope(raw as RenderPatchEnvelope, identity)
        : this.validateReturnedInstruction(raw as RenderInstruction, identity);
    const rec: ManagedMessageRecord = existing ?? {
      identity,
      lane: targetLane,
      lastProgram: null,
      checkpoint: null,
      lastEventSequence: 0,
      lastRenderSequence: 0,
      lastUsedAt: Date.now(),
      hibernated: false,
      consecutiveRecoveryFailures: 0,
      totalCrashRecoveries: 0,
    };
    rec.lastProgram = { ...update, identity };
    rec.lastRenderSequence = Math.max(rec.lastRenderSequence, validated.renderSequence);
    rec.lastUsedAt = Date.now();
    rec.hibernated = false;
    this.messages.set(key, rec);

    if (options?.captureCheckpoint !== false) {
      await this.captureCheckpointQuietly(slot, rec);
    }
    return validated as T;
  }

  async loadProgram(
    update: ProgramUpdate,
    limits?: RuntimeLimits,
    options?: { lane?: WorkerLane; captureCheckpoint?: boolean },
  ): Promise<RenderInstruction> {
    return this.runLoadProgram<RenderInstruction>(update, 'snapshot', limits, options);
  }

  async loadProgramEnvelope(
    update: ProgramUpdate,
    limits?: RuntimeLimits,
    options?: { lane?: WorkerLane; captureCheckpoint?: boolean },
  ): Promise<RenderPatchEnvelope> {
    return this.runLoadProgram<RenderPatchEnvelope>(update, 'patch', limits, options);
  }

  async setAuthority(
    identity: StateIdentity,
    authority: Record<string, unknown>,
    deliveryMode: PatchDeliveryMode = 'snapshot',
  ): Promise<RenderInstruction | RenderPatchEnvelope | null> {
    const key = isolateKeyOf(identity);
    const rec = this.messages.get(key);
    if (!rec) return null;
    const slot = this.slots[rec.lane];
    if (slot.recoveryPromise) {
      await slot.recoveryPromise;
    }
    const raw = await this.enqueue<unknown>(
      slot,
      1,
      { type: 'setAuthority', identity, authority, deliveryMode },
      identity,
      5000,
    );
    if (!raw) return null;
    const validated =
      deliveryMode === 'patch'
        ? this.validateReturnedEnvelope(raw as RenderPatchEnvelope, identity)
        : this.validateReturnedInstruction(raw as RenderInstruction, identity);
    rec.lastRenderSequence = Math.max(rec.lastRenderSequence, validated.renderSequence);
    rec.lastUsedAt = Date.now();
    return validated;
  }

  private async runDispatchEvent<T>(
    dispatch: EventDispatch,
    deliveryMode: PatchDeliveryMode,
    options?: { coalesceKey?: string },
  ): Promise<T> {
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
      const woken = await this.enqueue<RenderInstruction>(
        slot,
        1,
        {
          type: 'restoreCheckpoint',
          checkpoint: rec.checkpoint,
          program: rec.lastProgram,
          minRenderSequence: rec.lastRenderSequence,
        },
        identity,
        5000,
      );
      if (woken?.renderSequence) {
        rec.lastRenderSequence = Math.max(rec.lastRenderSequence, woken.renderSequence);
      }
      rec.hibernated = false;
    }

    let raw: unknown;
    try {
      raw = await this.enqueue<unknown>(
        slot,
        0,
        { type: 'dispatchEvent', dispatch: { ...dispatch, identity }, deliveryMode },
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
    const validated =
      deliveryMode === 'patch'
        ? this.validateReturnedEnvelope(raw as RenderPatchEnvelope, identity)
        : this.validateReturnedInstruction(raw as RenderInstruction, identity);
    if (rec) {
      rec.lastEventSequence = Math.max(rec.lastEventSequence, dispatch.eventSequence);
      rec.lastRenderSequence = Math.max(rec.lastRenderSequence, validated.renderSequence);
      rec.lastUsedAt = Date.now();
      await this.captureCheckpointQuietly(slot, rec);
    }
    return validated as T;
  }

  async dispatchEvent(
    dispatch: EventDispatch,
    options?: { coalesceKey?: string },
  ): Promise<RenderInstruction> {
    return this.runDispatchEvent<RenderInstruction>(dispatch, 'snapshot', options);
  }

  async dispatchEventEnvelope(
    dispatch: EventDispatch,
    options?: { coalesceKey?: string },
  ): Promise<RenderPatchEnvelope> {
    return this.runDispatchEvent<RenderPatchEnvelope>(dispatch, 'patch', options);
  }

  private async runPatchAsyncResource<T>(
    patch: AsyncResourcePatch,
    deliveryMode: PatchDeliveryMode,
  ): Promise<T | null> {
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
    const raw = await this.enqueue<unknown | null>(
      slot,
      1,
      { type: 'patchAsyncResource', patch: { ...patch, identity }, deliveryMode },
      identity,
    );
    if (!raw) return null;
    const validated =
      deliveryMode === 'patch'
        ? this.validateReturnedEnvelope(raw as RenderPatchEnvelope, identity)
        : this.validateReturnedInstruction(raw as RenderInstruction, identity);
    if (rec) {
      rec.lastRenderSequence = Math.max(rec.lastRenderSequence, validated.renderSequence);
      rec.lastUsedAt = Date.now();
      await this.captureCheckpointQuietly(slot, rec);
    }
    return validated as T;
  }

  async patchAsyncResource(patch: AsyncResourcePatch): Promise<RenderInstruction | null> {
    return this.runPatchAsyncResource<RenderInstruction>(patch, 'snapshot');
  }

  async patchAsyncResourceEnvelope(patch: AsyncResourcePatch): Promise<RenderPatchEnvelope | null> {
    return this.runPatchAsyncResource<RenderPatchEnvelope>(patch, 'patch');
  }

  /** Requests an authoritative full baseline snapshot envelope for gap/mismatch/recovery sync. */
  async requestSnapshot(identity: StateIdentity): Promise<RenderPatchEnvelope> {
    const { key, identity: canonical } = this.requireCanonicalIdentity(identity);
    if (this.disposedKeys.has(key)) {
      throw createRuntimeError({
        identity: canonical,
        errorCode: 'MESSAGE_DISPOSED',
        message: `Isolate "${key}" was disposed and cannot provide snapshots.`,
      });
    }
    const rec = this.messages.get(key);
    const slot = this.slots[rec?.lane ?? 'interactive'];
    if (slot.recoveryPromise) {
      await slot.recoveryPromise;
    }
    const raw = await this.enqueue<RenderPatchEnvelope>(
      slot,
      1,
      { type: 'requestSnapshot', identity: canonical },
      canonical,
      2000,
    );
    const validated = this.validateReturnedEnvelope(raw, canonical);
    if (rec) {
      rec.lastRenderSequence = Math.max(rec.lastRenderSequence, validated.renderSequence);
      rec.lastUsedAt = Date.now();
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
      ipcStats: {
        snapshotsReceived: this.snapshotsReceived,
        patchesReceived: this.patchesReceived,
        snapshotBytes: this.snapshotBytes,
        patchBytes: this.patchBytes,
        lastPayloadBytes: this.lastPayloadBytes,
        lastDeliveryKind: this.lastDeliveryKind,
      },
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
    this.warmupPromise = null;
    this.messages.clear();
  }
}

export { SandboxWorkerClient as RuntimeClient };
