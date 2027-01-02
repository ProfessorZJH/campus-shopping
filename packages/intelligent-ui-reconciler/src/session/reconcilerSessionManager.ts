/**
 * Multi-Session Reconciler Lifecycle, Event Causality Guard, Worker Recovery & Resource Accounting
 * (Phase 04 Sections 8, 9, 10, 15, 17).
 *
 * Responsibilities:
 *   1. Manages isolated `ReconcilerSession` instances keyed by `sessionId` + 5-tuple `StateIdentity`.
 *   2. Validates incoming UI events against `(sessionEpoch, workerGeneration, scopedNodeId,
 *      rendererInstanceId, mountedGeneration, eventId)` so late events from deleted nodes,
 *      key-reused instances, old Worker generations, or disposed sessions are rejected in O(1).
 *   3. Coordinates Worker crash/restart recovery (`beginWorkerRecovery` -> `completeWorkerRecovery`)
 *      without re-executing committed events, duplicating `CommerceDraftIntent`s, reviving disposed
 *      sessions, or destroying healthy mounted UI nodes.
 *   4. Emits `FULL_SNAPSHOT_RECOVERY` batches when a downstream Patch Consumer reports a revision gap
 *      or mid-batch native failure.
 *   5. Provides exact deterministic resource counts (`LifecycleResourceAccounting`) proving zero
 *      logical leaks after `disposeSession()`.
 *
 * Attribution: [PROJECT_DECISION] + [ENGINEERING_INFERENCE].
 */

import {
  createStateIdentity,
  isSameStateIdentity,
  isolateKeyOf,
  type EventDeliveryMode,
  type StateIdentity,
  type StreamTermination,
} from '@campus-shopping/intelligent-ui-compiler';
import type {
  EventDispatchReceipt,
  JsonValue,
  SafeRuntimeEvaluationOutput,
} from '@campus-shopping/intelligent-ui-runtime';

import {
  exportFullLogicalTreeSnapshot,
  reconcileEvaluationOutput,
} from '../algorithm/reconcileTree.js';
import type { RendererInstanceId, ScopedNodeId } from '../identity/scopedIdentity.js';
import { ReconcilerNodeIndex, type NodeEntry } from '../index/nodeIndex.js';
import {
  InteractionStateArbiter,
  type RecoveryEnvironmentKind,
} from '../interaction/interactionStateArbiter.js';
import {
  MessageIdentityCoordinator,
  type IncomingRawBlockDescriptor,
  type TurnIdentityRecord,
} from '../lifecycle/messageIdentityCoordinator.js';
import {
  UI_PATCH_PROTOCOL_VERSION,
  computeUiPatchBatchHash,
  type UiPatchBatch,
} from '../protocol/uiPatchProtocol.js';
import {
  DEFAULT_RECONCILER_FAULT_HOOKS,
  type ReconcilerFaultInjectionHooks,
} from '../testing/mutationHooks.js';
import {
  createReconcilerDiagnostic,
  type ReconcilerDiagnostic,
} from '../types/diagnostics.js';

export interface CreateReconcilerSessionParams {
  readonly sessionId: string;
  readonly conversationId: string;
  readonly messageId: string;
  readonly tenantId?: string | null;
  readonly instanceId?: string;
  readonly stateNamespace?: string;
  readonly ephemeralStreamId?: string;
  readonly logicalMessageId?: string;
  readonly initialBlocks?: readonly IncomingRawBlockDescriptor[];
  readonly maxLocalKeyLength?: number;
  readonly maxUiDepth?: number;
  readonly maxNodesPerTree?: number;
}

export interface IncomingUiEventCandidate {
  readonly sessionId: string;
  readonly scopedNodeId: ScopedNodeId;
  readonly rendererInstanceId: RendererInstanceId;
  readonly mountedGeneration: number;
  readonly eventName: string;
  readonly eventId: string;
  readonly payload?: JsonValue;
  readonly clientDedupKey?: string;
  readonly sourceWorkerGeneration?: number;
}

export type UiEventTargetValidationResult =
  | {
      readonly valid: true;
      readonly dispatchPlans: readonly {
        readonly dispatchSeq: number;
        readonly sessionId: string;
        readonly eventId: string;
        readonly deliveryMode: EventDeliveryMode;
        readonly payload: JsonValue | undefined;
        readonly scopedNodeId: ScopedNodeId;
        readonly rendererInstanceId: RendererInstanceId;
        readonly mountedGeneration: number;
      }[];
    }
  | {
      readonly valid: false;
      readonly rejectionCode:
        | 'REJECTED_DISPOSED_OR_UNKNOWN_SESSION'
        | 'REJECTED_STALE_WORKER_GENERATION'
        | 'REJECTED_DUPLICATE_EVENT_DELIVERY'
        | 'REJECTED_DELETED_NODE'
        | 'REJECTED_INSTANCE_OR_GENERATION_MISMATCH'
        | 'REJECTED_REVOKED_OR_UNBOUND_EVENT'
        | 'REJECTED_NOT_READY_EVENT';
      readonly diagnostic: ReconcilerDiagnostic;
    };

export interface LifecycleResourceAccounting {
  readonly activeSessions: number;
  readonly disposedSessionTombstones: number;
  readonly nodeIndexSize: number;
  readonly eventBindings: number;
  readonly revokedEventTombstones: number;
  readonly interactionRecords: number;
  readonly pendingOperations: number;
  readonly subscriptions: number;
  readonly retainedHandles: number;
  readonly runtimeCheckpoints: number;
  readonly activeTurnBindings: number;
}

export type PatchSubscriber = (batch: UiPatchBatch) => void;

interface InternalSessionRecord {
  readonly sessionId: string;
  readonly stateIdentity: StateIdentity;
  readonly stateIsolateKey: string;
  readonly logicalMessageId: string;
  readonly sessionEpoch: number;
  readonly index: ReconcilerNodeIndex;
  readonly arbiter: InteractionStateArbiter;
  readonly maxLocalKeyLength?: number;
  readonly maxUiDepth?: number;
  readonly maxNodesPerTree?: number;
  readonly subscribers: Set<PatchSubscriber>;
  readonly seenClientEventDedupKeys: Set<string>;
  readonly inFlightDispatches: Map<
    number,
    {
      readonly dispatchSeq: number;
      readonly eventId: string;
      readonly deliveryMode: EventDeliveryMode;
      readonly payload: JsonValue | undefined;
      readonly scopedNodeId: ScopedNodeId;
    }
  >;
  readonly committedEventsHistoryForMutantOnly: Array<{
    readonly eventId: string;
    readonly deliveryMode: EventDeliveryMode;
    readonly payload: JsonValue | undefined;
  }>;
  patchRevision: number;
  programRevision: number;
  runtimeRevision: number;
  streamTermination: StreamTermination;
  generationSeq: number;
  instanceSeq: number;
  dispatchSeq: number;
  hasMirroredCheckpoint: boolean;
  disposed: boolean;
}

export class ReconcilerSessionManager {
  private readonly sessions = new Map<string, InternalSessionRecord>();
  private readonly activeStateIsolateKeys = new Map<string, string>();
  private readonly disposedSessionIds = new Set<string>();
  private readonly identityCoordinator: MessageIdentityCoordinator;
  private readonly faultHooks: Readonly<Required<ReconcilerFaultInjectionHooks>>;
  private sessionEpochSeq = 0;
  private workerGeneration = 1;

  constructor(options?: { readonly faultHooks?: ReconcilerFaultInjectionHooks }) {
    this.faultHooks = Object.freeze({
      ...DEFAULT_RECONCILER_FAULT_HOOKS,
      ...(options?.faultHooks ?? {}),
    });
    this.identityCoordinator = new MessageIdentityCoordinator(this.faultHooks);
  }

  get currentWorkerGeneration(): number {
    return this.workerGeneration;
  }

  get messageCoordinator(): MessageIdentityCoordinator {
    return this.identityCoordinator;
  }

  isSessionDisposed(sessionId: string): boolean {
    return this.disposedSessionIds.has(sessionId);
  }

  createSession(params: CreateReconcilerSessionParams): {
    readonly sessionId: string;
    readonly stateIdentity: StateIdentity;
    readonly logicalMessageId: string;
    readonly sessionEpoch: number;
    readonly turnRecord: TurnIdentityRecord;
  } {
    if (this.disposedSessionIds.has(params.sessionId)) {
      throw new Error(
        `[IUI-RC-CONTRACT-004] Disposed sessionId "${params.sessionId}" is tombstoned and cannot be resurrected`,
      );
    }
    if (this.sessions.has(params.sessionId)) {
      throw new Error(`[IUI-RC-CONTRACT-004] Active sessionId "${params.sessionId}" already exists`);
    }

    const stateIdentity = createStateIdentity({
      tenantId: params.tenantId ?? null,
      conversationId: params.conversationId,
      messageId: params.messageId,
      instanceId: params.instanceId ?? 'doc',
      stateNamespace: params.stateNamespace,
    });
    const isolateKey = isolateKeyOf(stateIdentity);
    const conflictingSession = this.activeStateIsolateKeys.get(isolateKey);
    if (conflictingSession !== undefined) {
      throw new Error(
        `[IUI-RC-CONTRACT-004] 5-tuple StateIdentity collision with active session "${conflictingSession}"`,
      );
    }

    this.sessionEpochSeq += 1;
    const turnRecord = this.identityCoordinator.beginStreamingTurn({
      conversationId: params.conversationId,
      ephemeralStreamId: params.ephemeralStreamId ?? `stream-${params.messageId}`,
      primaryRuntimeSessionId: params.sessionId,
      logicalMessageId: params.logicalMessageId,
      initialBlocks: params.initialBlocks,
    });

    const rec: InternalSessionRecord = {
      sessionId: params.sessionId,
      stateIdentity,
      stateIsolateKey: isolateKey,
      logicalMessageId: turnRecord.logicalMessageId,
      sessionEpoch: this.sessionEpochSeq,
      index: new ReconcilerNodeIndex(),
      arbiter: new InteractionStateArbiter(),
      maxLocalKeyLength: params.maxLocalKeyLength,
      maxUiDepth: params.maxUiDepth,
      maxNodesPerTree: params.maxNodesPerTree,
      subscribers: new Set(),
      seenClientEventDedupKeys: new Set(),
      inFlightDispatches: new Map(),
      committedEventsHistoryForMutantOnly: [],
      patchRevision: 0,
      programRevision: 0,
      runtimeRevision: 0,
      streamTermination: 'STREAMING',
      generationSeq: 0,
      instanceSeq: 0,
      dispatchSeq: 0,
      hasMirroredCheckpoint: false,
      disposed: false,
    };

    this.sessions.set(params.sessionId, rec);
    this.activeStateIsolateKeys.set(isolateKey, params.sessionId);

    return Object.freeze({
      sessionId: rec.sessionId,
      stateIdentity: rec.stateIdentity,
      logicalMessageId: rec.logicalMessageId,
      sessionEpoch: rec.sessionEpoch,
      turnRecord,
    });
  }

  subscribePatches(sessionId: string, subscriber: PatchSubscriber): () => void {
    const rec = this.mustGetActiveSession(sessionId);
    rec.subscribers.add(subscriber);
    return () => {
      rec.subscribers.delete(subscriber);
    };
  }

  getNodeIndexMap(sessionId: string): ReadonlyMap<ScopedNodeId, NodeEntry> {
    return this.mustGetActiveSession(sessionId).index.asReadonlyMap();
  }

  getArbiter(sessionId: string): InteractionStateArbiter {
    return this.mustGetActiveSession(sessionId).arbiter;
  }

  markCheckpointMirrored(sessionId: string, present: boolean): void {
    const rec = this.sessions.get(sessionId);
    if (rec && !rec.disposed) {
      rec.hasMirroredCheckpoint = present;
    }
  }

  /**
   * Reconciles a `SafeRuntimeEvaluationOutput` from the Worker Runtime, enforcing workerGeneration
   * and disposed-session fencing so late outputs from dead sessions or killed Workers never apply.
   */
  reconcileRuntimeOutput(
    output: SafeRuntimeEvaluationOutput,
    sourceWorkerGeneration: number = this.workerGeneration,
  ):
    | { readonly accepted: true; readonly batch: UiPatchBatch }
    | { readonly accepted: false; readonly diagnostic: ReconcilerDiagnostic } {
    if (this.disposedSessionIds.has(output.sessionId) || !this.sessions.has(output.sessionId)) {
      return {
        accepted: false,
        diagnostic: createReconcilerDiagnostic({
          errorCode: 'IUI-RC-STALE-006',
          category: 'STALE_OR_DISORDERED_SNAPSHOT',
          severity: 'warning',
          recoveryAction: 'ignore_stale_or_duplicate',
          rawMessage: `Dropped late evaluation output for disposed or unknown session "${output.sessionId}"`,
          sessionId: output.sessionId,
          messageId: output.messageId,
          programRevision: output.programRevision,
          runtimeRevision: output.runtimeRevision,
        }),
      };
    }

    if (sourceWorkerGeneration < this.workerGeneration) {
      return {
        accepted: false,
        diagnostic: createReconcilerDiagnostic({
          errorCode: 'IUI-RC-STALE-006',
          category: 'STALE_OR_DISORDERED_SNAPSHOT',
          severity: 'warning',
          recoveryAction: 'ignore_stale_or_duplicate',
          rawMessage: `Dropped late Worker output from generation ${sourceWorkerGeneration} (active generation=${this.workerGeneration})`,
          sessionId: output.sessionId,
          messageId: output.messageId,
          programRevision: output.programRevision,
          runtimeRevision: output.runtimeRevision,
        }),
      };
    }

    const rec = this.sessions.get(output.sessionId)!;
    const batch = reconcileEvaluationOutput(
      {
        sessionId: rec.sessionId,
        logicalMessageId: rec.logicalMessageId,
        expectedStateIdentity: rec.stateIdentity,
        sessionEpoch: rec.sessionEpoch,
        workerGeneration: this.workerGeneration,
        currentPatchRevision: rec.patchRevision,
        index: rec.index,
        arbiter: rec.arbiter,
        allocateGeneration: () => {
          rec.generationSeq += 1;
          return rec.generationSeq;
        },
        allocateInstanceSeq: () => {
          rec.instanceSeq += 1;
          return rec.instanceSeq;
        },
        maxLocalKeyLength: rec.maxLocalKeyLength,
        maxUiDepth: rec.maxUiDepth,
        maxNodesPerTree: rec.maxNodesPerTree,
        faultHooks: this.faultHooks,
      },
      output,
    );

    const rejectedByContractOrStale = batch.diagnostics.some(
      (d) => d.errorCode === 'IUI-RC-CONTRACT-004' || d.errorCode === 'IUI-RC-STALE-006',
    );
    if (rejectedByContractOrStale) {
      return {
        accepted: false,
        diagnostic: batch.diagnostics[0],
      };
    }

    rec.patchRevision = batch.targetRevision;
    rec.programRevision = output.programRevision;
    rec.runtimeRevision = output.runtimeRevision;
    rec.streamTermination = output.streamTermination;

    for (const sub of rec.subscribers) {
      sub(batch);
    }

    return { accepted: true, batch };
  }

  /**
   * Produces a full snapshot recovery `UiPatchBatch` (`FULL_SNAPSHOT_RECOVERY`) to resynchronize
   * any downstream Patch Consumer that experienced a revision gap or native apply rollback.
   */
  createFullSnapshotRecoveryBatch(sessionId: string): UiPatchBatch {
    const rec = this.mustGetActiveSession(sessionId);
    const baseRevision = rec.patchRevision;
    const targetRevision = baseRevision + 1;
    rec.patchRevision = targetRevision;

    const fullSnapshot = exportFullLogicalTreeSnapshot(rec.index);
    const emptyOps = Object.freeze([]);
    const batchHash = computeUiPatchBatchHash({
      protocolVersion: UI_PATCH_PROTOCOL_VERSION,
      deliveryKind: 'FULL_SNAPSHOT_RECOVERY',
      sessionId: rec.sessionId,
      stateIdentity: rec.stateIdentity,
      baseRevision,
      targetRevision,
      programRevision: rec.programRevision,
      runtimeRevision: rec.runtimeRevision,
      operations: emptyOps,
      fullSnapshot,
    });
    const patchBatchId = `pbatch::${rec.sessionId}::snap-${baseRevision}->${targetRevision}::${batchHash.slice(7, 23)}`;

    return Object.freeze({
      protocolVersion: UI_PATCH_PROTOCOL_VERSION,
      patchBatchId,
      batchHash,
      deliveryKind: 'FULL_SNAPSHOT_RECOVERY',
      sessionId: rec.sessionId,
      messageId: rec.stateIdentity.messageId,
      logicalMessageId: rec.logicalMessageId,
      stateIdentity: rec.stateIdentity,
      sessionEpoch: rec.sessionEpoch,
      workerGeneration: this.workerGeneration,
      baseRevision,
      targetRevision,
      programRevision: rec.programRevision,
      runtimeRevision: rec.runtimeRevision,
      streamTermination: rec.streamTermination,
      operations: emptyOps,
      fullSnapshot,
      draftIntents: Object.freeze([]),
      diagnostics: Object.freeze([]),
      metrics: Object.freeze({
        inputNodesVisited: fullSnapshot.totalNodeCount,
        subtreesSkippedByRef: 0,
        indexLookups: 0,
        indexSizeAfter: rec.index.size,
        activeEventBindingsAfter: rec.index.activeEventBindingCount,
        interactionRecordsAfter: rec.arbiter.recordCount,
        operationsCount: 0,
        mountCount: 0,
        insertCount: 0,
        removeCount: 0,
        moveCount: 0,
        replaceCount: 0,
        propUpdateCount: 0,
        propRemoveCount: 0,
        textUpdateCount: 0,
        eventUpdateCount: 0,
        eventRemoveCount: 0,
        reorderGroupCount: 0,
        completionTransitionCount: 0,
        isNoOp: false,
        reconcileDurationMs: 0,
      }),
    });
  }

  /**
   * Validates an incoming UI event from a native renderer against live NodeEntry existence,
   * exact `(rendererInstanceId, mountedGeneration)` match, active event binding readiness,
   * client deduplication key, and active `workerGeneration`.
   */
  prepareUiEventDispatch(candidate: IncomingUiEventCandidate): UiEventTargetValidationResult {
    const rec = this.sessions.get(candidate.sessionId);
    if (!rec || rec.disposed || this.disposedSessionIds.has(candidate.sessionId)) {
      return {
        valid: false,
        rejectionCode: 'REJECTED_DISPOSED_OR_UNKNOWN_SESSION',
        diagnostic: createReconcilerDiagnostic({
          errorCode: 'IUI-RC-EVENT-008',
          category: 'STALE_OR_REVOKED_EVENT_TARGET',
          severity: 'warning',
          recoveryAction: 'drop_invalid_event',
          rawMessage: `Rejected UI event "${candidate.eventId}" for disposed or unknown session "${candidate.sessionId}"`,
          sessionId: candidate.sessionId,
          messageId: candidate.sessionId,
          scopedNodeId: candidate.scopedNodeId,
        }),
      };
    }

    if (
      candidate.sourceWorkerGeneration !== undefined &&
      candidate.sourceWorkerGeneration < this.workerGeneration
    ) {
      return {
        valid: false,
        rejectionCode: 'REJECTED_STALE_WORKER_GENERATION',
        diagnostic: createReconcilerDiagnostic({
          errorCode: 'IUI-RC-EVENT-008',
          category: 'STALE_OR_REVOKED_EVENT_TARGET',
          severity: 'warning',
          recoveryAction: 'drop_invalid_event',
          rawMessage: `Rejected UI event "${candidate.eventId}" from stale workerGeneration=${candidate.sourceWorkerGeneration}`,
          sessionId: rec.sessionId,
          messageId: rec.stateIdentity.messageId,
          scopedNodeId: candidate.scopedNodeId,
        }),
      };
    }

    if (candidate.clientDedupKey !== undefined) {
      if (rec.seenClientEventDedupKeys.has(candidate.clientDedupKey)) {
        return {
          valid: false,
          rejectionCode: 'REJECTED_DUPLICATE_EVENT_DELIVERY',
          diagnostic: createReconcilerDiagnostic({
            errorCode: 'IUI-RC-EVENT-008',
            category: 'STALE_OR_REVOKED_EVENT_TARGET',
            severity: 'info',
            recoveryAction: 'drop_invalid_event',
            rawMessage: `Deduplicated repeated client event delivery "${candidate.clientDedupKey}"`,
            sessionId: rec.sessionId,
            messageId: rec.stateIdentity.messageId,
            scopedNodeId: candidate.scopedNodeId,
          }),
        };
      }
    }

    const nodeEntry = rec.index.get(candidate.scopedNodeId);
    if (!nodeEntry || nodeEntry.lifecycle !== 'MOUNTED') {
      return {
        valid: false,
        rejectionCode: 'REJECTED_DELETED_NODE',
        diagnostic: createReconcilerDiagnostic({
          errorCode: 'IUI-RC-EVENT-008',
          category: 'STALE_OR_REVOKED_EVENT_TARGET',
          severity: 'warning',
          recoveryAction: 'drop_invalid_event',
          rawMessage: `Rejected delayed event "${candidate.eventId}": target node "${candidate.scopedNodeId}" was deleted`,
          sessionId: rec.sessionId,
          messageId: rec.stateIdentity.messageId,
          scopedNodeId: candidate.scopedNodeId,
        }),
      };
    }

    if (!this.faultHooks.ignoreEventGeneration) {
      if (
        nodeEntry.rendererInstanceId !== candidate.rendererInstanceId ||
        nodeEntry.mountedGeneration !== candidate.mountedGeneration
      ) {
        return {
          valid: false,
          rejectionCode: 'REJECTED_INSTANCE_OR_GENERATION_MISMATCH',
          diagnostic: createReconcilerDiagnostic({
            errorCode: 'IUI-RC-EVENT-008',
            category: 'STALE_OR_REVOKED_EVENT_TARGET',
            severity: 'warning',
            recoveryAction: 'drop_invalid_event',
            rawMessage: `Rejected stale generation event on reused key "${candidate.scopedNodeId}" (event gen=${candidate.mountedGeneration}, mounted gen=${nodeEntry.mountedGeneration})`,
            sessionId: rec.sessionId,
            messageId: rec.stateIdentity.messageId,
            scopedNodeId: candidate.scopedNodeId,
          }),
        };
      }
    }

    const activeBinding = rec.index.getActiveEvent(candidate.eventId);
    const nodeBinding = nodeEntry.events[candidate.eventName];
    if (
      !activeBinding ||
      !nodeBinding ||
      nodeBinding.eventId !== candidate.eventId ||
      (!this.faultHooks.ignoreEventGeneration &&
        activeBinding.mountedGeneration !== nodeEntry.mountedGeneration)
    ) {
      return {
        valid: false,
        rejectionCode: 'REJECTED_REVOKED_OR_UNBOUND_EVENT',
        diagnostic: createReconcilerDiagnostic({
          errorCode: 'IUI-RC-EVENT-008',
          category: 'STALE_OR_REVOKED_EVENT_TARGET',
          severity: 'warning',
          recoveryAction: 'drop_invalid_event',
          rawMessage: `Rejected revoked or unbound eventId "${candidate.eventId}" on "${candidate.scopedNodeId}"`,
          sessionId: rec.sessionId,
          messageId: rec.stateIdentity.messageId,
          scopedNodeId: candidate.scopedNodeId,
        }),
      };
    }

    if (!nodeBinding.ready) {
      return {
        valid: false,
        rejectionCode: 'REJECTED_NOT_READY_EVENT',
        diagnostic: createReconcilerDiagnostic({
          errorCode: 'IUI-RC-EVENT-008',
          category: 'STALE_OR_REVOKED_EVENT_TARGET',
          severity: 'info',
          recoveryAction: 'drop_invalid_event',
          rawMessage: `Rejected unready event "${candidate.eventId}" on "${candidate.scopedNodeId}"`,
          sessionId: rec.sessionId,
          messageId: rec.stateIdentity.messageId,
          scopedNodeId: candidate.scopedNodeId,
        }),
      };
    }

    if (candidate.clientDedupKey !== undefined) {
      rec.seenClientEventDedupKeys.add(candidate.clientDedupKey);
    }

    const buildPlan = () => {
      rec.dispatchSeq += 1;
      const plan = Object.freeze({
        dispatchSeq: rec.dispatchSeq,
        sessionId: rec.sessionId,
        eventId: nodeBinding.eventId,
        deliveryMode: nodeBinding.deliveryMode,
        payload: candidate.payload,
        scopedNodeId: nodeEntry.scopedNodeId,
        rendererInstanceId: nodeEntry.rendererInstanceId,
        mountedGeneration: nodeEntry.mountedGeneration,
      });
      rec.inFlightDispatches.set(plan.dispatchSeq, {
        dispatchSeq: plan.dispatchSeq,
        eventId: plan.eventId,
        deliveryMode: plan.deliveryMode,
        payload: plan.payload,
        scopedNodeId: plan.scopedNodeId,
      });
      return plan;
    };

    const firstPlan = buildPlan();
    // Mutant M27 ONLY: duplicate dispatch for a single user action
    const plans = this.faultHooks.duplicateUserEventDispatch
      ? Object.freeze([firstPlan, buildPlan()])
      : Object.freeze([firstPlan]);

    return {
      valid: true,
      dispatchPlans: plans,
    };
  }

  /**
   * Processes an `EventDispatchReceipt` from the Worker Runtime: updates causal watermarks,
   * retires or rolls back optimistic Tier C transient state, and reconciles `receipt.output`
   * (or forces authoritative rollback prop restoration on `ROLLED_BACK`).
   */
  completeUiEventDispatch(params: {
    readonly sessionId: string;
    readonly localDispatchSeq: number;
    readonly receipt: EventDispatchReceipt;
    readonly sourceWorkerGeneration?: number;
  }): UiPatchBatch | null {
    const rec = this.sessions.get(params.sessionId);
    if (!rec || rec.disposed || this.disposedSessionIds.has(params.sessionId)) {
      return null;
    }
    if (
      params.sourceWorkerGeneration !== undefined &&
      params.sourceWorkerGeneration < this.workerGeneration
    ) {
      return null;
    }

    const tracked = rec.inFlightDispatches.get(params.localDispatchSeq);
    rec.inFlightDispatches.delete(params.localDispatchSeq);

    if (params.receipt.status === 'COMMITTED' && tracked) {
      rec.committedEventsHistoryForMutantOnly.push({
        eventId: tracked.eventId,
        deliveryMode: tracked.deliveryMode,
        payload: tracked.payload,
      });
    }

    rec.arbiter.acknowledgeEventReceipt({
      dispatchSeq: params.localDispatchSeq,
      status: params.receipt.status,
      runtimeRevision: params.receipt.runtimeRevision,
      targetScopedNodeId: tracked?.scopedNodeId,
    });

    if (params.receipt.output) {
      const res = this.reconcileRuntimeOutput(
        params.receipt.output,
        params.sourceWorkerGeneration ?? this.workerGeneration,
      );
      return res.accepted ? res.batch : null;
    }
    return null;
  }

  /**
   * Coordinates Worker restart recovery:
   *   1. Increments `workerGeneration` to fence off all late RPC/patch responses from the dead Worker.
   *   2. Clears abandoned in-flight RPC queues on surviving live sessions while preserving mounted
   *      `NodeEntry`s, focus, selection, scroll, and committed states.
   *   3. Refuses to restore any tombstoned `disposedSessionIds`.
   */
  handleWorkerRestarted(
    boundary: RecoveryEnvironmentKind = 'WORKER_RESTART_IN_MEMORY_DOM',
  ): {
    readonly nextWorkerGeneration: number;
    readonly restorableSessionIds: readonly string[];
    readonly mutantReplayEventsBySession: Readonly<
      Record<
        string,
        readonly {
          readonly eventId: string;
          readonly deliveryMode: EventDeliveryMode;
          readonly payload: JsonValue | undefined;
        }[]
      >
    >;
  } {
    this.workerGeneration += 1;
    const restorable: string[] = [];
    const mutantReplay: Record<
      string,
      readonly {
        readonly eventId: string;
        readonly deliveryMode: EventDeliveryMode;
        readonly payload: JsonValue | undefined;
      }[]
    > = {};

    for (const [sid, rec] of this.sessions.entries()) {
      if (rec.disposed || this.disposedSessionIds.has(sid)) {
        continue;
      }
      rec.inFlightDispatches.clear();
      rec.arbiter.applyRecoveryBoundaryPolicy(boundary);
      restorable.push(sid);
      if (this.faultHooks.replayCommittedEventsOnWorkerRecovery) {
        mutantReplay[sid] = Object.freeze([...rec.committedEventsHistoryForMutantOnly]);
      }
    }

    return Object.freeze({
      nextWorkerGeneration: this.workerGeneration,
      restorableSessionIds: Object.freeze(restorable),
      mutantReplayEventsBySession: Object.freeze(mutantReplay),
    });
  }

  validateSessionRestoreTarget(sessionId: string, checkpointStateIdentity: StateIdentity): boolean {
    if (this.disposedSessionIds.has(sessionId)) {
      return false;
    }
    const rec = this.sessions.get(sessionId);
    if (!rec || rec.disposed) {
      return false;
    }
    return isSameStateIdentity(rec.stateIdentity, checkpointStateIdentity);
  }

  /**
   * Deterministic session teardown: zeroes 100% of logical resources owned by `sessionId`,
   * emits a final `DISPOSE_TREE` batch to subscribers, records anti-resurrection tombstone,
   * and returns an idempotent receipt on repeated `disposeSession()` calls.
   */
  disposeSession(sessionId: string): {
    readonly alreadyDisposed: boolean;
    readonly disposedBatch: UiPatchBatch | null;
  } {
    if (this.disposedSessionIds.has(sessionId) && !this.sessions.has(sessionId)) {
      return Object.freeze({ alreadyDisposed: true, disposedBatch: null });
    }

    this.disposedSessionIds.add(sessionId);
    const rec = this.sessions.get(sessionId);
    if (!rec) {
      return Object.freeze({ alreadyDisposed: true, disposedBatch: null });
    }

    const disposedNodeCount = rec.index.size;
    const baseRevision = rec.patchRevision;
    const targetRevision = baseRevision + 1;
    const ops = Object.freeze([
      Object.freeze({
        op: 'DISPOSE_TREE' as const,
        reason: 'SESSION_DISPOSED' as const,
        disposedNodeCount,
      }),
    ]);
    const batchHash = computeUiPatchBatchHash({
      protocolVersion: UI_PATCH_PROTOCOL_VERSION,
      deliveryKind: 'INCREMENTAL_PATCH',
      sessionId: rec.sessionId,
      stateIdentity: rec.stateIdentity,
      baseRevision,
      targetRevision,
      programRevision: rec.programRevision,
      runtimeRevision: rec.runtimeRevision,
      operations: ops,
    });
    const disposeBatch: UiPatchBatch = Object.freeze({
      protocolVersion: UI_PATCH_PROTOCOL_VERSION,
      patchBatchId: `pbatch::${rec.sessionId}::dispose-${baseRevision}->${targetRevision}::${batchHash.slice(7, 23)}`,
      batchHash,
      deliveryKind: 'INCREMENTAL_PATCH',
      sessionId: rec.sessionId,
      messageId: rec.stateIdentity.messageId,
      logicalMessageId: rec.logicalMessageId,
      stateIdentity: rec.stateIdentity,
      sessionEpoch: rec.sessionEpoch,
      workerGeneration: this.workerGeneration,
      baseRevision,
      targetRevision,
      programRevision: rec.programRevision,
      runtimeRevision: rec.runtimeRevision,
      streamTermination: rec.streamTermination,
      operations: ops,
      draftIntents: Object.freeze([]),
      diagnostics: Object.freeze([]),
      metrics: Object.freeze({
        inputNodesVisited: 0,
        subtreesSkippedByRef: 0,
        indexLookups: 0,
        indexSizeAfter: 0,
        activeEventBindingsAfter: 0,
        interactionRecordsAfter: 0,
        operationsCount: 1,
        mountCount: 0,
        insertCount: 0,
        removeCount: 0,
        moveCount: 0,
        replaceCount: 0,
        propUpdateCount: 0,
        propRemoveCount: 0,
        textUpdateCount: 0,
        eventUpdateCount: 0,
        eventRemoveCount: 0,
        reorderGroupCount: 0,
        completionTransitionCount: 0,
        isNoOp: false,
        reconcileDurationMs: 0,
      }),
    });

    for (const sub of rec.subscribers) {
      sub(disposeBatch);
    }

    rec.disposed = true;
    rec.subscribers.clear();
    rec.inFlightDispatches.clear();
    rec.seenClientEventDedupKeys.clear();
    rec.committedEventsHistoryForMutantOnly.length = 0;
    rec.hasMirroredCheckpoint = false;
    rec.arbiter.clearAll();
    rec.index.clearAll(this.faultHooks);
    this.activeStateIsolateKeys.delete(rec.stateIsolateKey);
    this.identityCoordinator.disposeTurn(rec.logicalMessageId);

    if (!this.faultHooks.retainNodeIndexAfterDispose) {
      this.sessions.delete(sessionId);
    }

    return Object.freeze({
      alreadyDisposed: false,
      disposedBatch: disposeBatch,
    });
  }

  getLifecycleResourceMetrics(): LifecycleResourceAccounting {
    let activeSessions = 0;
    let nodeIndexSize = 0;
    let eventBindings = 0;
    let revokedEventTombstones = 0;
    let interactionRecords = 0;
    let pendingOperations = 0;
    let subscriptions = 0;
    let retainedHandles = 0;
    let runtimeCheckpoints = 0;

    for (const rec of this.sessions.values()) {
      if (!rec.disposed) {
        activeSessions += 1;
      }
      nodeIndexSize += rec.index.size;
      eventBindings += rec.index.activeEventBindingCount;
      revokedEventTombstones += rec.index.revokedEventTombstoneCount;
      interactionRecords += rec.arbiter.recordCount;
      pendingOperations += rec.inFlightDispatches.size;
      subscriptions += rec.subscribers.size;
      retainedHandles += rec.index.size;
      if (rec.hasMirroredCheckpoint) {
        runtimeCheckpoints += 1;
      }
    }

    return Object.freeze({
      activeSessions,
      disposedSessionTombstones: this.disposedSessionIds.size,
      nodeIndexSize,
      eventBindings,
      revokedEventTombstones,
      interactionRecords,
      pendingOperations,
      subscriptions,
      retainedHandles,
      runtimeCheckpoints,
      activeTurnBindings: this.identityCoordinator.activeTurnCount,
    });
  }

  private mustGetActiveSession(sessionId: string): InternalSessionRecord {
    const rec = this.sessions.get(sessionId);
    if (!rec || rec.disposed || this.disposedSessionIds.has(sessionId)) {
      throw new Error(`Session "${sessionId}" is not active or has been disposed`);
    }
    return rec;
  }
}
