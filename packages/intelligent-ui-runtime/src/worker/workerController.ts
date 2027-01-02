/**
 * Phase 03 Worker-Side RPC Controller (`workerController.ts`).
 *
 * Manages `QuickJsWasmEngine` initialization, isolated `RuntimeSessionEngine` instances keyed by
 * `sessionId` (and enforcing 5-tuple `StateIdentity` uniqueness across concurrent sessions!),
 * cross-boundary message size/structure validation, and observability reporting.
 */

import { createRuntimeDiagnostic } from '../diagnostics/runtimeDiagnostics.js';
import {
  DEFAULT_BOUNDARY_LIMITS,
  DEFAULT_RUNTIME_QUOTAS,
  estimateUtf8Bytes,
  normalizeBoundaryLimits,
  normalizeRuntimeQuotas,
  type RuntimeBoundaryLimits,
  type RuntimeQuotaConfig,
} from '../limits/quotasAndLimits.js';
import { runtimeIsolateKeyOf } from '../protocol/envelopeIntegrity.js';
import type {
  WorkerObservabilitySnapshot,
  WorkerRpcRequest,
  WorkerRpcResponse,
} from '../protocol/runtimeProtocol.js';
import { RuntimeSessionEngine } from '../program/runtimeSessionEngine.js';
import {
  QuickJsSessionVm,
  QuickJsWasmEngine,
  type SandboxMutationFlags,
} from '../sandbox/quickjsEngine.js';

export class WorkerRpcController {
  private engine: QuickJsWasmEngine | null = null;
  private quotas: RuntimeQuotaConfig = DEFAULT_RUNTIME_QUOTAS;
  private limits: RuntimeBoundaryLimits = DEFAULT_BOUNDARY_LIMITS;
  private readonly sessionsById = new Map<string, RuntimeSessionEngine>();
  private readonly sessionIdByIsolateKey = new Map<string, string>();
  private readonly disposedSessionIds = new Set<string>();
  private mutationFlags: SandboxMutationFlags;
  private sharedMutantVm: QuickJsSessionVm | null = null;

  constructor(options: { readonly mutationFlags?: SandboxMutationFlags } = {}) {
    this.mutationFlags = options.mutationFlags ?? {};
  }

  async handleRpc(request: WorkerRpcRequest): Promise<WorkerRpcResponse> {
    const rpcId = request?.rpcId ?? 0;
    try {
      // Enforce maximum single RPC message size across Worker boundary (Section 12)
      if (request.kind !== 'INIT_WORKER') {
        const rawSize = estimateUtf8Bytes(JSON.stringify(request));
        if (rawSize > this.limits.maxSingleMessageBytes) {
          return {
            rpcId,
            ok: false,
            kind: 'RPC_ERROR',
            diagnostic: createRuntimeDiagnostic({
              errorCode: 'IUI-RT-BOUNDARY-013',
              category: 'BOUNDARY_VALIDATION_ERROR',
              recoverability: 'recoverable_local',
              recoveryAction: 'reject_manifest_or_patch',
              rawMessage: `Incoming RPC message size ${rawSize}B exceeds maxSingleMessageBytes ${this.limits.maxSingleMessageBytes}B`,
            }),
          };
        }
      }

      switch (request.kind) {
        case 'INIT_WORKER': {
          this.quotas = normalizeRuntimeQuotas(request.quotas);
          this.limits = normalizeBoundaryLimits(request.limits);
          if (request.mutationFlags) {
            this.mutationFlags = { ...this.mutationFlags, ...request.mutationFlags };
          }
          if (
            Array.isArray(request.disposedSessionIds) &&
            !this.mutationFlags.r1WorkerClearDisposedOnRestart
          ) {
            for (const deadSid of request.disposedSessionIds) {
              if (typeof deadSid === 'string' && deadSid.length > 0) {
                this.disposedSessionIds.add(deadSid);
              }
            }
          }
          if (!this.engine) {
            this.engine = await QuickJsWasmEngine.create({
              wasmBinary: request.wasmBinary,
              wasmUrl: request.wasmUrl,
              applyWorkerGlobalLockdown: true,
              mutationFlags: this.mutationFlags,
            });
          }
          return {
            rpcId,
            ok: true,
            kind: 'WORKER_READY',
            engineIdentity: this.engine.engineIdentity,
            wasmLoadMs: this.engine.wasmLoadMs,
          };
        }

        case 'PING': {
          return {
            rpcId,
            ok: true,
            kind: 'PONG',
            workerNowMs: performance.now(),
          };
        }

        case 'DEBUG_FORCE_WORKER_HANG': {
          // Deterministic Worker-thread spin used ONLY in watchdog disaster recovery test!
          const endAt = Date.now() + Math.min(10000, Math.max(50, request.durationMs));
          while (Date.now() < endAt) {
            // Intentional synchronous Worker thread block so external Host Watchdog must terminate Worker
          }
          return {
            rpcId,
            ok: true,
            kind: 'PONG',
            workerNowMs: performance.now(),
          };
        }

        case 'CREATE_SESSION': {
          const eng = this.requireEngine();
          const p = request.payload;
          if (this.disposedSessionIds.has(p.sessionId)) {
            return {
              rpcId,
              ok: false,
              kind: 'RPC_ERROR',
              diagnostic: createRuntimeDiagnostic({
                errorCode: 'IUI-RT-WORKER-012',
                category: 'WORKER_LIFECYCLE_ERROR',
                recoverability: 'non_recoverable_protocol',
                recoveryAction: 'reject_manifest_or_patch',
                rawMessage: `Disposed sessionId "${p.sessionId}" cannot be resurrected`,
                sessionId: p.sessionId,
                messageId: p.messageId,
              }),
            };
          }
          if (this.sessionsById.has(p.sessionId)) {
            return {
              rpcId,
              ok: false,
              kind: 'RPC_ERROR',
              diagnostic: createRuntimeDiagnostic({
                errorCode: 'IUI-RT-ABI-001',
                category: 'ABI_INCOMPATIBLE',
                recoverability: 'non_recoverable_protocol',
                recoveryAction: 'reject_manifest_or_patch',
                rawMessage: `Duplicate sessionId "${p.sessionId}" rejected`,
                sessionId: p.sessionId,
                messageId: p.messageId,
              }),
            };
          }

          if (this.mutationFlags.shareStateAcrossMessages && !this.sharedMutantVm) {
            this.sharedMutantVm = eng.createSessionVm(this.quotas, this.limits);
          }

          const session = new RuntimeSessionEngine({
            engine: eng,
            createPayload: p,
            quotas: this.quotas,
            limits: this.limits,
            sharedMutantVmOverride: this.sharedMutantVm ?? undefined,
          });
          const isoKey = runtimeIsolateKeyOf(session.stateIdentity);
          if (
            this.sessionIdByIsolateKey.has(isoKey) &&
            !this.mutationFlags.shareStateAcrossMessages
          ) {
            session.dispose();
            return {
              rpcId,
              ok: false,
              kind: 'RPC_ERROR',
              diagnostic: createRuntimeDiagnostic({
                errorCode: 'IUI-RT-ABI-001',
                category: 'ABI_INCOMPATIBLE',
                recoverability: 'non_recoverable_protocol',
                recoveryAction: 'reject_manifest_or_patch',
                rawMessage: `5-tuple StateIdentity collision detected across active sessions: ${isoKey}`,
                sessionId: p.sessionId,
                messageId: p.messageId,
              }),
            };
          }

          this.sessionsById.set(p.sessionId, session);
          this.sessionIdByIsolateKey.set(isoKey, p.sessionId);
          const ckpt = session.exportCheckpoint();
          const obs = session.getObservability();
          return {
            rpcId,
            ok: true,
            kind: 'EVALUATION_RESULT',
            output: Object.freeze({
              contractVersion: 'iui-runtime-output/1.0',
              sessionId: session.sessionId,
              messageId: session.messageId,
              stateIdentity: session.stateIdentity,
              programRevision: 0,
              runtimeRevision: 0,
              streamTermination: 'STREAMING',
              evaluatedNodes: Object.freeze([]),
              changedNodeIds: Object.freeze([]),
              committedStateSnapshot: Object.freeze({}),
              derivedSnapshot: Object.freeze({}),
              draftIntents: Object.freeze([]),
              prefetchRequests: Object.freeze([]),
              diagnostics: Object.freeze([]),
              timing: Object.freeze({
                evaluationWallMs: 0,
                rollbackRecoveryMs: null,
                userPerceivedTotalMs: null,
                checkpointSaveMs: 0,
                derivedRecomputedCount: 0,
                derivedSkippedCount: 0,
                newlyCompiledFragments: 0,
                idempotentSkippedFragments: 0,
                stateInitializerCallsBySlot: Object.freeze({}),
              }),
              lifecycleStats: obs.lifecycleStats,
              memory: obs.memory,
            }),
            checkpoint: ckpt,
          };
        }

        case 'APPLY_PATCH_ENVELOPE': {
          const session = this.requireActiveSession(request.sessionId);
          const res = await session.enqueuePatchEnvelope(request.envelope);
          return {
            rpcId,
            ok: true,
            kind: 'EVALUATION_RESULT',
            output: res.output,
            checkpoint: res.checkpoint,
          };
        }

        case 'LOAD_PROGRAM_MANIFEST': {
          const session = this.requireActiveSession(request.sessionId);
          const res = await session.enqueueLoadManifest(request.manifest);
          return {
            rpcId,
            ok: true,
            kind: 'EVALUATION_RESULT',
            output: res.output,
            checkpoint: res.checkpoint,
          };
        }

        case 'DISPATCH_EVENT': {
          if (this.disposedSessionIds.has(request.sessionId)) {
            return {
              rpcId,
              ok: true,
              kind: 'EVENT_RECEIPT',
              receipt: Object.freeze({
                dispatchSeq: request.dispatchSeq,
                eventId: request.eventId,
                deliveryMode: request.deliveryMode,
                status: 'REJECTED_DISPOSED',
                coalescedCount: 1,
                programRevision: 0,
                runtimeRevision: 0,
                executionElapsedMs: 0,
                rollbackRecoveryMs: null,
                userPerceivedTotalMs: Number(
                  Math.max(0, performance.now() - request.clientEnqueueTimestampMs).toFixed(4),
                ),
                diagnostics: Object.freeze([
                  createRuntimeDiagnostic({
                    errorCode: 'IUI-RT-WORKER-012',
                    category: 'WORKER_LIFECYCLE_ERROR',
                    recoverability: 'non_recoverable_protocol',
                    recoveryAction: 'reject_revoked_event',
                    rawMessage: `Disposed session "${request.sessionId}" rejected late event "${request.eventId}"`,
                    sessionId: request.sessionId,
                    eventId: request.eventId,
                  }),
                ]),
                output: null,
              }),
              checkpoint: null,
            };
          }
          const session = this.requireActiveSession(request.sessionId);
          const receipt = await session.enqueueUserEvent({
            dispatchSeq: request.dispatchSeq,
            eventId: request.eventId,
            deliveryMode: request.deliveryMode,
            payload: request.payload,
            clientEnqueueTimestampMs: request.clientEnqueueTimestampMs,
          });
          return {
            rpcId,
            ok: true,
            kind: 'EVENT_RECEIPT',
            receipt,
            checkpoint: receipt.status === 'COMMITTED' ? session.exportCheckpoint() : null,
          };
        }

        case 'INJECT_RESOURCE_RESPONSE': {
          if (this.disposedSessionIds.has(request.sessionId)) {
            if (this.mutationFlags.r1AcceptResourceAfterDispose) {
              return {
                rpcId,
                ok: true,
                kind: 'RESOURCE_RECEIPT',
                receipt: Object.freeze({
                  status: 'APPLIED',
                  messageId: request.messageId,
                  resourceId: request.resourceId,
                  acceptedResourceVersion: request.resourceVersion,
                  affectedNodeIds: Object.freeze([]),
                  diagnostics: Object.freeze([]),
                  output: null,
                }),
                checkpoint: null,
              };
            }
            return {
              rpcId,
              ok: true,
              kind: 'RESOURCE_RECEIPT',
              receipt: Object.freeze({
                status: 'REJECTED_DISPOSED_SESSION',
                messageId: request.messageId,
                resourceId: request.resourceId,
                acceptedResourceVersion: 0,
                affectedNodeIds: Object.freeze([]),
                diagnostics: Object.freeze([
                  createRuntimeDiagnostic({
                    errorCode: 'IUI-RT-RES-011',
                    category: 'RESOURCE_INVALID',
                    recoverability: 'non_recoverable_protocol',
                    recoveryAction: 'drop_stale_or_invalid_resource',
                    rawMessage: `Disposed session "${request.sessionId}" rejected late resource response for "${request.resourceId}"`,
                    sessionId: request.sessionId,
                    messageId: request.messageId,
                    resourceId: request.resourceId,
                  }),
                ]),
                output: null,
              }),
              checkpoint: null,
            };
          }
          const session = this.requireActiveSession(request.sessionId);
          const res = await session.enqueueResourceResponse(request);
          return {
            rpcId,
            ok: true,
            kind: 'RESOURCE_RECEIPT',
            receipt: res.receipt,
            checkpoint: res.checkpoint,
          };
        }

        case 'UPDATE_CATALOG_SNAPSHOT': {
          const session = this.requireActiveSession(request.sessionId);
          const res = await session.updateCatalogSnapshot(request.catalogItems);
          return {
            rpcId,
            ok: true,
            kind: 'EVALUATION_RESULT',
            output: res.output,
            checkpoint: res.checkpoint,
          };
        }

        case 'EXPORT_CHECKPOINT': {
          const session = this.requireActiveSession(request.sessionId);
          return {
            rpcId,
            ok: true,
            kind: 'CHECKPOINT_EXPORTED',
            checkpoint: session.exportCheckpoint(),
          };
        }

        case 'RESTORE_CHECKPOINT': {
          const eng = this.requireEngine();
          const ck = request.checkpoint;
          if (
            this.disposedSessionIds.has(request.sessionId) ||
            (ck && typeof ck.sessionId === 'string' && this.disposedSessionIds.has(ck.sessionId))
          ) {
            return {
              rpcId,
              ok: false,
              kind: 'RPC_ERROR',
              diagnostic: createRuntimeDiagnostic({
                errorCode: 'IUI-RT-WORKER-012',
                category: 'WORKER_LIFECYCLE_ERROR',
                recoverability: 'non_recoverable_protocol',
                recoveryAction: 'reject_manifest_or_patch',
                rawMessage: `Disposed session "${request.sessionId}" cannot be resurrected via RESTORE_CHECKPOINT`,
                sessionId: request.sessionId,
              }),
            };
          }
          if (
            !ck ||
            typeof ck !== 'object' ||
            ck.checkpointVersion !== 'iui-checkpoint/1.0' ||
            !ck.stateIdentity ||
            !ck.manifestSnapshot ||
            ck.sessionId !== request.sessionId
          ) {
            return {
              rpcId,
              ok: false,
              kind: 'RPC_ERROR',
              diagnostic: createRuntimeDiagnostic({
                errorCode: 'IUI-RT-ABI-001',
                category: 'ABI_INCOMPATIBLE',
                recoverability: 'non_recoverable_protocol',
                recoveryAction: 'reject_manifest_or_patch',
                rawMessage: `Invalid or mismatched checkpoint envelope rejected on session "${request.sessionId}"`,
                sessionId: request.sessionId,
              }),
            };
          }

          if (request.expectedStateIdentity) {
            const exp = request.expectedStateIdentity;
            const act = ck.stateIdentity;
            const tenantOk = this.mutationFlags.r1IgnoreTenantIdOnRestore
              ? true
              : (exp.tenantId ?? null) === (act.tenantId ?? null) &&
                (exp.tenantId ?? null) === (ck.tenantId ?? null);
            const instanceOk = this.mutationFlags.r1IgnoreInstanceIdOnRestore
              ? true
              : exp.instanceId === act.instanceId;
            if (
              !tenantOk ||
              !instanceOk ||
              exp.conversationId !== act.conversationId ||
              exp.messageId !== act.messageId ||
              exp.stateNamespace !== act.stateNamespace
            ) {
              return {
                rpcId,
                ok: false,
                kind: 'RPC_ERROR',
                diagnostic: createRuntimeDiagnostic({
                  errorCode: 'IUI-RT-ABI-001',
                  category: 'ABI_INCOMPATIBLE',
                  recoverability: 'non_recoverable_protocol',
                  recoveryAction: 'reject_manifest_or_patch',
                  rawMessage: `RESTORE_CHECKPOINT expectedStateIdentity mismatch on session "${request.sessionId}"`,
                  sessionId: request.sessionId,
                  messageId: ck.messageId,
                }),
              };
            }
          }

          let session = this.sessionsById.get(request.sessionId);
          let createdTransientSession = false;
          if (!session) {
            const candidateIsoKey = runtimeIsolateKeyOf(ck.stateIdentity);
            const collidingSid = this.sessionIdByIsolateKey.get(candidateIsoKey);
            if (
              collidingSid &&
              collidingSid !== ck.sessionId &&
              !this.mutationFlags.shareStateAcrossMessages
            ) {
              return {
                rpcId,
                ok: false,
                kind: 'RPC_ERROR',
                diagnostic: createRuntimeDiagnostic({
                  errorCode: 'IUI-RT-ABI-001',
                  category: 'ABI_INCOMPATIBLE',
                  recoverability: 'non_recoverable_protocol',
                  recoveryAction: 'reject_manifest_or_patch',
                  rawMessage: `RESTORE_CHECKPOINT 5-tuple StateIdentity collides with active session "${collidingSid}"`,
                  sessionId: request.sessionId,
                  messageId: ck.messageId,
                }),
              };
            }
            session = new RuntimeSessionEngine({
              engine: eng,
              createPayload: {
                sessionId: ck.sessionId,
                messageId: ck.messageId,
                conversationId: ck.conversationId,
                tenantId: ck.tenantId,
                instanceId: ck.stateIdentity.instanceId,
                stateNamespace: ck.stateIdentity.stateNamespace,
                catalogItems: ck.catalogItems,
                hostBridgeContract: ck.hostBridgeContract,
              },
              quotas: this.quotas,
              limits: this.limits,
            });
            createdTransientSession = true;
          }
          try {
            const res = session.restoreFromCheckpointNow(ck);
            if (createdTransientSession) {
              this.sessionsById.set(ck.sessionId, session);
              this.sessionIdByIsolateKey.set(
                runtimeIsolateKeyOf(session.stateIdentity),
                ck.sessionId,
              );
            }
            return {
              rpcId,
              ok: true,
              kind: 'EVALUATION_RESULT',
              output: res.output,
              checkpoint: res.checkpoint,
              restoreMetrics: res.restoreMetrics,
            };
          } catch (err) {
            if (createdTransientSession) {
              session.dispose();
            }
            throw err;
          }
        }

        case 'QUERY_OBSERVABILITY': {
          return {
            rpcId,
            ok: true,
            kind: 'OBSERVABILITY_RESULT',
            snapshot: this.buildObservabilitySnapshot(request.sessionId),
          };
        }

        case 'DISPOSE_SESSION': {
          const session = this.sessionsById.get(request.sessionId);
          this.disposedSessionIds.add(request.sessionId);
          if (session) {
            this.sessionsById.delete(request.sessionId);
            this.sessionIdByIsolateKey.delete(runtimeIsolateKeyOf(session.stateIdentity));
            session.dispose({
              keepSharedMutantVmAlive: Boolean(this.mutationFlags.shareStateAcrossMessages),
            });
          }
          return {
            rpcId,
            ok: true,
            kind: 'SESSION_DISPOSED',
            sessionId: request.sessionId,
            postDisposeObservability: this.buildObservabilitySnapshot(),
          };
        }

        default: {
          return {
            rpcId,
            ok: false,
            kind: 'RPC_ERROR',
            diagnostic: createRuntimeDiagnostic({
              errorCode: 'IUI-RT-ABI-001',
              category: 'ABI_INCOMPATIBLE',
              recoverability: 'non_recoverable_protocol',
              recoveryAction: 'reject_manifest_or_patch',
              rawMessage: `Unknown Worker RPC request kind`,
            }),
          };
        }
      }
    } catch (err) {
      const taggedDiag = (err as { diagnostic?: ReturnType<typeof createRuntimeDiagnostic> })
        ?.diagnostic;
      if (taggedDiag) {
        return {
          rpcId,
          ok: false,
          kind: 'RPC_ERROR',
          diagnostic: taggedDiag,
        };
      }
      const msg = err instanceof Error ? err.message : String(err);
      return {
        rpcId,
        ok: false,
        kind: 'RPC_ERROR',
        diagnostic: createRuntimeDiagnostic({
          errorCode: 'IUI-RT-ABI-001',
          category: 'ABI_INCOMPATIBLE',
          recoverability: 'non_recoverable_protocol',
          recoveryAction: 'reject_manifest_or_patch',
          rawMessage: msg,
        }),
      };
    }
  }

  private requireEngine(): QuickJsWasmEngine {
    if (!this.engine) {
      throw new Error('Worker QuickJS-NG WASM engine has not been initialized (call INIT_WORKER first)');
    }
    return this.engine;
  }

  private requireActiveSession(sessionId: string): RuntimeSessionEngine {
    if (this.disposedSessionIds.has(sessionId)) {
      const err = new Error(`Session "${sessionId}" has been disposed and cannot be resurrected`) as Error & {
        diagnostic: ReturnType<typeof createRuntimeDiagnostic>;
      };
      err.diagnostic = createRuntimeDiagnostic({
        errorCode: 'IUI-RT-WORKER-012',
        category: 'WORKER_LIFECYCLE_ERROR',
        recoverability: 'non_recoverable_protocol',
        recoveryAction: 'reject_manifest_or_patch',
        rawMessage: `Session "${sessionId}" has been disposed and cannot be resurrected`,
        sessionId,
      });
      throw err;
    }
    const session = this.sessionsById.get(sessionId);
    if (!session) {
      const err = new Error(`Unknown runtime session "${sessionId}"`) as Error & {
        diagnostic: ReturnType<typeof createRuntimeDiagnostic>;
      };
      err.diagnostic = createRuntimeDiagnostic({
        errorCode: 'IUI-RT-WORKER-012',
        category: 'WORKER_LIFECYCLE_ERROR',
        recoverability: 'non_recoverable_protocol',
        recoveryAction: 'reject_manifest_or_patch',
        rawMessage: `Unknown runtime session "${sessionId}"`,
        sessionId,
      });
      throw err;
    }
    return session;
  }

  private buildObservabilitySnapshot(sessionId?: string): WorkerObservabilitySnapshot {
    const eng = this.requireEngine();
    const counters = eng.handleRegistry.snapshot();
    const session = sessionId ? this.sessionsById.get(sessionId) : undefined;
    const sessionObs = session ? session.getObservability() : undefined;

    return Object.freeze({
      engineIdentity: eng.engineIdentity,
      quotas: this.quotas,
      limits: this.limits,
      activeSessionIds: Object.freeze(Array.from(this.sessionsById.keys())),
      totalLiveVmCount: counters.liveVmCount,
      totalLiveContextCount: counters.liveContextCount,
      totalLiveHandleCount: counters.liveHandleCount,
      totalDisposedHandleCount: counters.disposedHandleCount,
      ...(sessionObs
        ? {
            sessionStats: sessionObs.lifecycleStats,
            sessionMemory: sessionObs.memory,
          }
        : {}),
    });
  }

  disposeAll(): void {
    for (const [sid, session] of this.sessionsById.entries()) {
      this.disposedSessionIds.add(sid);
      session.dispose();
    }
    this.sessionsById.clear();
    this.sessionIdByIsolateKey.clear();
    if (this.sharedMutantVm) {
      this.sharedMutantVm.dispose();
      this.sharedMutantVm = null;
    }
  }
}
