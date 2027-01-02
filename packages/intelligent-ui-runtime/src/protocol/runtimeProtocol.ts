/**
 * Phase 03 Platform-Agnostic Runtime Protocol, Evaluation Output Contract (Phase 04 Handover)
 * & Host <-> Worker Structured RPC Messages.
 *
 * Strictly platform-independent: ZERO DOM nodes, ZERO Vue instances, ZERO React elements,
 * ZERO QuickJS handles, ZERO host closures, ZERO arbitrary HTML strings.
 */

import type {
  BlockPatchEnvelope,
  CompletionStatus,
  EventDeliveryMode,
  ExecutionEligibility,
  HostBridgeContract,
  ProgramManifest,
  ResourceKind,
  SourceSpan,
  StateIdentity,
  StreamTermination,
} from '@campus-shopping/intelligent-ui-compiler';

import type { RuntimeDiagnostic } from '../diagnostics/runtimeDiagnostics.js';
import type { RuntimeBoundaryLimits, RuntimeQuotaConfig } from '../limits/quotasAndLimits.js';
import type { SandboxMutationFlags } from '../sandbox/quickjsEngine.js';

export const AUTHORITATIVE_MANIFEST_VERSION = 'iui-program/1.0' as const;
export const AUTHORITATIVE_ABI_VERSION = 'iui-runtime-abi/1.0' as const;
export const AUTHORITATIVE_PATCH_VERSION = 'iui-patch/1.0' as const;
export const AUTHORITATIVE_PROTOCOL_IDENTIFIER = 'iui-lang/1.0' as const;
export const AUTHORITATIVE_LANGUAGE_VERSION = '1.0.0' as const;
export const RUNTIME_OUTPUT_CONTRACT_VERSION = 'iui-runtime-output/1.0' as const;

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | readonly JsonValue[] | { readonly [key: string]: JsonValue };

export interface ReadonlyCatalogItem {
  readonly skuId: string;
  readonly productId?: string;
  readonly title: string;
  readonly priceCent: number;
  readonly priceYuan?: number;
  readonly stock: number;
  readonly quoteVersion?: number;
  readonly attributes?: Readonly<Record<string, JsonValue>>;
  readonly [extraKey: string]: JsonValue | undefined;
}

export interface EvaluatedEventBindingRef {
  readonly eventId: string;
  readonly eventName: string;
  readonly deliveryMode: EventDeliveryMode;
  readonly ready: boolean;
  readonly origin: 'static_instruction' | 'state_bind' | 'dynamic_element';
}

export interface ResourceSlotView {
  readonly __iuiResourceRef: true;
  readonly resourceId: string;
  readonly kind: ResourceKind;
  readonly status: 'pending' | 'ready' | 'error' | 'unbound';
  readonly resourceVersion: number;
  readonly authoritative: boolean;
  readonly readOnly: true;
  readonly params: Readonly<Record<string, JsonValue>>;
  readonly data: JsonValue;
  readonly errorCode?: string;
}

export interface EvaluatedUiNode {
  readonly nodeId: string;
  readonly parentScopePath: string;
  readonly blockId: string | null;
  readonly scopeId: string;
  readonly nodeKind: 'markdown' | 'element' | 'fragment' | 'text' | 'error' | 'pending';
  readonly componentType: string | null;
  readonly localKey: string | null;
  readonly localKeyType?: 'string' | 'number' | null;
  readonly textContent?: string;
  readonly props: Readonly<Record<string, JsonValue>>;
  readonly events: Readonly<Record<string, EvaluatedEventBindingRef>>;
  readonly children: readonly EvaluatedUiNode[];
  readonly syntheticAutoClosed: boolean;
  readonly completionStatus: CompletionStatus;
  readonly executionEligibility: ExecutionEligibility;
  readonly sourceSpan?: SourceSpan;
  readonly openingTagSpan?: SourceSpan;
  readonly isolatedDiagnostic?: RuntimeDiagnostic;
}

export interface CommerceDraftIntentItem {
  readonly skuId: string;
  readonly quantity: number;
}

export interface CommerceDraftIntentRecord {
  readonly intentId: string;
  readonly nodeId: string;
  readonly messageId: string;
  readonly runtimeRevision: number;
  readonly authoritativeWriteAllowed: false;
  readonly requiresUserConfirmation: true;
  readonly proposalResourceId: string | null;
  readonly items: readonly CommerceDraftIntentItem[];
}

export interface ResourcePrefetchRequest {
  readonly messageId: string;
  readonly resourceId: string;
  readonly declarationId: string;
  readonly blockId: string;
  readonly scopeId: string;
  readonly kind: ResourceKind;
  readonly normalizedParameters: Readonly<Record<string, JsonValue>>;
  readonly authoritative: boolean;
  readonly revision: number;
}

export interface QuickJsEngineIdentity {
  readonly engineFamily: 'quickjs-ng';
  readonly engineVersion: '0.12.1';
  readonly cEngineBanner: string;
  readonly bindingPackage: '@jitl/quickjs-ng-wasmfile-release-sync';
  readonly bindingVersion: '0.32.0';
  readonly corePackage: 'quickjs-emscripten-core';
  readonly coreVersion: '0.32.0';
  readonly wasmLoaded: boolean;
  readonly wasmByteLength: number;
  readonly wasmMagicVerified: boolean;
  readonly wasmDeliveryMode: 'local_same_origin_url' | 'local_preloaded_arraybuffer';
  readonly workerGlobalNetworkLocked: boolean;
  readonly workerGlobalStorageLocked: boolean;
  readonly hostRealmModelCodeExecutions: 0;
  readonly probeProofToken: string;
}

/**
 * Explicit 4-tier memory accounting strictly separating QuickJS VM internal heap,
 * WebAssembly linear memory pages, Worker V8 heap, and browser process note (Section 13).
 */
export interface RuntimeMemoryBreakdown {
  readonly quickjsVmHeapUsedBytes: number;
  readonly quickjsVmHeapLimitBytes: number;
  readonly quickjsVmMallocCount: number;
  readonly quickjsVmObjectCount: number;
  readonly quickjsVmAtomCount: number;
  readonly quickjsVmStringCount: number;
  readonly wasmLinearMemoryBytes: number;
  readonly workerHostJsHeapUsedBytes: number | null;
  readonly browserProcessScopeNote: 'VM_16MIB_QUOTA_APPLIES_TO_QUICKJS_HEAP_NOT_TOTAL_BROWSER_PROCESS';
}

export interface RuntimeLifecycleStats {
  readonly liveVmCount: number;
  readonly liveContextCount: number;
  readonly liveHandleCount: number;
  readonly disposedHandleCount: number;
  readonly totalAllocatedHandleCount: number;
  readonly activeFragmentCount: number;
  readonly retiredFragmentCount: number;
  readonly waitingFragmentCount: number;
  readonly activeEventCount: number;
  readonly revokedEventCount: number;
  readonly activeStateSlotCount: number;
  readonly activeDerivedSlotCount: number;
  readonly activeResourceSlotCount: number;
  readonly vmRebuildCount: number;
  readonly transactionCommitCount: number;
  readonly transactionRollbackCount: number;
}

export interface EvaluationTimingMetrics {
  readonly evaluationWallMs: number;
  /** Time from failure detection to healthy state restored (excludes pre-timeout execution slice!). */
  readonly rollbackRecoveryMs: number | null;
  /** Full user-perceived duration from event enqueue to response ready. */
  readonly userPerceivedTotalMs: number | null;
  readonly checkpointSaveMs: number;
  readonly derivedRecomputedCount: number;
  readonly derivedSkippedCount: number;
  readonly newlyCompiledFragments: number;
  readonly idempotentSkippedFragments: number;
  readonly stateInitializerCallsBySlot: Readonly<Record<string, number>>;
}

export interface SafeRuntimeEvaluationOutput {
  readonly contractVersion: typeof RUNTIME_OUTPUT_CONTRACT_VERSION;
  readonly sessionId: string;
  readonly messageId: string;
  readonly stateIdentity: StateIdentity;
  readonly programRevision: number;
  readonly runtimeRevision: number;
  readonly streamTermination: StreamTermination;
  readonly evaluatedNodes: readonly EvaluatedUiNode[];
  readonly changedNodeIds: readonly string[];
  readonly committedStateSnapshot: Readonly<Record<string, JsonValue>>;
  readonly derivedSnapshot: Readonly<Record<string, JsonValue>>;
  readonly draftIntents: readonly CommerceDraftIntentRecord[];
  readonly prefetchRequests: readonly ResourcePrefetchRequest[];
  readonly diagnostics: readonly RuntimeDiagnostic[];
  readonly timing: EvaluationTimingMetrics;
  readonly lifecycleStats: RuntimeLifecycleStats;
  readonly memory: RuntimeMemoryBreakdown;
}

export type EventDispatchStatus =
  | 'COMMITTED'
  | 'COALESCED_SUPERSEDED'
  | 'ROLLED_BACK'
  | 'REJECTED_NOT_READY'
  | 'REJECTED_REVOKED'
  | 'REJECTED_ISOLATED'
  | 'REJECTED_DISPOSED'
  | 'REJECTED_BOUNDARY';

export interface EventDispatchReceipt {
  readonly dispatchSeq: number;
  readonly eventId: string;
  readonly deliveryMode: EventDeliveryMode;
  readonly status: EventDispatchStatus;
  readonly coalescedCount: number;
  readonly programRevision: number;
  readonly runtimeRevision: number;
  readonly executionElapsedMs: number;
  /** Pure recovery time from failure detection to healthy state restoration (`< 15 ms` target). */
  readonly rollbackRecoveryMs: number | null;
  /** End-to-end user-perceived elapsed time (`executionElapsedMs + recovery + queue/IPC`). */
  readonly userPerceivedTotalMs: number;
  readonly diagnostics: readonly RuntimeDiagnostic[];
  readonly output: SafeRuntimeEvaluationOutput | null;
}

export interface ResourceInjectionReceipt {
  readonly status:
    | 'APPLIED'
    | 'IGNORED_DUPLICATE_VERSION'
    | 'REJECTED_STALE_VERSION'
    | 'REJECTED_IDENTITY_MISMATCH'
    | 'REJECTED_DISPOSED_SESSION'
    | 'REJECTED_BOUNDARY';
  readonly messageId: string;
  readonly resourceId: string;
  readonly acceptedResourceVersion: number;
  readonly affectedNodeIds: readonly string[];
  readonly diagnostics: readonly RuntimeDiagnostic[];
  readonly output: SafeRuntimeEvaluationOutput | null;
}

export interface HealthyCheckpointResourceRecord {
  readonly resourceId: string;
  readonly declarationId: string;
  readonly messageId: string;
  readonly blockId: string;
  readonly scopeId: string;
  readonly kind: ResourceKind;
  readonly normalizedParameters: Readonly<Record<string, JsonValue>>;
  readonly authoritative: boolean;
  readonly compilerRevision: number;
  readonly resourceVersion: number;
  readonly status: 'pending' | 'ready' | 'error';
  readonly data: JsonValue;
  readonly errorCode?: string;
  readonly targetComponentNodeIds: readonly string[];
  readonly prefetchDispatched: boolean;
}

export interface CommittedClosureObjectSnapshot {
  readonly kind: 'object' | 'array';
  readonly depth: number;
  readonly entries: JsonValue;
}

export interface CommittedClosureCellSnapshot {
  readonly value: JsonValue;
  readonly isScopeRoot: boolean;
  readonly isConst?: boolean;
  readonly isParam?: boolean;
}

export interface CommittedClosureSnapshot {
  readonly nextObjId: number;
  readonly nextCellSeq?: number;
  readonly nextFnInstId?: number;
  readonly objects: Readonly<Record<string, CommittedClosureObjectSnapshot>>;
  readonly scopeRoots: Readonly<Record<string, JsonValue>>;
  readonly scopeCells: Readonly<Record<string, JsonValue>>;
  readonly cells?: Readonly<Record<string, CommittedClosureCellSnapshot>>;
}

export interface WorkerRecoveryStageBreakdownMs {
  readonly workerSpawnAndRpcConnectMs: number;
  readonly wasmLoadMs: number;
  readonly programFragmentRecompileMs: number;
  readonly stateSlotRestoreMs: number;
  readonly closureEnvironmentRestoreMs: number;
  readonly resourceBindingRestoreMs: number;
  readonly eventRebindAndTreeEvalMs: number;
}

export interface WorkerRecoveryRestoredCounts {
  readonly stateSlotCount: number;
  readonly closureCellCount: number;
  readonly closureObjectCount: number;
  readonly callableFunctionBindingCount: number;
  readonly eventBindingCount: number;
}

export interface CheckpointSessionRestoreMetrics {
  readonly programFragmentRecompileMs: number;
  readonly stateSlotRestoreMs: number;
  readonly closureEnvironmentRestoreMs: number;
  readonly resourceBindingRestoreMs: number;
  readonly eventRebindAndTreeEvalMs: number;
  readonly restoredCounts: WorkerRecoveryRestoredCounts;
}

/**
 * Pure JSON-serializable Healthy Checkpoint (ZERO QuickJS function/object handles!).
 * Updated ONLY after successful commits; safely survives both VM rebuilds and Worker restarts.
 */
export interface HealthyRuntimeCheckpoint {
  readonly checkpointVersion: 'iui-checkpoint/1.0';
  readonly sessionId: string;
  readonly messageId: string;
  readonly conversationId: string;
  readonly tenantId: string | null;
  readonly stateIdentity: StateIdentity;
  readonly lastPatchSequence: number;
  readonly programRevision: number;
  readonly runtimeRevision: number;
  readonly streamTermination: StreamTermination;
  readonly hostBridgeContract: HostBridgeContract;
  readonly catalogItems: readonly ReadonlyCatalogItem[];
  readonly committedStateValues: Readonly<Record<string, JsonValue>>;
  readonly stateInitializerCallCounts: Readonly<Record<string, number>>;
  readonly committedDerivedValues: Readonly<Record<string, JsonValue>>;
  readonly committedClosureState?: CommittedClosureSnapshot;
  readonly manifestSnapshot: ProgramManifest;
  readonly retiredFragmentIds: readonly string[];
  readonly isolatedNodeDiagnostics: Readonly<Record<string, RuntimeDiagnostic>>;
  readonly textBuffersByNodeId: Readonly<Record<string, string>>;
  readonly resourceSlots: readonly HealthyCheckpointResourceRecord[];
  readonly lastHealthyEvaluatedNodes: readonly EvaluatedUiNode[];
  /** Populated ONLY under anti-cheat mutant R2-MUT-11 (`r2ReplayLastCommittedEventOnRestore`). */
  readonly lastCommittedEventForMutant?: {
    readonly eventId: string;
    readonly deliveryMode: EventDeliveryMode;
    readonly payload: JsonValue | undefined;
  };
}

export interface CreateSessionRequestPayload {
  readonly sessionId: string;
  readonly messageId: string;
  readonly conversationId: string;
  readonly tenantId: string | null;
  readonly instanceId?: string;
  readonly stateNamespace?: string;
  readonly catalogItems?: readonly ReadonlyCatalogItem[];
  readonly hostBridgeContract?: HostBridgeContract;
}

export type WorkerRpcRequest =
  | {
      readonly rpcId: number;
      readonly kind: 'INIT_WORKER';
      readonly wasmBinary?: ArrayBuffer;
      readonly wasmUrl?: string;
      readonly quotas?: Partial<RuntimeQuotaConfig>;
      readonly limits?: Partial<RuntimeBoundaryLimits>;
      readonly disposedSessionIds?: readonly string[];
      readonly mutationFlags?: SandboxMutationFlags;
    }
  | {
      readonly rpcId: number;
      readonly kind: 'PING';
    }
  | {
      readonly rpcId: number;
      readonly kind: 'CREATE_SESSION';
      readonly payload: CreateSessionRequestPayload;
    }
  | {
      readonly rpcId: number;
      readonly kind: 'APPLY_PATCH_ENVELOPE';
      readonly sessionId: string;
      readonly envelope: BlockPatchEnvelope;
    }
  | {
      readonly rpcId: number;
      readonly kind: 'LOAD_PROGRAM_MANIFEST';
      readonly sessionId: string;
      readonly manifest: ProgramManifest;
    }
  | {
      readonly rpcId: number;
      readonly kind: 'DISPATCH_EVENT';
      readonly sessionId: string;
      readonly dispatchSeq: number;
      readonly eventId: string;
      readonly deliveryMode: EventDeliveryMode;
      readonly payload: JsonValue | undefined;
      readonly clientEnqueueTimestampMs: number;
    }
  | {
      readonly rpcId: number;
      readonly kind: 'INJECT_RESOURCE_RESPONSE';
      readonly sessionId: string;
      readonly messageId: string;
      readonly resourceId: string;
      readonly resourceVersion: number;
      readonly status: 'ready' | 'error';
      readonly data?: JsonValue;
      readonly errorCode?: string;
      readonly errorMessage?: string;
    }
  | {
      readonly rpcId: number;
      readonly kind: 'UPDATE_CATALOG_SNAPSHOT';
      readonly sessionId: string;
      readonly catalogItems: readonly ReadonlyCatalogItem[];
    }
  | {
      readonly rpcId: number;
      readonly kind: 'EXPORT_CHECKPOINT';
      readonly sessionId: string;
    }
  | {
      readonly rpcId: number;
      readonly kind: 'RESTORE_CHECKPOINT';
      readonly sessionId: string;
      readonly checkpoint: HealthyRuntimeCheckpoint;
      readonly expectedStateIdentity?: StateIdentity;
    }
  | {
      readonly rpcId: number;
      readonly kind: 'QUERY_OBSERVABILITY';
      readonly sessionId?: string;
    }
  | {
      readonly rpcId: number;
      readonly kind: 'DISPOSE_SESSION';
      readonly sessionId: string;
    }
  | {
      readonly rpcId: number;
      readonly kind: 'DEBUG_FORCE_WORKER_HANG';
      readonly durationMs: number;
    };

export interface WorkerObservabilitySnapshot {
  readonly engineIdentity: QuickJsEngineIdentity;
  readonly quotas: RuntimeQuotaConfig;
  readonly limits: RuntimeBoundaryLimits;
  readonly activeSessionIds: readonly string[];
  readonly totalLiveVmCount: number;
  readonly totalLiveContextCount: number;
  readonly totalLiveHandleCount: number;
  readonly totalDisposedHandleCount: number;
  readonly sessionStats?: RuntimeLifecycleStats;
  readonly sessionMemory?: RuntimeMemoryBreakdown;
}

export type WorkerRpcResponse =
  | {
      readonly rpcId: number;
      readonly ok: true;
      readonly kind: 'WORKER_READY';
      readonly engineIdentity: QuickJsEngineIdentity;
      readonly wasmLoadMs: number;
    }
  | {
      readonly rpcId: number;
      readonly ok: true;
      readonly kind: 'PONG';
      readonly workerNowMs: number;
    }
  | {
      readonly rpcId: number;
      readonly ok: true;
      readonly kind: 'EVALUATION_RESULT';
      readonly output: SafeRuntimeEvaluationOutput;
      readonly checkpoint: HealthyRuntimeCheckpoint;
      readonly restoreMetrics?: CheckpointSessionRestoreMetrics;
    }
  | {
      readonly rpcId: number;
      readonly ok: true;
      readonly kind: 'EVENT_RECEIPT';
      readonly receipt: EventDispatchReceipt;
      readonly checkpoint: HealthyRuntimeCheckpoint | null;
    }
  | {
      readonly rpcId: number;
      readonly ok: true;
      readonly kind: 'RESOURCE_RECEIPT';
      readonly receipt: ResourceInjectionReceipt;
      readonly checkpoint: HealthyRuntimeCheckpoint | null;
    }
  | {
      readonly rpcId: number;
      readonly ok: true;
      readonly kind: 'CHECKPOINT_EXPORTED';
      readonly checkpoint: HealthyRuntimeCheckpoint;
    }
  | {
      readonly rpcId: number;
      readonly ok: true;
      readonly kind: 'OBSERVABILITY_RESULT';
      readonly snapshot: WorkerObservabilitySnapshot;
    }
  | {
      readonly rpcId: number;
      readonly ok: true;
      readonly kind: 'SESSION_DISPOSED';
      readonly sessionId: string;
      readonly postDisposeObservability: WorkerObservabilitySnapshot;
    }
  | {
      readonly rpcId: number;
      readonly ok: false;
      readonly kind: 'RPC_ERROR';
      readonly diagnostic: RuntimeDiagnostic;
    };
