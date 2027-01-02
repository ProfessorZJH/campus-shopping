/**
 * Phase 03 Browser Main-Thread Runtime Host (`browserRuntimeHost.ts`).
 *
 * Responsibilities (Section 5, 12, 13, 14):
 * - Dedicated Web Worker lifecycle management (cold start, warm session creation, clean shutdown).
 * - Cross-boundary protocol validation & message delivery (ZERO main-thread execution of model code!).
 * - Independent external Host Watchdog: if the Worker thread hangs (unable to self-report timeout),
 *   terminates the Worker (`worker.terminate()`), spawns a fresh Dedicated Worker, reloads QuickJS-NG WASM,
 *   restores all active sessions from their last `HealthyRuntimeCheckpoint`, and separately reports
 *   `workerDisasterRecoveryMs` (never conflated with normal `< 15ms` transaction rollback).
 * - Controlled Host Bridge proxy (`readonly_catalog_snapshot`, `readonly_resource_prefetch`,
 *   `commerce_draft_intent` ONLY—default-deny on any other capability).
 */

import type {
  BlockPatchEnvelope,
  EventDeliveryMode,
  ProgramManifest,
} from '@campus-shopping/intelligent-ui-compiler';

import {
  createRuntimeDiagnostic,
  type RuntimeDiagnostic,
} from '../diagnostics/runtimeDiagnostics.js';
import {
  DEFAULT_BOUNDARY_LIMITS,
  DEFAULT_RUNTIME_QUOTAS,
  normalizeBoundaryLimits,
  normalizeRuntimeQuotas,
  validateStructuredBoundaryValue,
  type RuntimeBoundaryLimits,
  type RuntimeQuotaConfig,
} from '../limits/quotasAndLimits.js';
import type {
  CommerceDraftIntentRecord,
  CreateSessionRequestPayload,
  EventDispatchReceipt,
  HealthyRuntimeCheckpoint,
  JsonValue,
  QuickJsEngineIdentity,
  ReadonlyCatalogItem,
  ResourceInjectionReceipt,
  ResourcePrefetchRequest,
  SafeRuntimeEvaluationOutput,
  WorkerObservabilitySnapshot,
  WorkerRpcRequest,
  WorkerRpcResponse,
} from '../protocol/runtimeProtocol.js';
import { ALLOWED_HOST_CAPABILITIES } from '../resources/resourceBindingManager.js';
import type { SandboxMutationFlags } from '../sandbox/quickjsEngine.js';
import { WorkerRpcController } from '../worker/workerController.js';

export interface RuntimeWorkerTransport {
  postMessage(request: WorkerRpcRequest): void;
  onMessage(handler: (response: WorkerRpcResponse) => void): void;
  onError(handler: (err: Error) => void): void;
  terminate(): void;
}

/**
 * Real Browser `Dedicated Web Worker` transport (`new Worker(workerScriptUrl, { type: 'module' })`).
 */
export class BrowserDedicatedWorkerTransport implements RuntimeWorkerTransport {
  private readonly worker: Worker;

  constructor(workerScriptUrl: string) {
    if (typeof Worker === 'undefined') {
      throw new Error(
        'BrowserDedicatedWorkerTransport requires native browser Web Worker support',
      );
    }
    this.worker = new Worker(workerScriptUrl, { type: 'module', name: 'iui-quickjs-sandbox' });
  }

  postMessage(request: WorkerRpcRequest): void {
    this.worker.postMessage(request);
  }

  onMessage(handler: (response: WorkerRpcResponse) => void): void {
    this.worker.onmessage = (ev: MessageEvent<WorkerRpcResponse>) => {
      handler(ev.data);
    };
  }

  onError(handler: (err: Error) => void): void {
    this.worker.onerror = (ev: ErrorEvent) => {
      handler(new Error(ev.message || 'Dedicated Web Worker runtime error'));
    };
  }

  terminate(): void {
    this.worker.terminate();
  }
}

/**
 * Direct controller transport sharing the exact `WorkerRpcController` + real QuickJS-NG WASM
 * (used for high-volume deterministic Node tests & 20-mutant anti-cheat matrix).
 */
export class InProcessQuickJsWorkerTransport implements RuntimeWorkerTransport {
  private readonly controller: WorkerRpcController;
  private messageHandler: ((resp: WorkerRpcResponse) => void) | null = null;
  private terminated = false;

  constructor(options: { readonly mutationFlags?: SandboxMutationFlags } = {}) {
    this.controller = new WorkerRpcController(options);
  }

  postMessage(request: WorkerRpcRequest): void {
    if (this.terminated) return;
    void this.controller.handleRpc(request).then((resp) => {
      if (!this.terminated && this.messageHandler) {
        // Clone JSON across simulated postMessage structured-clone boundary
        const cloned = JSON.parse(JSON.stringify(resp)) as WorkerRpcResponse;
        this.messageHandler(cloned);
      }
    });
  }

  onMessage(handler: (response: WorkerRpcResponse) => void): void {
    this.messageHandler = handler;
  }

  onError(_handler: (err: Error) => void): void {
    // Synchronous errors inside handleRpc are returned as RPC_ERROR
  }

  terminate(): void {
    if (this.terminated) return;
    this.terminated = true;
    this.controller.disposeAll();
  }
}

export interface ControlledHostCapabilityCallbacks {
  readonly onResourcePrefetchRequested?: (
    req: ResourcePrefetchRequest,
  ) => void | Promise<void>;
  readonly onCommerceDraftIntentCommitted?: (
    intents: readonly CommerceDraftIntentRecord[],
  ) => void;
}

export interface BrowserRuntimeHostOptions {
  readonly workerScriptUrl?: string;
  readonly wasmUrl?: string;
  readonly wasmBinary?: ArrayBuffer;
  readonly quotas?: Partial<RuntimeQuotaConfig>;
  readonly limits?: Partial<RuntimeBoundaryLimits>;
  readonly transportFactory?: () => RuntimeWorkerTransport;
  readonly hostCallbacks?: ControlledHostCapabilityCallbacks;
}

interface PendingRpcEntry {
  readonly rpcId: number;
  readonly requestKind: WorkerRpcRequest['kind'];
  readonly sessionId?: string;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly resolve: (resp: WorkerRpcResponse) => void;
  readonly reject: (err: Error & { diagnostic?: RuntimeDiagnostic }) => void;
}

export interface WorkerDisasterRecoveryRecord {
  readonly timestampMs: number;
  readonly reason: string;
  /** Complete duration from external watchdog fault detection to Worker respawn + checkpoint interactive restore. */
  readonly workerDisasterRecoveryMs: number;
  readonly restoredSessionIds: readonly string[];
  readonly diagnostic: RuntimeDiagnostic;
}

export class BrowserRuntimeHost {
  readonly quotas: RuntimeQuotaConfig;
  readonly limits: RuntimeBoundaryLimits;

  private readonly workerScriptUrl?: string;
  private readonly wasmUrl?: string;
  private readonly wasmBinary?: ArrayBuffer;
  private readonly transportFactory: () => RuntimeWorkerTransport;
  private readonly hostCallbacks?: ControlledHostCapabilityCallbacks;

  private transport: RuntimeWorkerTransport | null = null;
  private readyPromise: Promise<QuickJsEngineIdentity> | null = null;
  private engineIdentity: QuickJsEngineIdentity | null = null;
  private nextRpcId = 1;
  private nextDispatchSeq = 1;
  private disposed = false;
  private recoveringDisaster = false;

  private readonly pendingRpcs = new Map<number, PendingRpcEntry>();
  private readonly mirroredCheckpoints = new Map<string, HealthyRuntimeCheckpoint>();
  private readonly disposedSessionIds = new Set<string>();
  private readonly disasterRecoveryHistory: WorkerDisasterRecoveryRecord[] = [];

  private coldStartMs: number | null = null;
  private lastWasmLoadMs: number | null = null;

  constructor(options: BrowserRuntimeHostOptions = {}) {
    this.quotas = normalizeRuntimeQuotas(options.quotas);
    this.limits = normalizeBoundaryLimits(options.limits);
    this.workerScriptUrl = options.workerScriptUrl;
    this.wasmUrl = options.wasmUrl;
    this.wasmBinary = options.wasmBinary;
    this.hostCallbacks = options.hostCallbacks;
    this.transportFactory =
      options.transportFactory ??
      (() => {
        if (!this.workerScriptUrl) {
          throw new Error(
            'BrowserRuntimeHost requires workerScriptUrl (or explicit transportFactory)',
          );
        }
        return new BrowserDedicatedWorkerTransport(this.workerScriptUrl);
      });
  }

  getStartupMetrics(): {
    readonly coldStartMs: number | null;
    readonly wasmLoadMs: number | null;
    readonly engineIdentity: QuickJsEngineIdentity | null;
    readonly disasterRecoveryHistory: readonly WorkerDisasterRecoveryRecord[];
  } {
    return Object.freeze({
      coldStartMs: this.coldStartMs,
      wasmLoadMs: this.lastWasmLoadMs,
      engineIdentity: this.engineIdentity,
      disasterRecoveryHistory: Object.freeze([...this.disasterRecoveryHistory]),
    });
  }

  /**
   * Default-deny Host Capability guard (Section 12).
   */
  isHostCapabilityAllowed(capabilityName: string): boolean {
    return (ALLOWED_HOST_CAPABILITIES as readonly string[]).includes(capabilityName);
  }

  async ensureReady(): Promise<QuickJsEngineIdentity> {
    if (this.disposed) {
      throw new Error('BrowserRuntimeHost is disposed');
    }
    if (this.readyPromise) {
      return this.readyPromise;
    }
    const tCold0 = performance.now();
    this.readyPromise = this.spawnAndInitializeWorker().then((res) => {
      if (this.coldStartMs === null) {
        this.coldStartMs = Number((performance.now() - tCold0).toFixed(4));
      }
      return res;
    });
    return this.readyPromise;
  }

  private async spawnAndInitializeWorker(): Promise<QuickJsEngineIdentity> {
    const tp = this.transportFactory();
    tp.onMessage((resp) => this.handleWorkerResponse(resp));
    tp.onError((err) => {
      if (!this.disposed && !this.recoveringDisaster) {
        void this.triggerCatastrophicWorkerRecovery(`Worker onerror: ${err.message}`);
      }
    });
    this.transport = tp;

    const initResp = await this.sendRpcInternal(
      {
        rpcId: this.nextRpcId++,
        kind: 'INIT_WORKER',
        wasmBinary: this.wasmBinary,
        wasmUrl: this.wasmUrl,
        quotas: this.quotas,
        limits: this.limits,
      },
      Math.max(this.quotas.hostWatchdogTimeoutMs, 5000),
      true,
    );
    if (!initResp.ok || initResp.kind !== 'WORKER_READY') {
      throw new Error('Worker failed to initialize QuickJS-NG WASM engine');
    }
    this.engineIdentity = initResp.engineIdentity;
    this.lastWasmLoadMs = initResp.wasmLoadMs;
    return initResp.engineIdentity;
  }

  async createSession(payload: CreateSessionRequestPayload): Promise<SafeRuntimeEvaluationOutput> {
    await this.ensureReady();
    const resp = await this.sendRpc({
      rpcId: this.nextRpcId++,
      kind: 'CREATE_SESSION',
      payload,
    });
    if (!resp.ok || resp.kind !== 'EVALUATION_RESULT') {
      throw this.unwrapRpcFailure(resp);
    }
    this.mirroredCheckpoints.set(payload.sessionId, resp.checkpoint);
    return this.processHostSideEffects(resp.output);
  }

  async applyPatchEnvelope(
    sessionId: string,
    envelope: BlockPatchEnvelope,
  ): Promise<SafeRuntimeEvaluationOutput> {
    await this.ensureReady();
    const resp = await this.sendRpc({
      rpcId: this.nextRpcId++,
      kind: 'APPLY_PATCH_ENVELOPE',
      sessionId,
      envelope,
    });
    if (!resp.ok || resp.kind !== 'EVALUATION_RESULT') {
      throw this.unwrapRpcFailure(resp);
    }
    this.mirroredCheckpoints.set(sessionId, resp.checkpoint);
    return this.processHostSideEffects(resp.output);
  }

  async loadProgramManifest(
    sessionId: string,
    manifest: ProgramManifest,
  ): Promise<SafeRuntimeEvaluationOutput> {
    await this.ensureReady();
    const resp = await this.sendRpc({
      rpcId: this.nextRpcId++,
      kind: 'LOAD_PROGRAM_MANIFEST',
      sessionId,
      manifest,
    });
    if (!resp.ok || resp.kind !== 'EVALUATION_RESULT') {
      throw this.unwrapRpcFailure(resp);
    }
    this.mirroredCheckpoints.set(sessionId, resp.checkpoint);
    return this.processHostSideEffects(resp.output);
  }

  async dispatchEvent(params: {
    readonly sessionId: string;
    readonly eventId: string;
    readonly deliveryMode: EventDeliveryMode;
    readonly payload?: JsonValue;
  }): Promise<EventDispatchReceipt> {
    await this.ensureReady();
    const enqueueTs = performance.now();
    if (params.payload !== undefined) {
      const check = validateStructuredBoundaryValue(params.payload, this.limits, {
        allowUndefinedRoot: true,
        label: 'host.dispatchEvent.payload',
      });
      if (!check.valid) {
        return Object.freeze({
          dispatchSeq: this.nextDispatchSeq++,
          eventId: params.eventId,
          deliveryMode: params.deliveryMode,
          status: 'REJECTED_BOUNDARY',
          coalescedCount: 1,
          programRevision: 0,
          runtimeRevision: 0,
          executionElapsedMs: 0,
          rollbackRecoveryMs: null,
          userPerceivedTotalMs: Number((performance.now() - enqueueTs).toFixed(4)),
          diagnostics: Object.freeze([
            createRuntimeDiagnostic({
              errorCode: 'IUI-RT-BOUNDARY-013',
              category: 'BOUNDARY_VALIDATION_ERROR',
              recoverability: 'recoverable_local',
              recoveryAction: 'rollback_event_transaction',
              rawMessage: check.reason ?? 'Invalid host event payload rejected',
              sessionId: params.sessionId,
              eventId: params.eventId,
            }),
          ]),
          output: null,
        });
      }
    }

    const resp = await this.sendRpc({
      rpcId: this.nextRpcId++,
      kind: 'DISPATCH_EVENT',
      sessionId: params.sessionId,
      dispatchSeq: this.nextDispatchSeq++,
      eventId: params.eventId,
      deliveryMode: params.deliveryMode,
      payload: params.payload,
      clientEnqueueTimestampMs: enqueueTs,
    });
    if (!resp.ok || resp.kind !== 'EVENT_RECEIPT') {
      throw this.unwrapRpcFailure(resp);
    }
    if (resp.checkpoint) {
      this.mirroredCheckpoints.set(params.sessionId, resp.checkpoint);
    }
    if (resp.receipt.output) {
      this.validateOutgoingOutputSafety(resp.receipt.output);
      if (resp.receipt.status === 'COMMITTED') {
        void this.processHostSideEffects(resp.receipt.output);
      }
    }
    const mainThreadUserPerceivedTotalMs = Number((performance.now() - enqueueTs).toFixed(4));
    return Object.freeze({
      ...resp.receipt,
      userPerceivedTotalMs: mainThreadUserPerceivedTotalMs,
    });
  }

  async injectResourceResponse(params: {
    readonly sessionId: string;
    readonly messageId: string;
    readonly resourceId: string;
    readonly resourceVersion: number;
    readonly status: 'ready' | 'error';
    readonly data?: JsonValue;
    readonly errorCode?: string;
    readonly errorMessage?: string;
  }): Promise<ResourceInjectionReceipt> {
    await this.ensureReady();
    const resp = await this.sendRpc({
      rpcId: this.nextRpcId++,
      kind: 'INJECT_RESOURCE_RESPONSE',
      ...params,
    });
    if (!resp.ok || resp.kind !== 'RESOURCE_RECEIPT') {
      throw this.unwrapRpcFailure(resp);
    }
    if (resp.checkpoint) {
      this.mirroredCheckpoints.set(params.sessionId, resp.checkpoint);
    }
    if (resp.receipt.output) {
      this.validateOutgoingOutputSafety(resp.receipt.output);
    }
    return resp.receipt;
  }

  async updateCatalogSnapshot(
    sessionId: string,
    catalogItems: readonly ReadonlyCatalogItem[],
  ): Promise<SafeRuntimeEvaluationOutput> {
    await this.ensureReady();
    const resp = await this.sendRpc({
      rpcId: this.nextRpcId++,
      kind: 'UPDATE_CATALOG_SNAPSHOT',
      sessionId,
      catalogItems,
    });
    if (!resp.ok || resp.kind !== 'EVALUATION_RESULT') {
      throw this.unwrapRpcFailure(resp);
    }
    this.mirroredCheckpoints.set(sessionId, resp.checkpoint);
    return this.processHostSideEffects(resp.output);
  }

  async queryObservability(sessionId?: string): Promise<WorkerObservabilitySnapshot> {
    await this.ensureReady();
    const resp = await this.sendRpc({
      rpcId: this.nextRpcId++,
      kind: 'QUERY_OBSERVABILITY',
      sessionId,
    });
    if (!resp.ok || resp.kind !== 'OBSERVABILITY_RESULT') {
      throw this.unwrapRpcFailure(resp);
    }
    return resp.snapshot;
  }

  async exportCheckpoint(sessionId: string): Promise<HealthyRuntimeCheckpoint> {
    await this.ensureReady();
    const resp = await this.sendRpc({
      rpcId: this.nextRpcId++,
      kind: 'EXPORT_CHECKPOINT',
      sessionId,
    });
    if (!resp.ok || resp.kind !== 'CHECKPOINT_EXPORTED') {
      throw this.unwrapRpcFailure(resp);
    }
    this.mirroredCheckpoints.set(sessionId, resp.checkpoint);
    return resp.checkpoint;
  }

  async disposeSession(sessionId: string): Promise<WorkerObservabilitySnapshot> {
    await this.ensureReady();
    this.disposedSessionIds.add(sessionId);
    this.mirroredCheckpoints.delete(sessionId);
    const resp = await this.sendRpc({
      rpcId: this.nextRpcId++,
      kind: 'DISPOSE_SESSION',
      sessionId,
    });
    if (!resp.ok || resp.kind !== 'SESSION_DISPOSED') {
      throw this.unwrapRpcFailure(resp);
    }
    return resp.postDisposeObservability;
  }

  /**
   * Fault-injection entrypoint for verifying independent external Host Watchdog termination &
   * clean Worker respawn + checkpoint restoration when the Worker thread itself wedges!
   */
  async simulateWedgedWorkerAndRecover(
    hangDurationMs: number,
  ): Promise<WorkerDisasterRecoveryRecord> {
    await this.ensureReady();
    try {
      await this.sendRpc({
        rpcId: this.nextRpcId++,
        kind: 'DEBUG_FORCE_WORKER_HANG',
        durationMs: hangDurationMs,
      });
    } catch {
      // Expected watchdog termination rejection; wait until `recoveringDisaster` finishes restoring sessions
    }
    while (this.recoveringDisaster && !this.disposed) {
      await new Promise((r) => setTimeout(r, 5));
    }
    if (this.readyPromise) {
      await this.readyPromise;
    }
    const latest = this.disasterRecoveryHistory[this.disasterRecoveryHistory.length - 1];
    if (!latest) {
      throw new Error('Expected watchdog disaster recovery record was not generated');
    }
    return latest;
  }

  private async sendRpc(request: WorkerRpcRequest): Promise<WorkerRpcResponse> {
    return this.sendRpcInternal(request, this.quotas.hostWatchdogTimeoutMs, false);
  }

  private sendRpcInternal(
    request: WorkerRpcRequest,
    timeoutMs: number,
    bypassReadyWait: boolean,
  ): Promise<WorkerRpcResponse> {
    if (this.disposed) {
      return Promise.reject(new Error('BrowserRuntimeHost is disposed'));
    }
    if (!bypassReadyWait && this.recoveringDisaster && this.readyPromise) {
      return this.readyPromise.then(() =>
        this.sendRpcInternal(request, timeoutMs, bypassReadyWait),
      );
    }
    const tp = this.transport;
    if (!tp) {
      return Promise.reject(new Error('Worker transport is not available'));
    }

    const sessionId = 'sessionId' in request ? request.sessionId : undefined;
    return new Promise<WorkerRpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(request.rpcId);
        void this.triggerCatastrophicWorkerRecovery(
          `Host independent watchdog timeout (${timeoutMs}ms) exceeded on ${request.kind}`,
          sessionId,
        ).finally(() => {
          const diag = createRuntimeDiagnostic({
            errorCode: 'IUI-RT-WORKER-012',
            category: 'WORKER_LIFECYCLE_ERROR',
            recoverability: 'recoverable_worker_restart',
            recoveryAction: 'restart_worker_from_checkpoint',
            rawMessage: `External host watchdog terminated unresponsive Worker after ${timeoutMs}ms (${request.kind})`,
            sessionId,
          });
          const err = new Error(diag.message) as Error & { diagnostic?: RuntimeDiagnostic };
          err.diagnostic = diag;
          reject(err);
        });
      }, timeoutMs);

      this.pendingRpcs.set(request.rpcId, {
        rpcId: request.rpcId,
        requestKind: request.kind,
        sessionId,
        timer,
        resolve,
        reject,
      });
      tp.postMessage(request);
    });
  }

  private handleWorkerResponse(response: WorkerRpcResponse): void {
    const pending = this.pendingRpcs.get(response.rpcId);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pendingRpcs.delete(response.rpcId);
    pending.resolve(response);
  }

  private async triggerCatastrophicWorkerRecovery(
    reason: string,
    faultSessionId?: string,
  ): Promise<void> {
    if (this.disposed || this.recoveringDisaster) return;
    this.recoveringDisaster = true;
    const tFaultDetected = performance.now();

    // 1. Forcefully terminate the wedged/crashed Dedicated Web Worker
    if (this.transport) {
      try {
        this.transport.terminate();
      } catch {
        // Ignore termination errors on dead worker
      }
      this.transport = null;
    }

    // 2. Reject any other pending RPCs attached to the killed Worker
    for (const [id, entry] of Array.from(this.pendingRpcs.entries())) {
      clearTimeout(entry.timer);
      this.pendingRpcs.delete(id);
      const diag = createRuntimeDiagnostic({
        errorCode: 'IUI-RT-WORKER-012',
        category: 'WORKER_LIFECYCLE_ERROR',
        recoverability: 'recoverable_worker_restart',
        recoveryAction: 'restart_worker_from_checkpoint',
        rawMessage: `Worker restarted due to catastrophic hang/crash: ${reason}`,
        sessionId: entry.sessionId,
      });
      const err = new Error(diag.message) as Error & { diagnostic?: RuntimeDiagnostic };
      err.diagnostic = diag;
      entry.reject(err);
    }

    // 3. Respawn clean Dedicated Web Worker + reload QuickJS-NG WASM + restore all active checkpoints!
    const restoredSessionIds: string[] = [];
    this.readyPromise = (async () => {
      const identity = await this.spawnAndInitializeWorker();
      for (const [sid, ckpt] of this.mirroredCheckpoints.entries()) {
        if (this.disposedSessionIds.has(sid)) continue;
        const restoreResp = await this.sendRpcInternal(
          {
            rpcId: this.nextRpcId++,
            kind: 'RESTORE_CHECKPOINT',
            sessionId: sid,
            checkpoint: ckpt,
          },
          Math.max(this.quotas.hostWatchdogTimeoutMs, 5000),
          true,
        );
        if (restoreResp.ok && restoreResp.kind === 'EVALUATION_RESULT') {
          this.mirroredCheckpoints.set(sid, restoreResp.checkpoint);
          restoredSessionIds.push(sid);
        }
      }
      return identity;
    })();

    try {
      await this.readyPromise;
    } finally {
      const recoveryMs = Number((performance.now() - tFaultDetected).toFixed(4));
      const diag = createRuntimeDiagnostic({
        errorCode: 'IUI-RT-WORKER-012',
        category: 'WORKER_LIFECYCLE_ERROR',
        recoverability: 'recoverable_worker_restart',
        recoveryAction: 'restart_worker_from_checkpoint',
        rawMessage: reason,
        sessionId: faultSessionId,
        duration: recoveryMs,
      });
      this.disasterRecoveryHistory.push(
        Object.freeze({
          timestampMs: Date.now(),
          reason,
          workerDisasterRecoveryMs: recoveryMs,
          restoredSessionIds: Object.freeze(restoredSessionIds),
          diagnostic: diag,
        }),
      );
      this.recoveringDisaster = false;
    }
  }

  private validateOutgoingOutputSafety(output: SafeRuntimeEvaluationOutput): void {
    const check = validateStructuredBoundaryValue(output.evaluatedNodes, this.limits, {
      label: 'worker.output.evaluatedNodes',
    });
    if (!check.valid) {
      throw new Error(
        `[IUI-RT-BOUNDARY-013] Unsafe Worker output rejected by Host protocol guard: ${check.reason}`,
      );
    }
  }

  private processHostSideEffects(
    output: SafeRuntimeEvaluationOutput,
  ): SafeRuntimeEvaluationOutput {
    this.validateOutgoingOutputSafety(output);
    if (output.prefetchRequests.length > 0 && this.hostCallbacks?.onResourcePrefetchRequested) {
      for (const req of output.prefetchRequests) {
        void this.hostCallbacks.onResourcePrefetchRequested(req);
      }
    }
    if (
      output.draftIntents.length > 0 &&
      this.hostCallbacks?.onCommerceDraftIntentCommitted
    ) {
      this.hostCallbacks.onCommerceDraftIntentCommitted(output.draftIntents);
    }
    return output;
  }

  private unwrapRpcFailure(resp: WorkerRpcResponse): Error & { diagnostic?: RuntimeDiagnostic } {
    if (!resp.ok && resp.kind === 'RPC_ERROR') {
      const err = new Error(resp.diagnostic.message) as Error & {
        diagnostic?: RuntimeDiagnostic;
      };
      err.diagnostic = resp.diagnostic;
      return err;
    }
    return new Error(`Unexpected Worker RPC response kind "${resp.kind}"`);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const entry of this.pendingRpcs.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error('BrowserRuntimeHost disposed'));
    }
    this.pendingRpcs.clear();
    this.mirroredCheckpoints.clear();
    if (this.transport) {
      this.transport.terminate();
      this.transport = null;
    }
  }
}
