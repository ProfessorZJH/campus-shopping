/**
 * Phase 03 Isolated Incremental Program Loader, Two-Phase Transactional Event Executor,
 * Selective Reactive Evaluator & `< 15ms` Healthy Checkpoint Recovery Engine (`runtimeSessionEngine.ts`).
 *
 * Strictly consumes Phase 02 `BlockPatchEnvelope` (`programDelta`, `operations`, `resourcePrefetchDelta`)
 * or `ProgramManifest` directly—ZERO raw Markdown/JSX/JS text parsing on the client.
 */

import type {
  BlockPatchEnvelope,
  CompletionStatus,
  ComponentInstruction,
  DerivedDeclarationDescriptor,
  EventDeliveryMode,
  EventFunctionDescriptor,
  ExecutionEligibility,
  HostBridgeContract,
  PatchOperation,
  ProgramDependency,
  ProgramFragment,
  ProgramManifest,
  RuntimePropValidationRequirement,
  StateDeclarationDescriptor,
  StateIdentity,
  StreamTermination,
} from '@campus-shopping/intelligent-ui-compiler';

import { verifyFragmentAbiBeforeLoad } from '../abi/fragmentAbiGuard.js';
import {
  createRuntimeDiagnostic,
  SourceMappingIndex,
  type RuntimeDiagnostic,
  type RuntimeErrorCategory,
  type RuntimeErrorCode,
} from '../diagnostics/runtimeDiagnostics.js';
import { SessionCausalQueue, type QueuedUserEventTask } from '../events/causalEventQueue.js';
import {
  deepCloneAndFreezeJson,
  estimateUtf8Bytes,
  validateStructuredBoundaryValue,
  type RuntimeBoundaryLimits,
  type RuntimeQuotaConfig,
} from '../limits/quotasAndLimits.js';
import {
  computePatchEnvelopeHash,
  createRuntimeStateIdentity,
  isSameRuntimeStateIdentity,
} from '../protocol/envelopeIntegrity.js';
import {
  AUTHORITATIVE_LANGUAGE_VERSION,
  AUTHORITATIVE_MANIFEST_VERSION,
  AUTHORITATIVE_PATCH_VERSION,
  AUTHORITATIVE_PROTOCOL_IDENTIFIER,
  RUNTIME_OUTPUT_CONTRACT_VERSION,
  type CommerceDraftIntentRecord,
  type CreateSessionRequestPayload,
  type EvaluatedEventBindingRef,
  type EvaluatedUiNode,
  type EventDispatchReceipt,
  type HealthyRuntimeCheckpoint,
  type JsonValue,
  type ReadonlyCatalogItem,
  type ResourceInjectionReceipt,
  type ResourcePrefetchRequest,
  type RuntimeLifecycleStats,
  type SafeRuntimeEvaluationOutput,
} from '../protocol/runtimeProtocol.js';
import { ReactiveDependencyGraph } from '../reactive/dependencyGraph.js';
import {
  extractCommittedCommerceDraftIntents,
  ResourceBindingManager,
  sanitizeReadonlyCatalogSnapshot,
  verifyHostBridgeContract,
} from '../resources/resourceBindingManager.js';
import type { QuickJsSessionVm, QuickJsWasmEngine } from '../sandbox/quickjsEngine.js';
import {
  validateComponentEvaluatedProps,
  validateDynamicPropRequirement,
  validateEvaluatedSubtree,
} from '../validation/runtimePropValidator.js';

const DEFAULT_HOST_BRIDGE_CONTRACT: HostBridgeContract = Object.freeze({
  allowedCapabilities: [
    'readonly_catalog_snapshot',
    'readonly_resource_prefetch',
    'commerce_draft_intent',
  ] as const,
  directNetworkEgressAllowed: false,
  domAccessAllowed: false,
  directTransactionWriteAllowed: false,
});

interface DynamicVNodePayload {
  readonly __iuiVNode: 'element' | 'fragment' | 'text';
  readonly nodeId?: string;
  readonly parentScopePath?: string;
  readonly componentType?: string;
  readonly localKey?: string | null;
  readonly localKeyType?: 'string' | 'number' | null;
  readonly textContent?: string;
  readonly props?: Readonly<Record<string, JsonValue>>;
  readonly events?: Readonly<Record<string, EvaluatedEventBindingRef>>;
  readonly children?: readonly DynamicVNodePayload[];
}

interface SandboxSnapshotExport {
  readonly ok: true;
  readonly committedState: Readonly<Record<string, JsonValue>>;
  readonly derivedState: Readonly<Record<string, JsonValue>>;
  readonly stateInitCounts: Readonly<Record<string, number>>;
  readonly committedClosureState?: import('../protocol/runtimeProtocol.js').CommittedClosureSnapshot;
  readonly activeFragmentCount: number;
  readonly retiredFragmentCount: number;
  readonly activeEventCount: number;
  readonly revokedEventCount: number;
  readonly activeStateSlotCount: number;
  readonly activeDerivedSlotCount: number;
  readonly activeResourceSlotCount: number;
}

export class RuntimeSessionEngine {
  readonly sessionId: string;
  readonly messageId: string;
  readonly conversationId: string;
  readonly tenantId: string | null;
  readonly stateIdentity: StateIdentity;

  private readonly engine: QuickJsWasmEngine;
  private vm: QuickJsSessionVm;
  private readonly causalQueue: SessionCausalQueue;
  private readonly depGraph = new ReactiveDependencyGraph();
  private readonly sourceMappings = new SourceMappingIndex();
  private readonly resourceManager: ResourceBindingManager;

  private hostBridgeContract: HostBridgeContract;
  private catalogItems: readonly ReadonlyCatalogItem[];
  private disposed = false;
  private permanentlyTombstonedForMutant = false;

  private lastPatchSequence = 0;
  private readonly appliedEnvelopeHashes = new Map<number, string>();
  private programRevision = 0;
  private runtimeRevision = 0;
  private streamTermination: StreamTermination = 'STREAMING';
  private isStreamFinalized = false;

  // Incremental Program Metadata Tables
  private readonly knownScopeIds = new Set<string>(['doc']);
  private readonly documentScopeSymbols = new Set<string>();
  private readonly topLevelNodeIds: string[] = [];
  private readonly fragmentsById = new Map<string, ProgramFragment>();
  private readonly waitingFragments = new Map<string, ProgramFragment>();
  private readonly compiledInVmFragmentIds = new Set<string>();
  private readonly readyFragmentIds = new Set<string>();
  private readonly failedFragmentIds = new Set<string>();
  private readonly retiredFragmentIds = new Set<string>();

  private readonly stateDeclsById = new Map<string, StateDeclarationDescriptor>();
  private readonly derivedDeclsById = new Map<string, DerivedDeclarationDescriptor>();
  private readonly eventDescsById = new Map<string, EventFunctionDescriptor>();
  private readonly boundStaticEventIds = new Set<string>();
  private readonly revokedEventIds = new Set<string>();

  private readonly instructionsByNodeId = new Map<string, ComponentInstruction>();
  private readonly textBuffersByNodeId = new Map<string, string>();
  private readonly isolatedNodeDiagnostics = new Map<string, RuntimeDiagnostic>();
  private readonly dependencies: ProgramDependency[] = [];
  private readonly dependencyKeys = new Set<string>();
  private readonly runtimeValidationsByNodeProp = new Map<string, RuntimePropValidationRequirement>();

  // Selective Evaluation Caches (preserve last healthy results & avoid O(N) full recompute!)
  private readonly cachedPropValues = new Map<string, JsonValue>();
  private readonly evaluatedPropFragmentIds = new Set<string>();
  private readonly cachedRenderChildren = new Map<string, readonly EvaluatedUiNode[]>();
  private readonly lastNodeFingerprints = new Map<string, string>();
  private lastHealthyEvaluatedNodes: readonly EvaluatedUiNode[] = Object.freeze([]);
  private lastHealthyCheckpoint: HealthyRuntimeCheckpoint | null = null;

  // Counters
  private vmRebuildCount = 0;
  private transactionCommitCount = 0;
  private transactionRollbackCount = 0;
  private isRestoringFromCheckpoint = false;
  private lastCommittedEventForMutant:
    | {
        readonly eventId: string;
        readonly deliveryMode: EventDeliveryMode;
        readonly payload: JsonValue | undefined;
      }
    | undefined;

  constructor(params: {
    readonly engine: QuickJsWasmEngine;
    readonly createPayload: CreateSessionRequestPayload;
    readonly quotas?: Partial<RuntimeQuotaConfig>;
    readonly limits?: Partial<RuntimeBoundaryLimits>;
    /** Used ONLY by anti-cheat mutant #7 (`shareStateAcrossMessages`) to demonstrate detection! */
    readonly sharedMutantVmOverride?: QuickJsSessionVm;
  }) {
    this.engine = params.engine;
    const p = params.createPayload;
    this.sessionId = p.sessionId;
    this.messageId = p.messageId;
    this.conversationId = p.conversationId;
    this.tenantId = p.tenantId ?? null;
    this.stateIdentity = createRuntimeStateIdentity({
      tenantId: this.tenantId,
      conversationId: this.conversationId,
      messageId: this.messageId,
      instanceId: p.instanceId ?? 'doc',
      stateNamespace: p.stateNamespace,
    });

    const contract = p.hostBridgeContract ?? DEFAULT_HOST_BRIDGE_CONTRACT;
    const bridgeCheck = verifyHostBridgeContract(contract);
    if (!bridgeCheck.valid && !this.engine.mutationFlags.bypassAbiCompatibilityCheck) {
      throw new Error(`[IUI-RT-ABI-001] ${bridgeCheck.reason}`);
    }
    this.hostBridgeContract = contract;

    this.vm =
      params.sharedMutantVmOverride ??
      this.engine.createSessionVm(params.quotas, params.limits);
    this.catalogItems = sanitizeReadonlyCatalogSnapshot(p.catalogItems, this.vm.limits);
    if (this.catalogItems.length > 0) {
      this.syncCatalogToVm();
    }

    this.resourceManager = new ResourceBindingManager(
      this.sessionId,
      this.messageId,
      Boolean(this.engine.mutationFlags.staleResourceOverwritesNew),
    );
    this.causalQueue = new SessionCausalQueue((task) => this.executeUserEventNow(task));
    this.saveHealthyCheckpoint();
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  get limits(): RuntimeBoundaryLimits {
    return this.vm.limits;
  }

  get quotas(): RuntimeQuotaConfig {
    return this.vm.quotas;
  }

  private syncCatalogToVm(): void {
    this.vm.invokeCoordinator('SET_CATALOG', {
      items: this.catalogItems as unknown as unknown[],
    });
  }

  enqueuePatchEnvelope(envelope: BlockPatchEnvelope): Promise<{
    readonly output: SafeRuntimeEvaluationOutput;
    readonly checkpoint: HealthyRuntimeCheckpoint;
  }> {
    return this.causalQueue.enqueueProgramPatch(envelope, () => this.applyPatchEnvelopeNow(envelope));
  }

  enqueueLoadManifest(manifest: ProgramManifest): Promise<{
    readonly output: SafeRuntimeEvaluationOutput;
    readonly checkpoint: HealthyRuntimeCheckpoint;
  }> {
    return this.causalQueue.enqueueControl(() => this.loadProgramManifestNow(manifest));
  }

  enqueueUserEvent(input: {
    readonly dispatchSeq: number;
    readonly eventId: string;
    readonly deliveryMode: EventDeliveryMode;
    readonly payload: JsonValue | undefined;
    readonly clientEnqueueTimestampMs: number;
  }): Promise<EventDispatchReceipt> {
    if (this.disposed || this.permanentlyTombstonedForMutant) {
      return Promise.resolve(
        Object.freeze({
          dispatchSeq: input.dispatchSeq,
          eventId: input.eventId,
          deliveryMode: input.deliveryMode,
          status: 'REJECTED_DISPOSED',
          coalescedCount: 1,
          programRevision: this.programRevision,
          runtimeRevision: this.runtimeRevision,
          executionElapsedMs: 0,
          rollbackRecoveryMs: null,
          userPerceivedTotalMs: Number(
            Math.max(0, performance.now() - input.clientEnqueueTimestampMs).toFixed(4),
          ),
          diagnostics: Object.freeze([
            createRuntimeDiagnostic({
              errorCode: 'IUI-RT-WORKER-012',
              category: 'WORKER_LIFECYCLE_ERROR',
              recoverability: 'non_recoverable_protocol',
              recoveryAction: 'reject_revoked_event',
              rawMessage: `Runtime session "${this.sessionId}" is disposed and cannot accept events`,
              sessionId: this.sessionId,
              messageId: this.messageId,
              eventId: input.eventId,
              programRevision: this.programRevision,
            }),
          ]),
          output: null,
        }),
      );
    }
    return this.causalQueue.enqueueUserEvent(input);
  }

  enqueueResourceResponse(params: {
    readonly sessionId: string;
    readonly messageId: string;
    readonly resourceId: string;
    readonly resourceVersion: number;
    readonly status: 'ready' | 'error';
    readonly data?: JsonValue;
    readonly errorCode?: string;
    readonly errorMessage?: string;
  }): Promise<{
    readonly receipt: ResourceInjectionReceipt;
    readonly checkpoint: HealthyRuntimeCheckpoint | null;
  }> {
    if (this.disposed) {
      return Promise.resolve({
        receipt: Object.freeze({
          status: 'REJECTED_DISPOSED_SESSION',
          messageId: params.messageId,
          resourceId: params.resourceId,
          acceptedResourceVersion: 0,
          affectedNodeIds: Object.freeze([]),
          diagnostics: Object.freeze([
            createRuntimeDiagnostic({
              errorCode: 'IUI-RT-RES-011',
              category: 'RESOURCE_INVALID',
              recoverability: 'non_recoverable_protocol',
              recoveryAction: 'drop_stale_or_invalid_resource',
              rawMessage: `Disposed session "${this.sessionId}" rejected late resource response for "${params.resourceId}"`,
              sessionId: this.sessionId,
              messageId: params.messageId,
              resourceId: params.resourceId,
            }),
          ]),
          output: null,
        }),
        checkpoint: null,
      });
    }
    return this.causalQueue.enqueueControl(() => this.injectResourceResponseNow(params));
  }

  updateCatalogSnapshot(items: readonly ReadonlyCatalogItem[]): Promise<{
    readonly output: SafeRuntimeEvaluationOutput;
    readonly checkpoint: HealthyRuntimeCheckpoint;
  }> {
    return this.causalQueue.enqueueControl(() => {
      this.catalogItems = sanitizeReadonlyCatalogSnapshot(items, this.vm.limits);
      this.syncCatalogToVm();
      const t0 = performance.now();
      return this.finalizeEvaluationPass({
        t0,
        diagnostics: [],
        prefetchRequests: [],
        dirtyReactiveIds: null, // Re-evaluate catalog-reading expressions
        forceReevaluateAllExpressions: true,
        newlyCompiledFragments: 0,
        idempotentSkippedFragments: 0,
        derivedRecomputedCount: 0,
        derivedSkippedCount: this.depGraph.totalDerivedCount,
      });
    });
  }

  // ===========================================================================
  // 1. Direct `ProgramManifest` Loading (`iui-program/1.0`)
  // ===========================================================================
  loadProgramManifestNow(manifest: ProgramManifest): {
    readonly output: SafeRuntimeEvaluationOutput;
    readonly checkpoint: HealthyRuntimeCheckpoint;
  } {
    const t0 = performance.now();
    this.ensureAlive();
    const bypassAbi = Boolean(this.engine.mutationFlags.bypassAbiCompatibilityCheck);

    if (!bypassAbi) {
      if (
        !manifest ||
        typeof manifest !== 'object' ||
        manifest.manifestVersion !== AUTHORITATIVE_MANIFEST_VERSION ||
        manifest.protocolIdentifier !== AUTHORITATIVE_PROTOCOL_IDENTIFIER ||
        manifest.languageVersion !== AUTHORITATIVE_LANGUAGE_VERSION
      ) {
        throw this.createProtocolRejectionError(
          'IUI-RT-ABI-001',
          'ABI_INCOMPATIBLE',
          `Incompatible ProgramManifest version: manifestVersion="${String(manifest?.manifestVersion)}" protocolIdentifier="${String(manifest?.protocolIdentifier)}" languageVersion="${String(manifest?.languageVersion)}"`,
        );
      }
      if (
        typeof manifest.sessionId !== 'string' ||
        manifest.sessionId.length === 0 ||
        typeof manifest.messageId !== 'string' ||
        manifest.messageId.length === 0 ||
        !Array.isArray(manifest.fragments) ||
        !Array.isArray(manifest.componentInstructions) ||
        !Array.isArray(manifest.stateDeclarations) ||
        !Array.isArray(manifest.derivedDeclarations) ||
        !Array.isArray(manifest.eventHandlers) ||
        !Array.isArray(manifest.resources) ||
        !Array.isArray(manifest.dependencies) ||
        !Array.isArray(manifest.runtimeValidations) ||
        !Array.isArray(manifest.sourceMappings)
      ) {
        throw this.createProtocolRejectionError(
          'IUI-RT-ABI-001',
          'ABI_INCOMPATIBLE',
          'ProgramManifest missing required contract arrays or session/message identifiers',
        );
      }
      if (manifest.messageId !== this.messageId) {
        throw this.createProtocolRejectionError(
          'IUI-RT-ABI-001',
          'ABI_INCOMPATIBLE',
          `ProgramManifest messageId "${manifest.messageId}" mismatches bound session message "${this.messageId}"`,
        );
      }
      if (
        this.programRevision > 0 &&
        ((manifest.tenantId ?? null) !== this.tenantId ||
          (this.appliedEnvelopeHashes.size > 0 &&
            manifest.conversationId !== this.conversationId))
      ) {
        throw this.createProtocolRejectionError(
          'IUI-RT-ABI-001',
          'ABI_INCOMPATIBLE',
          `ProgramManifest identity (${String(manifest.tenantId ?? null)}, ${manifest.conversationId}) mismatches active session (${String(this.tenantId)}, ${this.conversationId})`,
        );
      }
      const hbCheck = verifyHostBridgeContract(manifest.hostBridgeContract);
      if (!hbCheck.valid) {
        throw this.createProtocolRejectionError(
          'IUI-RT-ABI-001',
          'ABI_INCOMPATIBLE',
          hbCheck.reason ?? 'Invalid hostBridgeContract',
        );
      }
    }

    this.hostBridgeContract = manifest.hostBridgeContract ?? this.hostBridgeContract;
    this.programRevision = Math.max(this.programRevision, manifest.revision);
    for (const sym of manifest.documentScopeSymbols ?? []) {
      this.documentScopeSymbols.add(sym);
    }
    for (const bId of manifest.blockScopeIds ?? []) {
      this.knownScopeIds.add(bId);
    }
    for (const topId of manifest.topLevelNodeIds ?? []) {
      if (!this.topLevelNodeIds.includes(topId)) {
        this.topLevelNodeIds.push(topId);
      }
    }

    const diagnostics: RuntimeDiagnostic[] = [];
    const prefetchRequests: ResourcePrefetchRequest[] = [];

    for (const rDesc of manifest.resources) {
      const req = this.resourceManager.registerManifestResourceDescriptor(rDesc);
      if (req) prefetchRequests.push(req);
    }

    const deltaStats = this.ingestProgramUnits({
      commitFragments: manifest.fragments,
      retireFragmentIds: [],
      stateDeclarations: manifest.stateDeclarations,
      derivedDeclarations: manifest.derivedDeclarations,
      eventDescriptors: manifest.eventHandlers,
      componentInstructions: manifest.componentInstructions,
      dependencies: manifest.dependencies,
      runtimeValidations: manifest.runtimeValidations,
      sourceMappings: manifest.sourceMappings,
      resourceBindings: [],
      diagnosticsOut: diagnostics,
    });

    return this.finalizeEvaluationPass({
      t0,
      diagnostics,
      prefetchRequests,
      dirtyReactiveIds: null,
      forceReevaluateAllExpressions: deltaStats.newlyReadyNonLogicFragments.size > 0,
      forcedFragmentIds: deltaStats.newlyReadyNonLogicFragments,
      newlyCompiledFragments: deltaStats.newlyCompiledFragments,
      idempotentSkippedFragments: deltaStats.idempotentSkippedFragments,
      derivedRecomputedCount: deltaStats.derivedInitializedCount,
      derivedSkippedCount: Math.max(
        0,
        this.depGraph.totalDerivedCount - deltaStats.derivedInitializedCount,
      ),
    });
  }

  // ===========================================================================
  // 2. True Incremental `BlockPatchEnvelope` Loading (`iui-patch/1.0`)
  // ===========================================================================
  applyPatchEnvelopeNow(envelope: BlockPatchEnvelope): {
    readonly output: SafeRuntimeEvaluationOutput;
    readonly checkpoint: HealthyRuntimeCheckpoint;
  } {
    const t0 = performance.now();
    this.ensureAlive();
    const bypassAbi = Boolean(this.engine.mutationFlags.bypassAbiCompatibilityCheck);

    if (!bypassAbi) {
      if (
        !envelope ||
        envelope.protocolVersion !== AUTHORITATIVE_PATCH_VERSION ||
        envelope.protocolIdentifier !== AUTHORITATIVE_PROTOCOL_IDENTIFIER ||
        envelope.languageVersion !== AUTHORITATIVE_LANGUAGE_VERSION
      ) {
        throw this.createProtocolRejectionError(
          'IUI-RT-ABI-001',
          'ABI_INCOMPATIBLE',
          `Unsupported BlockPatchEnvelope version "${String(envelope?.protocolVersion)}"`,
        );
      }
      if (envelope.sessionId !== this.sessionId || envelope.messageId !== this.messageId) {
        throw this.createProtocolRejectionError(
          'IUI-RT-ABI-001',
          'ABI_INCOMPATIBLE',
          `Cross-session/message patch rejected: expected (${this.sessionId}, ${this.messageId}), got (${envelope.sessionId}, ${envelope.messageId})`,
        );
      }
      if (!isSameRuntimeStateIdentity(this.stateIdentity, envelope.stateIdentity)) {
        throw this.createProtocolRejectionError(
          'IUI-RT-ABI-001',
          'ABI_INCOMPATIBLE',
          'StateIdentity 5-tuple mismatch on incoming BlockPatchEnvelope',
        );
      }
      const computedHash = computePatchEnvelopeHash(envelope);
      if (computedHash !== envelope.envelopeHash) {
        throw this.createProtocolRejectionError(
          'IUI-RT-FRAG-002',
          'FRAGMENT_CONFLICT',
          `BlockPatchEnvelope integrity hash mismatch at seq=${envelope.sequence}: expected ${computedHash}, got ${envelope.envelopeHash}`,
        );
      }
    }

    // Idempotent duplicate handling vs conflicting sequence
    if (envelope.sequence <= this.lastPatchSequence) {
      const priorHash = this.appliedEnvelopeHashes.get(envelope.sequence);
      if (priorHash === envelope.envelopeHash && envelope.revision <= this.programRevision) {
        return this.finalizeEvaluationPass({
          t0,
          diagnostics: [],
          prefetchRequests: [],
          dirtyReactiveIds: new Set(),
          forceReevaluateAllExpressions: false,
          newlyCompiledFragments: 0,
          idempotentSkippedFragments: envelope.programDelta.commitFragments.length,
          derivedRecomputedCount: 0,
          derivedSkippedCount: this.depGraph.totalDerivedCount,
        });
      }
      throw this.createProtocolRejectionError(
        'IUI-RT-FRAG-002',
        'FRAGMENT_CONFLICT',
        `Conflicting BlockPatchEnvelope replay at sequence ${envelope.sequence}`,
      );
    }

    if (this.isStreamFinalized) {
      throw this.createProtocolRejectionError(
        'IUI-RT-ABI-001',
        'ABI_INCOMPATIBLE',
        `Patch sequence ${envelope.sequence} rejected after terminal stream envelope`,
      );
    }

    if (!bypassAbi) {
      if (envelope.sequence !== this.lastPatchSequence + 1) {
        throw this.createProtocolRejectionError(
          'IUI-RT-ABI-001',
          'ABI_INCOMPATIBLE',
          `Missing patch sequence: expected ${this.lastPatchSequence + 1}, received ${envelope.sequence}`,
        );
      }
      if (
        envelope.baseRevision !== this.programRevision ||
        envelope.revision !== this.programRevision + 1
      ) {
        throw this.createProtocolRejectionError(
          'IUI-RT-ABI-001',
          'ABI_INCOMPATIBLE',
          `Revision chain gap: expected ${this.programRevision}->${this.programRevision + 1}, got ${envelope.baseRevision}->${envelope.revision}`,
        );
      }
    }

    const diagnostics: RuntimeDiagnostic[] = [];
    const prefetchRequests: ResourcePrefetchRequest[] = [];

    // 1. Apply structured AST / text / lifecycle operations
    for (const op of envelope.operations) {
      this.applyPatchOperation(op, envelope.revision, diagnostics);
    }

    // 2. Apply single-fire resource prefetch entries
    for (const rp of envelope.resourcePrefetchDelta) {
      const req = this.resourceManager.applyPrefetchDeltaEntry(rp);
      if (req) prefetchRequests.push(req);
    }

    // 3. Advance sequence & revision BEFORE ingesting programDelta so diagnostics carry exact revision
    this.lastPatchSequence = envelope.sequence;
    this.programRevision = envelope.revision;
    this.appliedEnvelopeHashes.set(envelope.sequence, envelope.envelopeHash);
    this.streamTermination = envelope.termination.state;
    if (envelope.termination.isFinal) {
      this.isStreamFinalized = true;
    }

    // 4. Ingest `programDelta` incrementally (ONLY new fragments are compiled/registered!)
    const deltaStats = this.ingestProgramUnits({
      commitFragments: envelope.programDelta.commitFragments,
      retireFragmentIds: envelope.programDelta.retireFragmentIds,
      stateDeclarations: envelope.programDelta.stateDeclarations,
      derivedDeclarations: envelope.programDelta.derivedDeclarations,
      eventDescriptors: envelope.programDelta.eventDescriptors,
      componentInstructions: envelope.programDelta.componentInstructions,
      dependencies: envelope.programDelta.dependencies,
      runtimeValidations: envelope.programDelta.runtimeValidations,
      sourceMappings: envelope.programDelta.sourceMappings,
      resourceBindings: envelope.programDelta.resourceBindings ?? [],
      diagnosticsOut: diagnostics,
    });

    // Anti-cheat mutant #20 (`rebuildRuntimeOnEof`): intentionally wipes user state on EOF so tests catch it
    if (
      envelope.termination.isFinal &&
      envelope.termination.state === 'EOF_NORMAL' &&
      this.engine.mutationFlags.rebuildRuntimeOnEof
    ) {
      this.vm.rebuildCleanVm();
      this.compiledInVmFragmentIds.clear();
      this.readyFragmentIds.clear();
      this.boundStaticEventIds.clear();
      this.syncCatalogToVm();
      for (const frag of this.fragmentsById.values()) {
        if (!this.retiredFragmentIds.has(frag.fragmentId)) {
          this.waitingFragments.set(frag.fragmentId, frag);
        }
      }
      this.promoteReadyFragments(diagnostics);
      return this.finalizeEvaluationPass({
        t0,
        diagnostics,
        prefetchRequests,
        dirtyReactiveIds: null,
        forceReevaluateAllExpressions: true,
        newlyCompiledFragments: deltaStats.newlyCompiledFragments,
        idempotentSkippedFragments: deltaStats.idempotentSkippedFragments,
        derivedRecomputedCount: deltaStats.derivedInitializedCount,
        derivedSkippedCount: 0,
      });
    }

    return this.finalizeEvaluationPass({
      t0,
      diagnostics,
      prefetchRequests,
      dirtyReactiveIds: new Set(),
      forceReevaluateAllExpressions: false,
      forcedFragmentIds: deltaStats.newlyReadyNonLogicFragments,
      newlyCompiledFragments: deltaStats.newlyCompiledFragments,
      idempotentSkippedFragments: deltaStats.idempotentSkippedFragments,
      derivedRecomputedCount: deltaStats.derivedInitializedCount,
      derivedSkippedCount: Math.max(
        0,
        this.depGraph.totalDerivedCount - deltaStats.derivedInitializedCount,
      ),
    });
  }

  /**
   * Seeds text buffers from `canonicalReplayedAst` ONLY when loading a static handover sample JSON
   * directly via `loadProgramManifest` (where intermediate `APPEND_TEXT` envelopes were sampled).
   * Never parses Markdown/JSX/JS—reads structured `Text`/`Markdown` AST nodes if provided.
   */
  seedStaticTextBuffersFromAstNodes(astRoot: {
    readonly children?: readonly unknown[];
  }): void {
    const walk = (node: unknown): void => {
      if (!node || typeof node !== 'object') return;
      const rec = node as Record<string, unknown>;
      const idObj = rec.identity as { nodeId?: unknown } | undefined;
      const nodeId = typeof idObj?.nodeId === 'string' ? idObj.nodeId : null;
      if (nodeId) {
        if (rec.type === 'Text' && typeof rec.value === 'string') {
          if (!this.textBuffersByNodeId.has(nodeId)) {
            this.textBuffersByNodeId.set(nodeId, rec.value);
          }
        } else if (rec.type === 'Markdown' && typeof rec.raw === 'string') {
          if (!this.textBuffersByNodeId.has(nodeId)) {
            this.textBuffersByNodeId.set(nodeId, rec.raw);
          }
        }
      }
      if (Array.isArray(rec.children)) {
        for (const ch of rec.children) walk(ch);
      }
    };
    if (Array.isArray(astRoot.children)) {
      for (const ch of astRoot.children) walk(ch);
    }
  }

  private applyPatchOperation(
    op: PatchOperation,
    revision: number,
    diagnosticsOut: RuntimeDiagnostic[],
  ): void {
    switch (op.op) {
      case 'INSERT_NODE': {
        const n = op.node;
        this.knownScopeIds.add(n.scopeId);
        if (n.blockId) this.knownScopeIds.add(n.blockId);
        if (n.parentNodeId === null && !this.topLevelNodeIds.includes(n.nodeId)) {
          this.topLevelNodeIds.push(n.nodeId);
        }
        if (typeof n.initialText === 'string') {
          this.textBuffersByNodeId.set(n.nodeId, n.initialText);
        }
        if (n.nodeType === 'ErrorNode' && n.errorMeta) {
          this.isolatedNodeDiagnostics.set(
            n.nodeId,
            createRuntimeDiagnostic({
              errorCode: 'IUI-RT-EXEC-004',
              category: 'PROGRAM_EXECUTION_ERROR',
              recoverability: 'recoverable_local',
              recoveryAction: 'isolate_prop_or_subtree',
              rawMessage: `Compiler isolated invalid node (${n.errorMeta.errorCode})`,
              sessionId: this.sessionId,
              messageId: this.messageId,
              blockId: n.blockId,
              nodeId: n.nodeId,
              programRevision: revision,
              sourceSpan: n.sourceSpan,
            }),
          );
        }
        break;
      }

      case 'APPEND_TEXT': {
        const prev = this.textBuffersByNodeId.get(op.nodeId) ?? '';
        this.textBuffersByNodeId.set(op.nodeId, prev + op.deltaText);
        const inst = this.instructionsByNodeId.get(op.nodeId);
        if (inst) {
          this.instructionsByNodeId.set(op.nodeId, {
            ...inst,
            ...(op.completionStatus ? { completionStatus: op.completionStatus } : {}),
            ...(op.syntheticAutoClosed !== undefined
              ? { syntheticAutoClosed: op.syntheticAutoClosed }
              : {}),
            sourceSpan: { ...op.sourceSpan },
          });
        }
        break;
      }

      case 'UPDATE_ATTRIBUTES': {
        const inst = this.instructionsByNodeId.get(op.nodeId);
        if (inst) {
          this.instructionsByNodeId.set(op.nodeId, {
            ...inst,
            ...(op.completionStatus ? { completionStatus: op.completionStatus } : {}),
            ...(op.executionEligibility ? { executionEligibility: op.executionEligibility } : {}),
            ...(op.syntheticAutoClosed !== undefined
              ? { syntheticAutoClosed: op.syntheticAutoClosed }
              : {}),
            ...(op.sourceSpan ? { sourceSpan: { ...op.sourceSpan } } : {}),
          });
        }
        break;
      }

      case 'REPLACE_EPHEMERAL': {
        const idx = this.topLevelNodeIds.indexOf(op.targetNodeId);
        if (idx >= 0) {
          this.topLevelNodeIds.splice(idx, 1, op.replacement.nodeId);
        }
        this.instructionsByNodeId.delete(op.targetNodeId);
        this.textBuffersByNodeId.delete(op.targetNodeId);
        this.isolatedNodeDiagnostics.delete(op.targetNodeId);
        this.resourceManager.unbindNodeFromAllResources(op.targetNodeId);
        this.applyPatchOperation({ op: 'INSERT_NODE', node: op.replacement }, revision, diagnosticsOut);
        break;
      }

      case 'CONFIRM_CLOSE': {
        if (op.truncateTextToLength !== undefined) {
          const curTxt = this.textBuffersByNodeId.get(op.nodeId);
          if (curTxt !== undefined) {
            this.textBuffersByNodeId.set(op.nodeId, curTxt.slice(0, op.truncateTextToLength));
          }
        }
        const prevInst = this.instructionsByNodeId.get(op.nodeId);
        if (prevInst) {
          // Update existing ComponentInstruction in-place without recreating node or resetting state!
          this.instructionsByNodeId.set(op.nodeId, {
            ...prevInst,
            syntheticAutoClosed:
              prevInst.instructionKind === 'markdown'
                ? op.completionStatus === 'RECOVERABLE' && prevInst.syntheticAutoClosed
                : false,
            completionStatus: op.completionStatus,
            executionEligibility: op.executionEligibility,
            sourceSpan: { ...op.sourceSpan },
          });
          // Preserve original openingTagSpan while updating full element sourceSpan
          this.sourceMappings.upsert({
            targetId: op.nodeId,
            targetKind: 'component',
            sourceSpan: { ...op.sourceSpan },
          });
        }
        break;
      }

      case 'REMOVE_EPHEMERAL': {
        const idx = this.topLevelNodeIds.indexOf(op.nodeId);
        if (idx >= 0) this.topLevelNodeIds.splice(idx, 1);
        this.instructionsByNodeId.delete(op.nodeId);
        this.textBuffersByNodeId.delete(op.nodeId);
        this.isolatedNodeDiagnostics.delete(op.nodeId);
        this.sourceMappings.remove('component', op.nodeId);
        this.resourceManager.unbindNodeFromAllResources(op.nodeId);
        break;
      }

      case 'ISOLATE_ERROR': {
        if (op.truncateTextToLength !== undefined) {
          const curTxt = this.textBuffersByNodeId.get(op.nodeId);
          if (curTxt !== undefined) {
            this.textBuffersByNodeId.set(op.nodeId, curTxt.slice(0, op.truncateTextToLength));
          }
        }
        this.resourceManager.unbindNodeFromAllResources(op.nodeId);
        const prevInst = this.instructionsByNodeId.get(op.nodeId);
        const revokedEvIds: string[] = [];
        if (prevInst) {
          for (const ev of prevInst.events) {
            revokedEvIds.push(ev.eventId);
            this.revokedEventIds.add(ev.eventId);
            this.boundStaticEventIds.delete(ev.eventId);
          }
          this.instructionsByNodeId.set(op.nodeId, {
            ...prevInst,
            ...(op.convertToErrorNode ? { instructionKind: 'error' as const } : {}),
            completionStatus: op.completionStatus,
            executionEligibility: 'BLOCKED_INVALID',
            ...(op.sourceSpan ? { sourceSpan: { ...op.sourceSpan } } : {}),
          });
        }
        if (revokedEvIds.length > 0 && !this.engine.mutationFlags.allowRevokedEventExecution) {
          this.vm.invokeCoordinator('REVOKE_EVENTS', { eventIds: revokedEvIds });
        }
        const diag = createRuntimeDiagnostic({
          errorCode: 'IUI-RT-EXEC-004',
          category: 'PROGRAM_EXECUTION_ERROR',
          recoverability: 'recoverable_local',
          recoveryAction: 'isolate_prop_or_subtree',
          rawMessage: op.convertToErrorNode
            ? `Isolated error node (${op.convertToErrorNode.errorCode})`
            : `Isolated invalid node "${op.nodeId}"`,
          sessionId: this.sessionId,
          messageId: this.messageId,
          blockId: prevInst?.blockId ?? undefined,
          nodeId: op.nodeId,
          programRevision: revision,
          sourceSpan:
            op.sourceSpan ??
            this.sourceMappings.resolve('component', op.nodeId)?.sourceSpan ??
            null,
          openingTagSpan:
            this.sourceMappings.resolve('component', op.nodeId)?.openingTagSpan ?? null,
        });
        this.isolatedNodeDiagnostics.set(op.nodeId, diag);
        diagnosticsOut.push(diag);
        break;
      }

      case 'UPDATE_COMMIT_BOUNDARY': {
        for (const sym of op.newlyDeclaredDocumentSymbols) {
          this.documentScopeSymbols.add(sym);
        }
        break;
      }

      case 'STREAM_COMPLETE': {
        // EOF_NORMAL: retain 100% of live VM, state, event bindings, and interactivity!
        this.streamTermination = 'EOF_NORMAL';
        break;
      }

      case 'STREAM_TERMINATED_ABNORMAL': {
        if (op.reason !== 'REJECTED_LIMIT') {
          this.streamTermination = op.reason;
        }
        if (op.rejectAllChildren) {
          this.topLevelNodeIds.length = 0;
          this.instructionsByNodeId.clear();
          this.waitingFragments.clear();
          const allFrags = Array.from(this.fragmentsById.keys());
          if (allFrags.length > 0) {
            this.vm.invokeCoordinator('RETIRE_FRAGMENTS', { fragmentIds: allFrags });
          }
          this.readyFragmentIds.clear();
          this.boundStaticEventIds.clear();
        }
        break;
      }
    }
  }

  // ===========================================================================
  // 3. Incremental Program Unit Ingestion & Dependency Readiness Gate
  // ===========================================================================
  private ingestProgramUnits(input: {
    readonly commitFragments: readonly ProgramFragment[];
    readonly retireFragmentIds: readonly string[];
    readonly stateDeclarations: readonly StateDeclarationDescriptor[];
    readonly derivedDeclarations: readonly DerivedDeclarationDescriptor[];
    readonly eventDescriptors: readonly EventFunctionDescriptor[];
    readonly componentInstructions: readonly ComponentInstruction[];
    readonly dependencies: readonly ProgramDependency[];
    readonly runtimeValidations: readonly RuntimePropValidationRequirement[];
    readonly sourceMappings: readonly import('@campus-shopping/intelligent-ui-compiler').SourceMapping[];
    readonly resourceBindings: readonly import('@campus-shopping/intelligent-ui-compiler').ResourceTargetBindingDelta[];
    readonly diagnosticsOut: RuntimeDiagnostic[];
  }): {
    readonly newlyCompiledFragments: number;
    readonly idempotentSkippedFragments: number;
    readonly derivedInitializedCount: number;
    readonly newlyReadyNonLogicFragments: ReadonlySet<string>;
  } {
    let newlyCompiledFragments = 0;
    let idempotentSkippedFragments = 0;

    // 1. SourceMappings first so any diagnostic below resolves exact UTF-8 sourceSpan / openingTagSpan
    for (const sm of input.sourceMappings) {
      this.sourceMappings.upsert(sm);
    }

    // 2. Retire fragments & revoke associated unactivated references and stale events
    if (input.retireFragmentIds.length > 0) {
      const retiredNow: string[] = [];
      for (const fid of input.retireFragmentIds) {
        this.retiredFragmentIds.add(fid);
        this.waitingFragments.delete(fid);
        this.readyFragmentIds.delete(fid);
        this.compiledInVmFragmentIds.delete(fid);
        this.cachedPropValues.delete(fid);
        this.cachedRenderChildren.delete(fid);
        this.depGraph.removeConsumer(fid);
        this.sourceMappings.remove('fragment', fid);
        retiredNow.push(fid);

        for (const [evId, evDesc] of this.eventDescsById.entries()) {
          if (evDesc.fragmentId === fid || evDesc.readyWhenFragmentIds.includes(fid)) {
            this.revokedEventIds.add(evId);
            this.boundStaticEventIds.delete(evId);
          }
        }
      }
      if (!this.engine.mutationFlags.allowRevokedEventExecution) {
        this.vm.invokeCoordinator('RETIRE_FRAGMENTS', { fragmentIds: retiredNow });
      }
    }

    // 3. State declarations (single-init metadata registration; actual slot init happens inside QuickJS ensureStateSlot)
    for (const st of input.stateDeclarations) {
      this.knownScopeIds.add(st.scopeId);
      if (st.blockId) this.knownScopeIds.add(st.blockId);
      if (!this.stateDeclsById.has(st.stateDeclarationId)) {
        this.stateDeclsById.set(st.stateDeclarationId, st);
      }
    }

    // 4. Derived declarations & dependency edges
    let derivedInitializedCount = 0;
    for (const dv of input.derivedDeclarations) {
      this.knownScopeIds.add(dv.scopeId);
      if (!this.derivedDeclsById.has(dv.derivedDeclarationId)) {
        derivedInitializedCount += 1;
      }
      this.derivedDeclsById.set(dv.derivedDeclarationId, dv);
      this.depGraph.registerDerived(dv);
    }
    for (const dep of input.dependencies) {
      const dk = `${dep.fromId}::${dep.toId}::${dep.kind}`;
      if (!this.dependencyKeys.has(dk)) {
        this.dependencyKeys.add(dk);
        this.dependencies.push(dep);
        this.depGraph.addProgramDependency(dep);
      }
    }

    // 5. Runtime validations
    for (const rv of input.runtimeValidations) {
      this.runtimeValidationsByNodeProp.set(`${rv.nodeId}::${rv.propName}`, rv);
    }

    // 6. Event descriptors
    for (const ev of input.eventDescriptors) {
      this.knownScopeIds.add(ev.scopeId);
      this.eventDescsById.set(ev.eventId, ev);
    }

    // 7. ComponentInstructions (supports in-place CONFIRM_CLOSE updates & BLOCKED_INVALID isolation)
    const newlyReferencedFragments = new Set<string>();
    for (const inst of input.componentInstructions) {
      this.knownScopeIds.add(inst.scopeId);
      if (inst.blockId) this.knownScopeIds.add(inst.blockId);
      if (inst.parentNodeId === null && !this.topLevelNodeIds.includes(inst.nodeId)) {
        this.topLevelNodeIds.push(inst.nodeId);
      }
      if (typeof inst.textContent === 'string' && !this.textBuffersByNodeId.has(inst.nodeId)) {
        this.textBuffersByNodeId.set(inst.nodeId, inst.textContent);
      }
      for (const p of inst.props) {
        if (p.kind === 'resource_bind') {
          this.resourceManager.bindStaticTarget(p.resourceId, inst.nodeId);
        } else if (p.kind === 'expression_thunk') {
          newlyReferencedFragments.add(p.fragmentId);
        }
      }
      if (inst.expressionFragmentId) {
        newlyReferencedFragments.add(inst.expressionFragmentId);
      }
      if (inst.executionEligibility === 'BLOCKED_INVALID') {
        this.resourceManager.unbindNodeFromAllResources(inst.nodeId);
        const revokedForInst: string[] = [];
        for (const ev of inst.events) {
          this.revokedEventIds.add(ev.eventId);
          this.boundStaticEventIds.delete(ev.eventId);
          revokedForInst.push(ev.eventId);
        }
        if (revokedForInst.length > 0 && !this.engine.mutationFlags.allowRevokedEventExecution) {
          this.vm.invokeCoordinator('REVOKE_EVENTS', { eventIds: revokedForInst });
        }
      }
      this.instructionsByNodeId.set(inst.nodeId, inst);
    }

    // 8. Resource target binding deltas (`BIND_RESOURCE_TARGET` / `UNBIND_RESOURCE_TARGET`)
    for (const rb of input.resourceBindings) {
      const diag = this.resourceManager.applyTargetBindingDelta(
        rb,
        this.sourceMappings,
        this.programRevision,
      );
      if (diag) input.diagnosticsOut.push(diag);
    }

    // 9. Incremental ProgramFragment registration (idempotent on identical codeHash; reject conflict!)
    for (const frag of input.commitFragments) {
      if (this.retiredFragmentIds.has(frag.fragmentId)) {
        continue;
      }
      const existing = this.fragmentsById.get(frag.fragmentId);
      if (existing) {
        if (existing.codeHash === frag.codeHash) {
          // Idempotent duplicate arrival! Do NOT recompile or re-run scope_logic unless Mutant #6 is active!
          idempotentSkippedFragments += 1;
          if (
            this.engine.mutationFlags.reinitOnEveryPatch &&
            frag.kind === 'scope_logic' &&
            this.compiledInVmFragmentIds.has(frag.fragmentId)
          ) {
            this.vm.invokeCoordinator('EXEC_SCOPE_LOGIC', {
              fragmentId: frag.fragmentId,
              scopeId: frag.scopeId,
            });
          }
          continue;
        }
        // Conflicting codeHash on immutable fragmentId -> protocol violation diagnostic & reject!
        const conflictDiag = createRuntimeDiagnostic({
          errorCode: 'IUI-RT-FRAG-002',
          category: 'FRAGMENT_CONFLICT',
          recoverability: 'recoverable_local',
          recoveryAction: 'isolate_fragment',
          rawMessage: `Conflicting codeHash on immutable fragment "${frag.fragmentId}": existing ${existing.codeHash} != incoming ${frag.codeHash}`,
          sessionId: this.sessionId,
          messageId: this.messageId,
          blockId: frag.blockId,
          fragmentId: frag.fragmentId,
          nodeId: frag.targetNodeId,
          programRevision: this.programRevision,
          sourceSpan: frag.sourceSpan,
        });
        input.diagnosticsOut.push(conflictDiag);
        continue;
      }

      // Preflight ABI verification before touching QuickJS VM
      const preflight = verifyFragmentAbiBeforeLoad(frag, {
        bypassAbiCheckForMutationTest: Boolean(
          this.engine.mutationFlags.bypassAbiCompatibilityCheck,
        ),
      });
      if (!preflight.valid) {
        const errCode = preflight.errorCode ?? 'IUI-RT-ABI-001';
        const diag = createRuntimeDiagnostic({
          errorCode: errCode,
          category: errCode === 'IUI-RT-FRAG-002' ? 'FRAGMENT_CONFLICT' : 'ABI_INCOMPATIBLE',
          recoverability: 'non_recoverable_protocol',
          recoveryAction: 'reject_manifest_or_patch',
          rawMessage: preflight.reason ?? `ABI preflight rejected fragment "${frag.fragmentId}"`,
          sessionId: this.sessionId,
          messageId: this.messageId,
          blockId: frag.blockId,
          fragmentId: frag.fragmentId,
          nodeId: frag.targetNodeId,
          programRevision: this.programRevision,
          sourceSpan: frag.sourceSpan,
        });
        input.diagnosticsOut.push(diag);
        this.failedFragmentIds.add(frag.fragmentId);
        continue;
      }

      if (frag.kind === 'scope_logic') {
        this.knownScopeIds.add(frag.scopeId);
      }
      this.fragmentsById.set(frag.fragmentId, frag);

      // Compile once inside QuickJS-NG WASM
      const regRes = this.vm.compileAndRegisterFragment({
        fragmentId: frag.fragmentId,
        kind: frag.kind,
        scopeId: frag.scopeId,
        code: frag.code,
      });
      if (!regRes.ok) {
        this.failedFragmentIds.add(frag.fragmentId);
        if (regRes.failure.requiresVmRebuild || !this.vm.isHealthyForReuse()) {
          this.rebuildVmFromHealthyCheckpoint();
        }
        input.diagnosticsOut.push(
          createRuntimeDiagnostic({
            errorCode: regRes.failure.errorCode,
            category: regRes.failure.category,
            recoverability: regRes.failure.requiresVmRebuild
              ? 'recoverable_vm_rebuild'
              : 'recoverable_local',
            recoveryAction: regRes.failure.requiresVmRebuild
              ? 'rebuild_vm_from_checkpoint'
              : 'isolate_fragment',
            rawMessage: regRes.failure.message,
            sessionId: this.sessionId,
            messageId: this.messageId,
            blockId: frag.blockId,
            fragmentId: frag.fragmentId,
            nodeId: frag.targetNodeId,
            programRevision: this.programRevision,
            sourceSpan: frag.sourceSpan,
          }),
        );
        continue;
      }

      newlyCompiledFragments += 1;
      this.compiledInVmFragmentIds.add(frag.fragmentId);
      this.waitingFragments.set(frag.fragmentId, frag);
    }

    // 10. Promote fragments whose `requiredScopeIds` & `requiredFragmentIds` are satisfied
    const newlyReadyNonLogicFragments = this.promoteReadyFragments(input.diagnosticsOut);
    for (const fid of newlyReferencedFragments) {
      if (this.readyFragmentIds.has(fid)) {
        newlyReadyNonLogicFragments.add(fid);
      }
    }

    return {
      newlyCompiledFragments,
      idempotentSkippedFragments,
      derivedInitializedCount,
      newlyReadyNonLogicFragments,
    };
  }

  private areFragmentDependenciesReady(frag: ProgramFragment): boolean {
    if (
      this.engine.mutationFlags.executeBeforeDependenciesReady ||
      this.engine.mutationFlags.r2PrematureReadyBeforeDependenciesOnRestore
    ) {
      return true;
    }
    for (const reqScope of frag.requiredScopeIds) {
      if (!this.knownScopeIds.has(reqScope)) {
        return false;
      }
    }
    for (const reqFrag of frag.requiredFragmentIds) {
      if (!this.readyFragmentIds.has(reqFrag)) {
        return false;
      }
    }
    return true;
  }

  private promoteReadyFragments(diagnosticsOut: RuntimeDiagnostic[]): Set<string> {
    const newlyReadyUnits = new Set<string>();
    let progressed = true;

    while (progressed) {
      progressed = false;
      for (const [fid, frag] of Array.from(this.waitingFragments.entries())) {
        if (!this.areFragmentDependenciesReady(frag)) {
          continue;
        }
        this.waitingFragments.delete(fid);

        if (frag.kind === 'scope_logic') {
          const execStart = performance.now();
          const res = this.vm.invokeCoordinator<{
            readonly ok: true;
            readonly exportedSymbols: readonly string[];
            readonly derivedInitDiagnostics: ReadonlyArray<{
              readonly derivedDeclarationId: string;
              readonly code: string;
              readonly message: string;
            }>;
          }>('EXEC_SCOPE_LOGIC', {
            fragmentId: frag.fragmentId,
            scopeId: frag.scopeId,
          });

          if (!res.ok) {
            const failAt = performance.now();
            this.failedFragmentIds.add(fid);
            let recDuration = 0;
            if (res.failure.requiresVmRebuild || !this.vm.isHealthyForReuse()) {
              this.rebuildVmFromHealthyCheckpoint();
              recDuration = performance.now() - failAt;
            }
            diagnosticsOut.push(
              createRuntimeDiagnostic({
                errorCode: res.failure.errorCode,
                category: res.failure.category,
                recoverability: res.failure.requiresVmRebuild
                  ? 'recoverable_vm_rebuild'
                  : 'recoverable_local',
                recoveryAction: res.failure.requiresVmRebuild
                  ? 'rebuild_vm_from_checkpoint'
                  : 'isolate_fragment',
                rawMessage: res.failure.message,
                sessionId: this.sessionId,
                messageId: this.messageId,
                blockId: frag.blockId,
                fragmentId: frag.fragmentId,
                nodeId: frag.targetNodeId,
                programRevision: this.programRevision,
                sourceSpan: frag.sourceSpan,
                duration: recDuration > 0 ? recDuration : failAt - execStart,
              }),
            );
            continue;
          }

          for (const dDiag of res.data.derivedInitDiagnostics) {
            const dCode = (dDiag.code.startsWith('IUI-RT-')
              ? dDiag.code
              : 'IUI-RT-EXEC-004') as RuntimeErrorCode;
            diagnosticsOut.push(
              createRuntimeDiagnostic({
                errorCode: dCode,
                category:
                  dCode === 'IUI-RT-BARRIER-006'
                    ? 'READONLY_BARRIER_VIOLATION'
                    : dCode === 'IUI-RT-DEP-003'
                      ? 'DEPENDENCY_NOT_READY'
                      : 'PROGRAM_EXECUTION_ERROR',
                recoverability: 'recoverable_local',
                recoveryAction: 'isolate_expression_unit',
                rawMessage: dDiag.message,
                sessionId: this.sessionId,
                messageId: this.messageId,
                blockId: frag.blockId,
                fragmentId: frag.fragmentId,
                programRevision: this.programRevision,
                sourceSpan:
                  this.sourceMappings.resolve('derived', dDiag.derivedDeclarationId)?.sourceSpan ??
                  frag.sourceSpan,
              }),
            );
          }

          this.readyFragmentIds.add(fid);
          progressed = true;
        } else {
          this.readyFragmentIds.add(fid);
          if (frag.kind === 'prop_expression' || frag.kind === 'render_expression') {
            newlyReadyUnits.add(fid);
          }
          progressed = true;
        }
      }
    }

    // Bind any static `event_handler` descriptors whose `readyWhenFragmentIds` are now ALL ready
    if (
      this.isRestoringFromCheckpoint &&
      this.engine.mutationFlags.r2SkipEventRebindOnRestore
    ) {
      return newlyReadyUnits;
    }
    for (const [evId, evDesc] of this.eventDescsById.entries()) {
      if (this.boundStaticEventIds.has(evId) || this.revokedEventIds.has(evId)) {
        continue;
      }
      const evFrag = this.fragmentsById.get(evDesc.fragmentId);
      if (!evFrag || evFrag.kind !== 'event_handler') {
        // Dynamic `.map()` event descriptors point to a `render_expression` fragment; bound during `createElement`
        continue;
      }
      const ready =
        this.engine.mutationFlags.executeBeforeDependenciesReady ||
        this.engine.mutationFlags.r2PrematureReadyBeforeDependenciesOnRestore
          ? this.compiledInVmFragmentIds.has(evDesc.fragmentId)
          : evDesc.readyWhenFragmentIds.every((reqId) => this.readyFragmentIds.has(reqId)) &&
            this.readyFragmentIds.has(evDesc.fragmentId);
      if (!ready) {
        continue;
      }

      const bindRes = this.vm.invokeCoordinator<{ readonly ok: true }>('BIND_STATIC_EVENT', {
        eventId: evId,
        fragmentId: evDesc.fragmentId,
        scopeId: evDesc.scopeId,
      });
      if (bindRes.ok) {
        this.boundStaticEventIds.add(evId);
      } else {
        diagnosticsOut.push(
          createRuntimeDiagnostic({
            errorCode: bindRes.failure.errorCode,
            category: bindRes.failure.category,
            recoverability: 'recoverable_local',
            recoveryAction: 'isolate_fragment',
            rawMessage: bindRes.failure.message,
            sessionId: this.sessionId,
            messageId: this.messageId,
            blockId: evDesc.blockId,
            fragmentId: evDesc.fragmentId,
            nodeId: evDesc.targetNodeId,
            eventId: evId,
            programRevision: this.programRevision,
            sourceSpan: evDesc.sourceSpan,
          }),
        );
      }
    }

    return newlyReadyUnits;
  }

  // ===========================================================================
  // 4. Two-Phase Event Transaction Execution & `< 15ms` Rollback / Recovery
  // ===========================================================================
  private async executeUserEventNow(task: QueuedUserEventTask): Promise<EventDispatchReceipt> {
    const tExecStart = performance.now();

    if (this.disposed || this.permanentlyTombstonedForMutant) {
      return this.buildEventReceipt({
        task,
        status: 'REJECTED_DISPOSED',
        executionElapsedMs: performance.now() - tExecStart,
        rollbackRecoveryMs: null,
        diagnostics: [
          createRuntimeDiagnostic({
            errorCode: 'IUI-RT-WORKER-012',
            category: 'WORKER_LIFECYCLE_ERROR',
            recoverability: 'non_recoverable_protocol',
            recoveryAction: 'reject_revoked_event',
            rawMessage: 'Session is disposed',
            sessionId: this.sessionId,
            messageId: this.messageId,
            eventId: task.eventId,
            programRevision: this.programRevision,
          }),
        ],
        output: null,
      });
    }

    // Validate incoming event payload across boundary before touching QuickJS
    if (task.payload !== undefined) {
      const boundaryCheck = validateStructuredBoundaryValue(task.payload, this.vm.limits, {
        allowUndefinedRoot: true,
        label: `event(${task.eventId}).payload`,
      });
      if (!boundaryCheck.valid) {
        return this.buildEventReceipt({
          task,
          status: 'REJECTED_BOUNDARY',
          executionElapsedMs: performance.now() - tExecStart,
          rollbackRecoveryMs: null,
          diagnostics: [
            createRuntimeDiagnostic({
              errorCode: 'IUI-RT-BOUNDARY-013',
              category: 'BOUNDARY_VALIDATION_ERROR',
              recoverability: 'recoverable_local',
              recoveryAction: 'rollback_event_transaction',
              rawMessage: boundaryCheck.reason ?? 'Invalid event payload rejected across boundary',
              sessionId: this.sessionId,
              messageId: this.messageId,
              eventId: task.eventId,
              programRevision: this.programRevision,
            }),
          ],
          output: null,
        });
      }
    }

    // Check revoked / isolated / dependency-not-ready status before entering QuickJS
    if (
      this.revokedEventIds.has(task.eventId) &&
      !this.engine.mutationFlags.allowRevokedEventExecution
    ) {
      return this.buildEventReceipt({
        task,
        status: 'REJECTED_REVOKED',
        executionElapsedMs: performance.now() - tExecStart,
        rollbackRecoveryMs: null,
        diagnostics: [
          createRuntimeDiagnostic({
            errorCode: 'IUI-RT-TX-007',
            category: 'EVENT_TRANSACTION_FAILURE',
            recoverability: 'recoverable_local',
            recoveryAction: 'reject_revoked_event',
            rawMessage: `Event "${task.eventId}" has been revoked/retired and will not execute`,
            sessionId: this.sessionId,
            messageId: this.messageId,
            eventId: task.eventId,
            programRevision: this.programRevision,
            sourceSpan: this.sourceMappings.resolve('event', task.eventId)?.sourceSpan ?? null,
          }),
        ],
        output: null,
      });
    }

    // Check static `state_bind` synthetic event (`<nodeId>:bind:onChange`)
    let stateBindTargetId: string | null = null;
    let ownerNodeId: string | undefined;
    let ownerBlockId: string | undefined;
    let ownerFragmentId: string | undefined;

    if (task.eventId.endsWith(':bind:onChange')) {
      ownerNodeId = task.eventId.slice(0, -':bind:onChange'.length);
      const inst = this.instructionsByNodeId.get(ownerNodeId);
      if (!inst || inst.executionEligibility === 'BLOCKED_INVALID') {
        return this.buildEventReceipt({
          task,
          status: 'REJECTED_ISOLATED',
          executionElapsedMs: performance.now() - tExecStart,
          rollbackRecoveryMs: null,
          diagnostics: [
            createRuntimeDiagnostic({
              errorCode: 'IUI-RT-TX-007',
              category: 'EVENT_TRANSACTION_FAILURE',
              recoverability: 'recoverable_local',
              recoveryAction: 'reject_revoked_event',
              rawMessage: `Bound control "${ownerNodeId}" is isolated or unavailable`,
              sessionId: this.sessionId,
              messageId: this.messageId,
              nodeId: ownerNodeId,
              eventId: task.eventId,
              programRevision: this.programRevision,
            }),
          ],
          output: null,
        });
      }
      ownerBlockId = inst.blockId ?? undefined;
      const bindProp = inst.props.find((p) => p.kind === 'state_bind' && p.propName === 'bind');
      if (!bindProp || bindProp.kind !== 'state_bind') {
        return this.buildEventReceipt({
          task,
          status: 'REJECTED_REVOKED',
          executionElapsedMs: performance.now() - tExecStart,
          rollbackRecoveryMs: null,
          diagnostics: [],
          output: null,
        });
      }
      // Verify declaring state fragment is ready
      const stDecl = this.stateDeclsById.get(bindProp.stateDeclarationId);
      if (
        stDecl &&
        !this.readyFragmentIds.has(stDecl.fragmentId) &&
        !this.engine.mutationFlags.executeBeforeDependenciesReady
      ) {
        return this.buildEventReceipt({
          task,
          status: 'REJECTED_NOT_READY',
          executionElapsedMs: performance.now() - tExecStart,
          rollbackRecoveryMs: null,
          diagnostics: [
            createRuntimeDiagnostic({
              errorCode: 'IUI-RT-DEP-003',
              category: 'DEPENDENCY_NOT_READY',
              recoverability: 'recoverable_local',
              recoveryAction: 'defer_until_dependencies_ready',
              rawMessage: `State slot "${bindProp.stateDeclarationId}" fragment "${stDecl.fragmentId}" is not ready`,
              sessionId: this.sessionId,
              messageId: this.messageId,
              nodeId: ownerNodeId,
              stateDeclarationId: bindProp.stateDeclarationId,
              eventId: task.eventId,
              programRevision: this.programRevision,
            }),
          ],
          output: null,
        });
      }
      stateBindTargetId = bindProp.stateDeclarationId;
    } else if (this.eventDescsById.has(task.eventId)) {
      const evDesc = this.eventDescsById.get(task.eventId)!;
      ownerNodeId = evDesc.targetNodeId;
      ownerBlockId = evDesc.blockId;
      ownerFragmentId = evDesc.fragmentId;
      const targetInst = this.instructionsByNodeId.get(evDesc.targetNodeId);
      if (targetInst && targetInst.executionEligibility === 'BLOCKED_INVALID') {
        return this.buildEventReceipt({
          task,
          status: 'REJECTED_ISOLATED',
          executionElapsedMs: performance.now() - tExecStart,
          rollbackRecoveryMs: null,
          diagnostics: [
            createRuntimeDiagnostic({
              errorCode: 'IUI-RT-TX-007',
              category: 'EVENT_TRANSACTION_FAILURE',
              recoverability: 'recoverable_local',
              recoveryAction: 'reject_revoked_event',
              rawMessage: `Target component "${evDesc.targetNodeId}" is isolated (BLOCKED_INVALID)`,
              sessionId: this.sessionId,
              messageId: this.messageId,
              blockId: evDesc.blockId,
              nodeId: evDesc.targetNodeId,
              eventId: task.eventId,
              programRevision: this.programRevision,
            }),
          ],
          output: null,
        });
      }
      const allReady = this.engine.mutationFlags.executeBeforeDependenciesReady
        ? true
        : evDesc.readyWhenFragmentIds.every((fid) => this.readyFragmentIds.has(fid)) &&
          this.boundStaticEventIds.has(task.eventId);
      if (!allReady) {
        return this.buildEventReceipt({
          task,
          status: 'REJECTED_NOT_READY',
          executionElapsedMs: performance.now() - tExecStart,
          rollbackRecoveryMs: null,
          diagnostics: [
            createRuntimeDiagnostic({
              errorCode: 'IUI-RT-DEP-003',
              category: 'DEPENDENCY_NOT_READY',
              recoverability: 'recoverable_local',
              recoveryAction: 'defer_until_dependencies_ready',
              rawMessage: `Event "${task.eventId}" dependencies (${evDesc.readyWhenFragmentIds.join(', ')}) are not ready`,
              sessionId: this.sessionId,
              messageId: this.messageId,
              blockId: evDesc.blockId,
              fragmentId: evDesc.fragmentId,
              nodeId: evDesc.targetNodeId,
              eventId: task.eventId,
              programRevision: this.programRevision,
              sourceSpan: evDesc.sourceSpan,
            }),
          ],
          output: null,
        });
      }
    }

    // Snapshot selective caches before staging so any abort restores pre-event UI caches in O(1)
    const preTxPropCache = new Map(this.cachedPropValues);
    const preTxRenderCache = new Map(this.cachedRenderChildren);

    // Phase 1: Stage event mutations inside QuickJS-NG WASM
    const stageRes = this.vm.invokeCoordinator<{
      readonly ok: true;
      readonly dirtyStateIds: readonly string[];
    }>('STAGE_EVENT_TX', {
      eventId: task.eventId,
      stateBindTargetId,
      hasPayload: task.payload !== undefined,
      payload: task.payload ?? null,
    });

    if (!stageRes.ok) {
      const tFailureDetected = performance.now();
      const executionElapsedMs = tFailureDetected - tExecStart;

      // Distinguish revoked/not-found dynamic event rejection vs runtime execution rollback
      if (
        stageRes.failure.errorCode === 'IUI-RT-TX-007' &&
        /retired or revoked|not bound to an active handler/i.test(stageRes.failure.message)
      ) {
        return this.buildEventReceipt({
          task,
          status: 'REJECTED_REVOKED',
          executionElapsedMs,
          rollbackRecoveryMs: null,
          diagnostics: [
            createRuntimeDiagnostic({
              errorCode: 'IUI-RT-TX-007',
              category: 'EVENT_TRANSACTION_FAILURE',
              recoverability: 'recoverable_local',
              recoveryAction: 'reject_revoked_event',
              rawMessage: stageRes.failure.message,
              sessionId: this.sessionId,
              messageId: this.messageId,
              blockId: ownerBlockId,
              fragmentId: ownerFragmentId,
              nodeId: ownerNodeId,
              eventId: task.eventId,
              programRevision: this.programRevision,
              sourceSpan: this.sourceMappings.resolve('event', task.eventId)?.sourceSpan ?? null,
            }),
          ],
          output: null,
        });
      }

      return this.rollbackFailedEventTransaction({
        task,
        executionElapsedMs,
        tFailureDetected,
        errorCode: stageRes.failure.errorCode,
        category: stageRes.failure.category,
        rawMessage: stageRes.failure.message,
        requiresVmRebuild: stageRes.failure.requiresVmRebuild,
        wasTimeout: stageRes.failure.wasCpuInterrupt,
        ownerBlockId,
        ownerFragmentId,
        ownerNodeId,
        preTxPropCache,
        preTxRenderCache,
      });
    }

    // Phase 2a: Topologically recompute ONLY affected `derived` nodes on staged values
    const dirtyStateIds = stageRes.data.dirtyStateIds;
    const derivedPlan = this.depGraph.planDerivedRecomputation(dirtyStateIds, false);
    if (!derivedPlan.ok) {
      const tFailureDetected = performance.now();
      return this.rollbackFailedEventTransaction({
        task,
        executionElapsedMs: tFailureDetected - tExecStart,
        tFailureDetected,
        errorCode: 'IUI-RT-DEP-003',
        category: 'DEPENDENCY_NOT_READY',
        rawMessage: `Cyclic derived dependency detected: ${derivedPlan.cycleParticipantIds.join(' -> ')}`,
        requiresVmRebuild: false,
        wasTimeout: false,
        ownerBlockId,
        ownerFragmentId,
        ownerNodeId,
        preTxPropCache,
        preTxRenderCache,
      });
    }

    if (derivedPlan.orderedDerivedIds.length > 0) {
      const derRes = this.vm.invokeCoordinator<{
        readonly ok: true;
        readonly recomputedCount: number;
      }>('RECOMPUTE_DERIVED_LIST', {
        derivedIds: derivedPlan.orderedDerivedIds,
      });
      if (!derRes.ok) {
        const tFailureDetected = performance.now();
        return this.rollbackFailedEventTransaction({
          task,
          executionElapsedMs: tFailureDetected - tExecStart,
          tFailureDetected,
          errorCode: derRes.failure.errorCode,
          category: derRes.failure.category,
          rawMessage: derRes.failure.message,
          requiresVmRebuild: derRes.failure.requiresVmRebuild,
          wasTimeout: derRes.failure.wasCpuInterrupt,
          ownerBlockId,
          ownerFragmentId,
          ownerNodeId,
          preTxPropCache,
          preTxRenderCache,
        });
      }
    }

    // Phase 2b: Re-evaluate affected UI expressions & enforce `runtimeValidations` BEFORE committing!
    const changedReactiveIds = new Set<string>([
      ...dirtyStateIds,
      ...derivedPlan.orderedDerivedIds,
    ]);
    const evalAttempt = this.evaluateCandidateTree({
      dirtyReactiveIds: changedReactiveIds,
      forceReevaluateAllExpressions: false,
      transactionalStrictAbortOnInvalid: true,
    });

    if (!evalAttempt.ok) {
      const tFailureDetected = performance.now();
      return this.rollbackFailedEventTransaction({
        task,
        executionElapsedMs: tFailureDetected - tExecStart,
        tFailureDetected,
        errorCode: evalAttempt.failure.errorCode,
        category: evalAttempt.failure.category,
        rawMessage: evalAttempt.failure.rawMessage,
        requiresVmRebuild: evalAttempt.failure.requiresVmRebuild,
        wasTimeout: evalAttempt.failure.wasTimeout,
        ownerBlockId: evalAttempt.failure.blockId ?? ownerBlockId,
        ownerFragmentId: evalAttempt.failure.fragmentId ?? ownerFragmentId,
        ownerNodeId: evalAttempt.failure.nodeId ?? ownerNodeId,
        sourceSpanOverride: evalAttempt.failure.sourceSpan,
        preTxPropCache,
        preTxRenderCache,
      });
    }

    // Phase 2c: All validations passed! Atomically commit staged transaction & update HealthyCheckpoint!
    const commitRes = this.vm.invokeCoordinator<{ readonly ok: true }>('COMMIT_STAGED_TX');
    if (!commitRes.ok) {
      const tFailureDetected = performance.now();
      return this.rollbackFailedEventTransaction({
        task,
        executionElapsedMs: tFailureDetected - tExecStart,
        tFailureDetected,
        errorCode: commitRes.failure.errorCode,
        category: commitRes.failure.category,
        rawMessage: commitRes.failure.message,
        requiresVmRebuild: commitRes.failure.requiresVmRebuild,
        wasTimeout: commitRes.failure.wasCpuInterrupt,
        ownerBlockId,
        ownerFragmentId,
        ownerNodeId,
        preTxPropCache,
        preTxRenderCache,
      });
    }

    this.runtimeRevision += 1;
    this.transactionCommitCount += 1;
    this.lastHealthyEvaluatedNodes = evalAttempt.nodes;
    if (this.engine.mutationFlags.r2ReplayLastCommittedEventOnRestore) {
      this.lastCommittedEventForMutant = {
        eventId: task.eventId,
        deliveryMode: task.deliveryMode,
        payload: task.payload,
      };
    }

    const tCkpt0 = performance.now();
    this.saveHealthyCheckpoint();
    const checkpointSaveMs = Number((performance.now() - tCkpt0).toFixed(4));

    const executionElapsedMs = performance.now() - tExecStart;
    const output = this.buildSafeEvaluationOutput({
      evaluatedNodes: evalAttempt.nodes,
      changedNodeIds: evalAttempt.changedNodeIds,
      draftIntents: extractCommittedCommerceDraftIntents(
        evalAttempt.nodes,
        this.messageId,
        this.runtimeRevision,
      ),
      prefetchRequests: [],
      diagnostics: evalAttempt.diagnostics,
      evaluationWallMs: executionElapsedMs,
      rollbackRecoveryMs: null,
      userPerceivedTotalMs: Math.max(0, performance.now() - task.clientEnqueueTimestampMs),
      checkpointSaveMs,
      derivedRecomputedCount: derivedPlan.orderedDerivedIds.length,
      derivedSkippedCount: derivedPlan.skippedDerivedIds.length,
      newlyCompiledFragments: 0,
      idempotentSkippedFragments: 0,
    });

    return this.buildEventReceipt({
      task,
      status: 'COMMITTED',
      executionElapsedMs,
      rollbackRecoveryMs: null,
      diagnostics: evalAttempt.diagnostics,
      output,
    });
  }

  private rollbackFailedEventTransaction(params: {
    readonly task: QueuedUserEventTask;
    readonly executionElapsedMs: number;
    readonly tFailureDetected: number;
    readonly errorCode: RuntimeErrorCode;
    readonly category: RuntimeErrorCategory;
    readonly rawMessage: string;
    readonly requiresVmRebuild: boolean;
    readonly wasTimeout: boolean;
    readonly ownerBlockId?: string;
    readonly ownerFragmentId?: string;
    readonly ownerNodeId?: string;
    readonly sourceSpanOverride?: import('@campus-shopping/intelligent-ui-compiler').SourceSpan;
    readonly preTxPropCache: ReadonlyMap<string, JsonValue>;
    readonly preTxRenderCache: ReadonlyMap<string, readonly EvaluatedUiNode[]>;
  }): EventDispatchReceipt {
    // Anti-cheat mutant #10 (`permanentTombstoneOnTimeout`): mimics Baseline A F04 zombie UI bug so tests catch it!
    if (params.wasTimeout && this.engine.mutationFlags.permanentTombstoneOnTimeout) {
      this.permanentlyTombstonedForMutant = true;
      this.vm.dispose();
      const recMs = performance.now() - params.tFailureDetected;
      const diag = createRuntimeDiagnostic({
        errorCode: params.errorCode,
        category: params.category,
        recoverability: 'non_recoverable_protocol',
        recoveryAction: 'reject_revoked_event',
        rawMessage: params.rawMessage,
        sessionId: this.sessionId,
        messageId: this.messageId,
        eventId: params.task.eventId,
        programRevision: this.programRevision,
        duration: recMs,
      });
      return this.buildEventReceipt({
        task: params.task,
        status: 'ROLLED_BACK',
        executionElapsedMs: params.executionElapsedMs,
        rollbackRecoveryMs: recMs,
        diagnostics: [diag],
        output: null,
      });
    }

    let usedVmRebuild = false;
    if (params.requiresVmRebuild || !this.vm.isHealthyForReuse()) {
      usedVmRebuild = true;
      this.rebuildVmFromHealthyCheckpoint();
    } else {
      this.vm.invokeCoordinator('ABORT_STAGED_TX', { wasCpuTimeout: params.wasTimeout });
      this.cachedPropValues.clear();
      for (const [k, v] of params.preTxPropCache.entries()) this.cachedPropValues.set(k, v);
      this.cachedRenderChildren.clear();
      for (const [k, v] of params.preTxRenderCache.entries()) this.cachedRenderChildren.set(k, v);
    }

    // Pure recovery duration: strictly `tHealthyStateRestored - tFailureDetected` (target < 15ms!)
    const rollbackRecoveryMs = Number(
      Math.max(0, performance.now() - params.tFailureDetected).toFixed(4),
    );
    this.transactionRollbackCount += 1;

    const span =
      params.sourceSpanOverride ??
      this.sourceMappings.resolve('event', params.task.eventId)?.sourceSpan ??
      (params.ownerFragmentId
        ? this.sourceMappings.resolve('fragment', params.ownerFragmentId)?.sourceSpan
        : undefined) ??
      (params.ownerNodeId
        ? this.sourceMappings.resolve('component', params.ownerNodeId)?.sourceSpan
        : undefined) ??
      null;

    const diag = createRuntimeDiagnostic({
      errorCode: params.errorCode,
      category: params.category,
      recoverability: usedVmRebuild
        ? 'recoverable_vm_rebuild'
        : 'recoverable_transaction_rollback',
      recoveryAction: usedVmRebuild
        ? 'rebuild_vm_from_checkpoint'
        : 'rollback_event_transaction',
      rawMessage: params.rawMessage,
      sessionId: this.sessionId,
      messageId: this.messageId,
      blockId: params.ownerBlockId,
      fragmentId: params.ownerFragmentId,
      nodeId: params.ownerNodeId,
      eventId: params.task.eventId,
      programRevision: this.programRevision,
      sourceSpan: span,
      duration: rollbackRecoveryMs,
    });

    // Notice: draftIntents is strictly EMPTY `[]` on rolled-back transactions (zero uncommitted draft emission!)
    const leakedDraftsForMutant = this.engine.mutationFlags.r2LeakDraftIntentsOnRollback
      ? [
          ...extractCommittedCommerceDraftIntents(
            this.lastHealthyEvaluatedNodes,
            this.messageId,
            this.runtimeRevision + 1,
          ),
          ...(extractCommittedCommerceDraftIntents(
            this.lastHealthyEvaluatedNodes,
            this.messageId,
            this.runtimeRevision + 1,
          ).length === 0
            ? [
                Object.freeze({
                  intentId: `leaked_mutant_intent_${this.runtimeRevision + 1}`,
                  nodeId: params.ownerNodeId ?? 'leaked_node',
                  messageId: this.messageId,
                  runtimeRevision: this.runtimeRevision + 1,
                  authoritativeWriteAllowed: false as const,
                  requiresUserConfirmation: true as const,
                  proposalResourceId: null,
                  items: Object.freeze([{ skuId: 'sku_leaked_on_rollback', quantity: 1 }]),
                }),
              ]
            : []),
        ]
      : [];
    const preservedOutput = this.buildSafeEvaluationOutput({
      evaluatedNodes: this.lastHealthyEvaluatedNodes,
      changedNodeIds: [],
      draftIntents: leakedDraftsForMutant,
      prefetchRequests: [],
      diagnostics: [diag],
      evaluationWallMs: params.executionElapsedMs,
      rollbackRecoveryMs,
      userPerceivedTotalMs: Math.max(
        0,
        performance.now() - params.task.clientEnqueueTimestampMs,
      ),
      checkpointSaveMs: 0,
      derivedRecomputedCount: 0,
      derivedSkippedCount: this.depGraph.totalDerivedCount,
      newlyCompiledFragments: 0,
      idempotentSkippedFragments: 0,
    });

    return this.buildEventReceipt({
      task: params.task,
      status: 'ROLLED_BACK',
      executionElapsedMs: params.executionElapsedMs,
      rollbackRecoveryMs,
      diagnostics: [diag],
      output: preservedOutput,
    });
  }

  private buildEventReceipt(params: {
    readonly task: QueuedUserEventTask;
    readonly status: EventDispatchReceipt['status'];
    readonly executionElapsedMs: number;
    readonly rollbackRecoveryMs: number | null;
    readonly diagnostics: readonly RuntimeDiagnostic[];
    readonly output: SafeRuntimeEvaluationOutput | null;
  }): EventDispatchReceipt {
    const userPerceivedTotalMs = Number(
      Math.max(0, performance.now() - params.task.clientEnqueueTimestampMs).toFixed(4),
    );
    return Object.freeze({
      dispatchSeq: params.task.dispatchSeq,
      eventId: params.task.eventId,
      deliveryMode: params.task.deliveryMode,
      status: params.status,
      coalescedCount: params.task.coalescedCount,
      programRevision: this.programRevision,
      runtimeRevision: this.runtimeRevision,
      executionElapsedMs: Number(Math.max(0, params.executionElapsedMs).toFixed(4)),
      rollbackRecoveryMs:
        params.rollbackRecoveryMs !== null ? Number(params.rollbackRecoveryMs.toFixed(4)) : null,
      userPerceivedTotalMs,
      diagnostics: Object.freeze([...params.diagnostics]),
      output: params.output,
    });
  }

  // ===========================================================================
  // 5. Resource Response Injection & Selective Component Re-Evaluation
  // ===========================================================================
  private injectResourceResponseNow(params: {
    readonly sessionId: string;
    readonly messageId: string;
    readonly resourceId: string;
    readonly resourceVersion: number;
    readonly status: 'ready' | 'error';
    readonly data?: JsonValue;
    readonly errorCode?: string;
    readonly errorMessage?: string;
  }): {
    readonly receipt: ResourceInjectionReceipt;
    readonly checkpoint: HealthyRuntimeCheckpoint | null;
  } {
    const t0 = performance.now();
    const res = this.resourceManager.injectHostResourceResponse(
      params,
      this.vm.limits,
      this.sourceMappings,
      this.programRevision,
    );

    if (
      res.outcome === 'REJECTED_IDENTITY_MISMATCH' ||
      res.outcome === 'REJECTED_STALE_VERSION' ||
      res.outcome === 'REJECTED_BOUNDARY'
    ) {
      return {
        receipt: Object.freeze({
          status: res.outcome,
          messageId: params.messageId,
          resourceId: params.resourceId,
          acceptedResourceVersion: res.acceptedVersion,
          affectedNodeIds: Object.freeze([]),
          diagnostics: Object.freeze(res.diagnostic ? [res.diagnostic] : []),
          output: null,
        }),
        checkpoint: null,
      };
    }

    if (res.outcome === 'IGNORED_DUPLICATE_VERSION') {
      return {
        receipt: Object.freeze({
          status: 'IGNORED_DUPLICATE_VERSION',
          messageId: params.messageId,
          resourceId: params.resourceId,
          acceptedResourceVersion: res.acceptedVersion,
          affectedNodeIds: Object.freeze([...res.affectedNodeIds]),
          diagnostics: Object.freeze([]),
          output: null,
        }),
        checkpoint: this.lastHealthyCheckpoint,
      };
    }

    // Sync updated resource data into QuickJS-NG WASM resource handle slot
    this.vm.invokeCoordinator('UPSERT_RESOURCE_SLOT', {
      resourceId: params.resourceId,
      kind: res.syncedRecord?.kind ?? 'catalog.sku',
      params: res.syncedRecord?.normalizedParameters ?? {},
      status: params.status,
      resourceVersion: params.resourceVersion,
      authoritative: res.syncedRecord?.authoritative ?? true,
      data: params.data ?? null,
      errorCode: params.errorCode ?? null,
    });

    const dirtyReactiveIds = new Set<string>([params.resourceId]);
    const forcedFragments = new Set<string>(res.affectedFragmentIds);
    const derivedPlan = this.depGraph.planDerivedRecomputation(dirtyReactiveIds, false);
    if (derivedPlan.ok && derivedPlan.orderedDerivedIds.length > 0) {
      this.vm.invokeCoordinator('RECOMPUTE_DERIVED_LIST', {
        derivedIds: derivedPlan.orderedDerivedIds,
      });
      for (const did of derivedPlan.orderedDerivedIds) {
        dirtyReactiveIds.add(did);
      }
    }

    this.runtimeRevision += 1;
    const finalized = this.finalizeEvaluationPass({
      t0,
      diagnostics: res.diagnostic ? [res.diagnostic] : [],
      prefetchRequests: [],
      dirtyReactiveIds,
      forceReevaluateAllExpressions: false,
      forcedFragmentIds: forcedFragments,
      newlyCompiledFragments: 0,
      idempotentSkippedFragments: 0,
      derivedRecomputedCount: derivedPlan.orderedDerivedIds.length,
      derivedSkippedCount: derivedPlan.skippedDerivedIds.length,
    });

    return {
      receipt: Object.freeze({
        status: 'APPLIED',
        messageId: params.messageId,
        resourceId: params.resourceId,
        acceptedResourceVersion: res.acceptedVersion,
        affectedNodeIds: Object.freeze([
          ...new Set([...res.affectedNodeIds, ...finalized.output.changedNodeIds]),
        ]),
        diagnostics: finalized.output.diagnostics,
        output: finalized.output,
      }),
      checkpoint: finalized.checkpoint,
    };
  }

  // ===========================================================================
  // 6. Selective Platform-Agnostic UI Tree Evaluation & Runtime Validation
  // ===========================================================================
  private evaluateCandidateTree(options: {
    readonly dirtyReactiveIds: ReadonlySet<string> | null;
    readonly forceReevaluateAllExpressions: boolean;
    readonly forcedFragmentIds?: ReadonlySet<string>;
    readonly transactionalStrictAbortOnInvalid: boolean;
  }):
    | {
        readonly ok: true;
        readonly nodes: readonly EvaluatedUiNode[];
        readonly changedNodeIds: readonly string[];
        readonly diagnostics: readonly RuntimeDiagnostic[];
      }
    | {
        readonly ok: false;
        readonly failure: {
          readonly errorCode: RuntimeErrorCode;
          readonly category: RuntimeErrorCategory;
          readonly rawMessage: string;
          readonly requiresVmRebuild: boolean;
          readonly wasTimeout: boolean;
          readonly blockId?: string;
          readonly fragmentId?: string;
          readonly nodeId?: string;
          readonly sourceSpan?: import('@campus-shopping/intelligent-ui-compiler').SourceSpan;
        };
      } {
    const skipValidation = Boolean(this.engine.mutationFlags.skipDynamicPropValidation);
    const affectedConsumers =
      options.dirtyReactiveIds === null
        ? null
        : this.depGraph.collectAffectedConsumerIds(options.dirtyReactiveIds);

    const shouldReevalFragment = (fragId: string): boolean => {
      if (options.forceReevaluateAllExpressions || affectedConsumers === null) return true;
      if (options.forcedFragmentIds?.has(fragId)) return true;
      if (options.transactionalStrictAbortOnInvalid) {
        return affectedConsumers.has(fragId);
      }
      if (
        !this.evaluatedPropFragmentIds.has(fragId) &&
        !this.cachedPropValues.has(fragId) &&
        !this.cachedRenderChildren.has(fragId)
      ) {
        return true;
      }
      return affectedConsumers.has(fragId);
    };

    const sandboxSnapRes = this.vm.invokeCoordinator<SandboxSnapshotExport>('EXPORT_SNAPSHOT');
    const liveStateMap: Readonly<Record<string, JsonValue>> = sandboxSnapRes.ok
      ? sandboxSnapRes.data.committedState
      : {};
    // Note: during an active staged transaction, `EVAL_PROP`/`EVAL_RENDER` read staged state directly;
    // for static `state_bind` props (`<Slider bind={s} />`), read via a tiny helper or staged state!
    const readCurrentStateSlotValue = (stateDeclarationId: string): JsonValue => {
      if (!options.transactionalStrictAbortOnInvalid) {
        return liveStateMap[stateDeclarationId] ?? null;
      }
      // Inside staged tx, query live slot value through a lightweight synthetic getter or stage state
      return this.readLiveSlotValueInVm(stateDeclarationId, liveStateMap);
    };

    const diagnostics: RuntimeDiagnostic[] = [];
    const nextFingerprints = new Map<string, string>();
    const changedNodeIds: string[] = [];

    const convertDynamicVNode = (
      vnode: DynamicVNodePayload,
      blockId: string | null,
      scopeId: string,
      actualParentNodeId: string,
      unkeyedIdPrefix: string,
      depth: number,
      idxInParent: number,
    ):
      | { readonly ok: true; readonly node: EvaluatedUiNode }
      | {
          readonly ok: false;
          readonly errorCode: RuntimeErrorCode;
          readonly category: RuntimeErrorCategory;
          readonly rawMessage: string;
          readonly nodeId?: string;
        } => {
      if (!skipValidation && depth > this.vm.limits.maxUiDepth) {
        return {
          ok: false,
          errorCode: 'IUI-RT-VAL-005',
          category: 'DYNAMIC_PROP_INVALID',
          rawMessage: `UI nesting depth ${depth} exceeds maxUiDepth ${this.vm.limits.maxUiDepth}`,
          nodeId: vnode.nodeId,
        };
      }
      if (vnode.__iuiVNode === 'text') {
        const txtId = vnode.nodeId ?? `${unkeyedIdPrefix}/dynText:${idxInParent}`;
        return {
          ok: true,
          node: Object.freeze({
            nodeId: txtId,
            parentScopePath: vnode.parentScopePath ?? actualParentNodeId,
            blockId,
            scopeId,
            nodeKind: 'text',
            componentType: null,
            localKey: null,
            textContent: vnode.textContent ?? '',
            props: Object.freeze({}),
            events: Object.freeze({}),
            children: Object.freeze([]),
            syntheticAutoClosed: false,
            completionStatus: 'COMMITTED',
            executionEligibility: 'NOT_APPLICABLE',
          }),
        };
      }

      const selfNodeId =
        vnode.__iuiVNode === 'fragment'
          ? (vnode.nodeId ?? `${unkeyedIdPrefix}/dynFrag:${idxInParent}`)
          : (vnode.nodeId ?? `${unkeyedIdPrefix}/dynEl:${idxInParent}`);

      const childNodes: EvaluatedUiNode[] = [];
      const rawChildren = vnode.children ?? [];
      const childDepth = vnode.__iuiVNode === 'fragment' ? depth : depth + 1;
      for (let i = 0; i < rawChildren.length; i += 1) {
        const sub = convertDynamicVNode(
          rawChildren[i],
          blockId,
          scopeId,
          selfNodeId,
          selfNodeId,
          childDepth,
          i,
        );
        if (!sub.ok) return sub;
        childNodes.push(sub.node);
      }

      if (vnode.__iuiVNode === 'fragment') {
        return {
          ok: true,
          node: Object.freeze({
            nodeId: selfNodeId,
            parentScopePath: vnode.parentScopePath ?? actualParentNodeId,
            blockId,
            scopeId,
            nodeKind: 'fragment',
            componentType: null,
            localKey: null,
            props: Object.freeze({}),
            events: Object.freeze({}),
            children: Object.freeze(childNodes),
            syntheticAutoClosed: false,
            completionStatus: 'COMMITTED',
            executionEligibility: 'ELIGIBLE',
          }),
        };
      }

      const elemNodeId = selfNodeId;
      const elemProps = vnode.props ?? {};
      if (!skipValidation) {
        const propFailure = validateComponentEvaluatedProps(
          elemNodeId,
          vnode.componentType ?? null,
          elemProps,
          this.vm.limits,
        );
        if (propFailure) {
          return {
            ok: false,
            errorCode: 'IUI-RT-VAL-005',
            category: 'DYNAMIC_PROP_INVALID',
            rawMessage: propFailure.reason,
            nodeId: elemNodeId,
          };
        }
      }

      return {
        ok: true,
        node: Object.freeze({
          nodeId: elemNodeId,
          parentScopePath: vnode.parentScopePath ?? actualParentNodeId,
          blockId,
          scopeId,
          nodeKind: 'element',
          componentType: vnode.componentType ?? null,
          localKey: vnode.localKey ?? null,
          ...(vnode.localKeyType ? { localKeyType: vnode.localKeyType } : {}),
          props: deepCloneAndFreezeJson(elemProps),
          events: deepCloneAndFreezeJson(vnode.events ?? {}),
          children: Object.freeze(childNodes),
          syntheticAutoClosed: false,
          completionStatus: 'COMMITTED',
          executionEligibility: 'ELIGIBLE',
        }),
      };
    };

    const evalInstructionNode = (
      inst: ComponentInstruction,
      depth: number,
    ):
      | { readonly ok: true; readonly nodes: readonly EvaluatedUiNode[] }
      | {
          readonly ok: false;
          readonly failure: {
            readonly errorCode: RuntimeErrorCode;
            readonly category: RuntimeErrorCategory;
            readonly rawMessage: string;
            readonly requiresVmRebuild: boolean;
            readonly wasTimeout: boolean;
            readonly blockId?: string;
            readonly fragmentId?: string;
            readonly nodeId?: string;
            readonly sourceSpan?: import('@campus-shopping/intelligent-ui-compiler').SourceSpan;
          };
        } => {
      const mapping = this.sourceMappings.resolve('component', inst.nodeId);
      const effectiveSpan = mapping?.sourceSpan ?? inst.sourceSpan;
      const openingSpan = mapping?.openingTagSpan;

      if (!skipValidation && depth > this.vm.limits.maxUiDepth) {
        const msg = `UI tree depth ${depth} at "${inst.nodeId}" exceeds maxUiDepth ${this.vm.limits.maxUiDepth}`;
        if (options.transactionalStrictAbortOnInvalid) {
          return {
            ok: false,
            failure: {
              errorCode: 'IUI-RT-VAL-005',
              category: 'DYNAMIC_PROP_INVALID',
              rawMessage: msg,
              requiresVmRebuild: false,
              wasTimeout: false,
              blockId: inst.blockId ?? undefined,
              nodeId: inst.nodeId,
              sourceSpan: effectiveSpan,
            },
          };
        }
        const diag = createRuntimeDiagnostic({
          errorCode: 'IUI-RT-VAL-005',
          category: 'DYNAMIC_PROP_INVALID',
          recoverability: 'recoverable_local',
          recoveryAction: 'isolate_prop_or_subtree',
          rawMessage: msg,
          sessionId: this.sessionId,
          messageId: this.messageId,
          blockId: inst.blockId,
          nodeId: inst.nodeId,
          programRevision: this.programRevision,
          sourceSpan: effectiveSpan,
          openingTagSpan: openingSpan,
        });
        diagnostics.push(diag);
        return {
          ok: true,
          nodes: [this.buildIsolatedErrorUiNode(inst, diag, effectiveSpan, openingSpan)],
        };
      }

      if (
        inst.instructionKind === 'error' ||
        inst.executionEligibility === 'BLOCKED_INVALID' ||
        this.isolatedNodeDiagnostics.has(inst.nodeId)
      ) {
        const existingDiag =
          this.isolatedNodeDiagnostics.get(inst.nodeId) ??
          createRuntimeDiagnostic({
            errorCode: 'IUI-RT-EXEC-004',
            category: 'PROGRAM_EXECUTION_ERROR',
            recoverability: 'recoverable_local',
            recoveryAction: 'isolate_prop_or_subtree',
            rawMessage: `Node "${inst.nodeId}" is isolated (BLOCKED_INVALID)`,
            sessionId: this.sessionId,
            messageId: this.messageId,
            blockId: inst.blockId,
            nodeId: inst.nodeId,
            programRevision: this.programRevision,
            sourceSpan: effectiveSpan,
            openingTagSpan: openingSpan,
          });
        return {
          ok: true,
          nodes: [this.buildIsolatedErrorUiNode(inst, existingDiag, effectiveSpan, openingSpan)],
        };
      }

      if (inst.instructionKind === 'markdown' || inst.instructionKind === 'text') {
        const textVal =
          this.textBuffersByNodeId.get(inst.nodeId) ?? inst.textContent ?? '';
        const node = Object.freeze<EvaluatedUiNode>({
          nodeId: inst.nodeId,
          parentScopePath: inst.parentNodeId ?? inst.scopeId,
          blockId: inst.blockId,
          scopeId: inst.scopeId,
          nodeKind: inst.instructionKind,
          componentType: null,
          localKey: inst.localKey,
          textContent: textVal,
          props: Object.freeze({}),
          events: Object.freeze({}),
          children: Object.freeze([]),
          syntheticAutoClosed: inst.syntheticAutoClosed,
          completionStatus: inst.completionStatus,
          executionEligibility: inst.executionEligibility,
          sourceSpan: effectiveSpan,
        });
        this.recordNodeFingerprint(node, nextFingerprints, changedNodeIds);
        return { ok: true, nodes: [node] };
      }

      if (inst.instructionKind === 'expression') {
        const fragId = inst.expressionFragmentId;
        if (!fragId) {
          return { ok: true, nodes: [] };
        }
        const frag = this.fragmentsById.get(fragId);
        if (!this.readyFragmentIds.has(fragId)) {
          if (this.waitingFragments.has(fragId)) {
            diagnostics.push(
              createRuntimeDiagnostic({
                errorCode: 'IUI-RT-DEP-003',
                category: 'DEPENDENCY_NOT_READY',
                recoverability: 'recoverable_local',
                recoveryAction: 'defer_until_dependencies_ready',
                rawMessage: `Render expression "${fragId}" waiting for required dependencies`,
                sessionId: this.sessionId,
                messageId: this.messageId,
                blockId: inst.blockId,
                fragmentId: fragId,
                nodeId: inst.nodeId,
                programRevision: this.programRevision,
                sourceSpan: frag?.sourceSpan ?? effectiveSpan,
              }),
            );
          }
          return { ok: true, nodes: this.cachedRenderChildren.get(fragId) ?? [] };
        }

        if (!shouldReevalFragment(fragId) && this.cachedRenderChildren.has(fragId)) {
          const cached = this.cachedRenderChildren.get(fragId)!;
          for (const cn of cached) {
            this.recordDynamicSubtreeFingerprints(cn, nextFingerprints, changedNodeIds);
          }
          return { ok: true, nodes: cached };
        }

        const evalRes = this.vm.invokeCoordinator<{
          readonly ok: true;
          readonly vnodes: readonly DynamicVNodePayload[];
          readonly referencedResourceIds: readonly string[];
        }>('EVAL_RENDER', {
          fragmentId: fragId,
          scopeId: inst.scopeId,
          parentNodeId: inst.parentNodeId ?? inst.scopeId,
          exprNodeId: inst.nodeId,
        });

        if (!evalRes.ok) {
          if (options.transactionalStrictAbortOnInvalid) {
            return {
              ok: false,
              failure: {
                errorCode: evalRes.failure.errorCode,
                category: evalRes.failure.category,
                rawMessage: evalRes.failure.message,
                requiresVmRebuild: evalRes.failure.requiresVmRebuild,
                wasTimeout: evalRes.failure.wasCpuInterrupt,
                blockId: inst.blockId ?? undefined,
                fragmentId: fragId,
                nodeId: inst.nodeId,
                sourceSpan: frag?.sourceSpan ?? effectiveSpan,
              },
            };
          }
          if (evalRes.failure.requiresVmRebuild || !this.vm.isHealthyForReuse()) {
            this.rebuildVmFromHealthyCheckpoint();
          }
          const diag = createRuntimeDiagnostic({
            errorCode: evalRes.failure.errorCode,
            category: evalRes.failure.category,
            recoverability: 'recoverable_local',
            recoveryAction: 'isolate_expression_unit',
            rawMessage: evalRes.failure.message,
            sessionId: this.sessionId,
            messageId: this.messageId,
            blockId: inst.blockId,
            fragmentId: fragId,
            nodeId: inst.nodeId,
            programRevision: this.programRevision,
            sourceSpan: frag?.sourceSpan ?? effectiveSpan,
          });
          diagnostics.push(diag);
          // Retain last healthy render output if present; otherwise emit local isolated error marker
          const priorHealthy = this.cachedRenderChildren.get(fragId);
          if (priorHealthy && priorHealthy.length > 0) {
            return { ok: true, nodes: priorHealthy };
          }
          const isolatedFallback = Object.freeze([
            this.buildIsolatedErrorUiNode(inst, diag, effectiveSpan, openingSpan),
          ]);
          this.cachedRenderChildren.set(fragId, isolatedFallback);
          return {
            ok: true,
            nodes: isolatedFallback,
          };
        }

        for (const rId of evalRes.data.referencedResourceIds) {
          this.resourceManager.registerDynamicFragmentConsumer(rId, fragId);
        }

        const exprParentNodeId = inst.parentNodeId ?? inst.scopeId;
        const convertedList: EvaluatedUiNode[] = [];
        for (let i = 0; i < evalRes.data.vnodes.length; i += 1) {
          const conv = convertDynamicVNode(
            evalRes.data.vnodes[i],
            inst.blockId,
            inst.scopeId,
            exprParentNodeId,
            inst.nodeId,
            depth,
            i,
          );
          if (!conv.ok) {
            if (options.transactionalStrictAbortOnInvalid) {
              return {
                ok: false,
                failure: {
                  errorCode: conv.errorCode,
                  category: conv.category,
                  rawMessage: conv.rawMessage,
                  requiresVmRebuild: false,
                  wasTimeout: false,
                  blockId: inst.blockId ?? undefined,
                  fragmentId: fragId,
                  nodeId: conv.nodeId ?? inst.nodeId,
                  sourceSpan: frag?.sourceSpan ?? effectiveSpan,
                },
              };
            }
            const diag = createRuntimeDiagnostic({
              errorCode: conv.errorCode,
              category: conv.category,
              recoverability: 'recoverable_local',
              recoveryAction: 'isolate_prop_or_subtree',
              rawMessage: conv.rawMessage,
              sessionId: this.sessionId,
              messageId: this.messageId,
              blockId: inst.blockId,
              fragmentId: fragId,
              nodeId: conv.nodeId ?? inst.nodeId,
              programRevision: this.programRevision,
              sourceSpan: frag?.sourceSpan ?? effectiveSpan,
            });
            diagnostics.push(diag);
            return {
              ok: true,
              nodes:
                this.cachedRenderChildren.get(fragId) ?? [
                  this.buildIsolatedErrorUiNode(inst, diag, effectiveSpan, openingSpan),
                ],
            };
          }
          convertedList.push(conv.node);
          this.recordDynamicSubtreeFingerprints(conv.node, nextFingerprints, changedNodeIds);
        }

        const frozenList = Object.freeze(convertedList);
        this.cachedRenderChildren.set(fragId, frozenList);
        return { ok: true, nodes: frozenList };
      }

      // `element` or `fragment`
      const evaluatedProps: Record<string, JsonValue> = {};
      const evaluatedEvents: Record<string, EvaluatedEventBindingRef> = {};
      let localPropDiagnostic: RuntimeDiagnostic | undefined;

      for (const pb of inst.props) {
        if (pb.kind === 'static_literal') {
          evaluatedProps[pb.propName] = pb.value;
        } else if (pb.kind === 'state_bind') {
          const curVal = readCurrentStateSlotValue(pb.stateDeclarationId);
          if (pb.propName === 'bind') {
            if (inst.componentType === 'Checkbox' || inst.componentType === 'Switch') {
              if (evaluatedProps.checked === undefined) {
                evaluatedProps.checked = Boolean(curVal);
              }
            } else if (evaluatedProps.value === undefined) {
              evaluatedProps.value = curVal;
            }
            const bindMode: EventDeliveryMode =
              inst.componentType === 'Slider' || inst.componentType === 'Input'
                ? 'continuous_coalesceable'
                : 'discrete_barrier';
            const stDecl = this.stateDeclsById.get(pb.stateDeclarationId);
            const bindReady = stDecl
              ? this.readyFragmentIds.has(stDecl.fragmentId)
              : true;
            const bindEventId = `${inst.nodeId}:bind:onChange`;
            evaluatedEvents.onChange = Object.freeze({
              eventId: bindEventId,
              eventName: 'onChange',
              deliveryMode: bindMode,
              ready: bindReady,
              origin: 'state_bind',
            });
          } else {
            evaluatedProps[pb.propName] = curVal;
          }
        } else if (pb.kind === 'resource_bind') {
          evaluatedProps[pb.propName] = this.resourceManager.getResourceView(
            pb.resourceId,
          ) as unknown as JsonValue;
        } else if (pb.kind === 'expression_thunk') {
          const fragId = pb.fragmentId;
          const frag = this.fragmentsById.get(fragId);
          if (!this.readyFragmentIds.has(fragId)) {
            if (this.cachedPropValues.has(fragId)) {
              evaluatedProps[pb.propName] = this.cachedPropValues.get(fragId)!;
            }
            continue;
          }

          let propVal: JsonValue;
          if (!shouldReevalFragment(fragId)) {
            if (this.cachedPropValues.has(fragId)) {
              propVal = this.cachedPropValues.get(fragId)!;
            } else {
              continue;
            }
          } else {
            const pRes = this.vm.invokeCoordinator<{
              readonly ok: true;
              readonly value: JsonValue;
              readonly isUndefined?: boolean;
              readonly referencedResourceId?: string;
            }>('EVAL_PROP', {
              fragmentId: fragId,
              scopeId: inst.scopeId,
            });
            if (!options.transactionalStrictAbortOnInvalid) {
              this.evaluatedPropFragmentIds.add(fragId);
            }

            if (!pRes.ok) {
              if (options.transactionalStrictAbortOnInvalid) {
                return {
                  ok: false,
                  failure: {
                    errorCode: pRes.failure.errorCode,
                    category: pRes.failure.category,
                    rawMessage: pRes.failure.message,
                    requiresVmRebuild: pRes.failure.requiresVmRebuild,
                    wasTimeout: pRes.failure.wasCpuInterrupt,
                    blockId: inst.blockId ?? undefined,
                    fragmentId: fragId,
                    nodeId: inst.nodeId,
                    sourceSpan: frag?.sourceSpan ?? effectiveSpan,
                  },
                };
              }
              if (pRes.failure.requiresVmRebuild || !this.vm.isHealthyForReuse()) {
                this.rebuildVmFromHealthyCheckpoint();
              }
              localPropDiagnostic = createRuntimeDiagnostic({
                errorCode: pRes.failure.errorCode,
                category: pRes.failure.category,
                recoverability: 'recoverable_local',
                recoveryAction: 'isolate_expression_unit',
                rawMessage: pRes.failure.message,
                sessionId: this.sessionId,
                messageId: this.messageId,
                blockId: inst.blockId,
                fragmentId: fragId,
                nodeId: inst.nodeId,
                programRevision: this.programRevision,
                sourceSpan: frag?.sourceSpan ?? effectiveSpan,
              });
              diagnostics.push(localPropDiagnostic);
              if (this.cachedPropValues.has(fragId)) {
                evaluatedProps[pb.propName] = this.cachedPropValues.get(fragId)!;
              }
              continue;
            }

            if (pRes.data.referencedResourceId) {
              this.resourceManager.registerDynamicFragmentConsumer(
                pRes.data.referencedResourceId,
                fragId,
              );
            }
            if (pRes.data.isUndefined) {
              continue;
            }
            propVal = pRes.data.value;
          }

          // Enforce Phase 02 `runtimeValidations` requirement for this `(nodeId, propName)`
          if (!skipValidation) {
            const rvReq = this.runtimeValidationsByNodeProp.get(`${inst.nodeId}::${pb.propName}`);
            if (rvReq) {
              const rvErr = validateDynamicPropRequirement(propVal, rvReq, this.vm.limits);
              if (rvErr) {
                if (options.transactionalStrictAbortOnInvalid) {
                  return {
                    ok: false,
                    failure: {
                      errorCode: 'IUI-RT-VAL-005',
                      category: 'DYNAMIC_PROP_INVALID',
                      rawMessage: rvErr.reason,
                      requiresVmRebuild: false,
                      wasTimeout: false,
                      blockId: inst.blockId ?? undefined,
                      fragmentId: fragId,
                      nodeId: inst.nodeId,
                      sourceSpan: rvErr.sourceSpan,
                    },
                  };
                }
                localPropDiagnostic = createRuntimeDiagnostic({
                  errorCode: 'IUI-RT-VAL-005',
                  category: 'DYNAMIC_PROP_INVALID',
                  recoverability: 'recoverable_local',
                  recoveryAction: 'isolate_prop_or_subtree',
                  rawMessage: rvErr.reason,
                  sessionId: this.sessionId,
                  messageId: this.messageId,
                  blockId: inst.blockId,
                  fragmentId: fragId,
                  nodeId: inst.nodeId,
                  programRevision: this.programRevision,
                  sourceSpan: rvErr.sourceSpan,
                });
                diagnostics.push(localPropDiagnostic);
                if (this.cachedPropValues.has(fragId)) {
                  evaluatedProps[pb.propName] = this.cachedPropValues.get(fragId)!;
                }
                continue;
              }
            }
          }

          this.cachedPropValues.set(fragId, propVal);
          evaluatedProps[pb.propName] = propVal;
        }
      }

      // Component-level cross-prop range invariants (`min <= max`, `step > 0`, URL schemes)
      if (!skipValidation && inst.instructionKind === 'element') {
        const compErr = validateComponentEvaluatedProps(
          inst.nodeId,
          inst.componentType,
          evaluatedProps,
          this.vm.limits,
          effectiveSpan,
        );
        if (compErr) {
          if (options.transactionalStrictAbortOnInvalid) {
            return {
              ok: false,
              failure: {
                errorCode: 'IUI-RT-VAL-005',
                category: 'DYNAMIC_PROP_INVALID',
                rawMessage: compErr.reason,
                requiresVmRebuild: false,
                wasTimeout: false,
                blockId: inst.blockId ?? undefined,
                nodeId: inst.nodeId,
                sourceSpan: compErr.sourceSpan ?? effectiveSpan,
              },
            };
          }
          localPropDiagnostic = createRuntimeDiagnostic({
            errorCode: 'IUI-RT-VAL-005',
            category: 'DYNAMIC_PROP_INVALID',
            recoverability: 'recoverable_local',
            recoveryAction: 'isolate_prop_or_subtree',
            rawMessage: compErr.reason,
            sessionId: this.sessionId,
            messageId: this.messageId,
            blockId: inst.blockId,
            nodeId: inst.nodeId,
            programRevision: this.programRevision,
            sourceSpan: compErr.sourceSpan ?? effectiveSpan,
            openingTagSpan: openingSpan,
          });
          diagnostics.push(localPropDiagnostic);
        }
      }

      for (const evRef of inst.events) {
        const isRevoked = this.revokedEventIds.has(evRef.eventId);
        const evReady =
          !isRevoked &&
          !localPropDiagnostic &&
          this.boundStaticEventIds.has(evRef.eventId);
        evaluatedEvents[evRef.eventName] = Object.freeze({
          eventId: evRef.eventId,
          eventName: evRef.eventName,
          deliveryMode: evRef.deliveryMode,
          ready: evReady,
          origin: 'static_instruction',
        });
      }

      const childNodes: EvaluatedUiNode[] = [];
      const nextDepth = inst.instructionKind === 'fragment' ? depth : depth + 1;
      for (const childId of inst.childNodeIds) {
        const childInst = this.instructionsByNodeId.get(childId);
        if (!childInst) continue;
        const childRes = evalInstructionNode(childInst, nextDepth);
        if (!childRes.ok) return childRes;
        childNodes.push(...childRes.nodes);
      }

      const uiNode = Object.freeze<EvaluatedUiNode>({
        nodeId: inst.nodeId,
        parentScopePath: inst.parentNodeId ?? inst.scopeId,
        blockId: inst.blockId,
        scopeId: inst.scopeId,
        nodeKind: inst.instructionKind === 'fragment' ? 'fragment' : 'element',
        componentType: inst.componentType,
        localKey: inst.localKey,
        props: deepCloneAndFreezeJson(evaluatedProps),
        events: Object.freeze({ ...evaluatedEvents }),
        children: Object.freeze(childNodes),
        syntheticAutoClosed: inst.syntheticAutoClosed,
        completionStatus: inst.completionStatus,
        executionEligibility: inst.executionEligibility,
        sourceSpan: effectiveSpan,
        ...(openingSpan ? { openingTagSpan: openingSpan } : {}),
        ...(localPropDiagnostic ? { isolatedDiagnostic: localPropDiagnostic } : {}),
      });

      this.recordNodeFingerprint(uiNode, nextFingerprints, changedNodeIds);
      return { ok: true, nodes: [uiNode] };
    };

    const orderedRoots: ComponentInstruction[] = [];
    const visitedTop = new Set<string>();
    for (const topId of this.topLevelNodeIds) {
      const inst = this.instructionsByNodeId.get(topId);
      if (inst && inst.parentNodeId === null) {
        orderedRoots.push(inst);
        visitedTop.add(topId);
      }
    }
    for (const inst of this.instructionsByNodeId.values()) {
      if (inst.parentNodeId === null && !visitedTop.has(inst.nodeId)) {
        orderedRoots.push(inst);
      }
    }

    const rootNodes: EvaluatedUiNode[] = [];
    for (const rootInst of orderedRoots) {
      const res = evalInstructionNode(rootInst, 1);
      if (!res.ok) return res;
      rootNodes.push(...res.nodes);
    }

    if (!skipValidation) {
      const treeErr = validateEvaluatedSubtree(rootNodes, this.vm.limits, 1);
      if (treeErr && options.transactionalStrictAbortOnInvalid) {
        return {
          ok: false,
          failure: {
            errorCode: 'IUI-RT-VAL-005',
            category: 'DYNAMIC_PROP_INVALID',
            rawMessage: treeErr.reason,
            requiresVmRebuild: false,
            wasTimeout: false,
            nodeId: treeErr.nodeId,
            sourceSpan: treeErr.sourceSpan,
          },
        };
      }
    }

    this.lastNodeFingerprints.clear();
    for (const [nid, fp] of nextFingerprints.entries()) {
      this.lastNodeFingerprints.set(nid, fp);
    }

    return {
      ok: true,
      nodes: Object.freeze(rootNodes),
      changedNodeIds: Object.freeze(changedNodeIds),
      diagnostics: Object.freeze(diagnostics),
    };
  }

  private readLiveSlotValueInVm(
    stateDeclarationId: string,
    fallbackCommitted: Readonly<Record<string, JsonValue>>,
  ): JsonValue {
    const stDecl = this.stateDeclsById.get(stateDeclarationId);
    if (!stDecl) return fallbackCommitted[stateDeclarationId] ?? null;
    const probeFragId = `__iui_internal_bind_read::${stateDeclarationId}`;
    if (!this.compiledInVmFragmentIds.has(probeFragId)) {
      const scopeRead =
        stDecl.scopeId === 'doc'
          ? `__doc.symbols[${JSON.stringify(stDecl.name)}]`
          : `__blk.symbols[${JSON.stringify(stDecl.name)}]`;
      const probeCode = `(function(__rt, __doc, __blk) { "use strict"; return __rt.withReadOnlyBarrier("PURE_PROP", () => (${scopeRead} ? ${scopeRead}.value : undefined)); })`;
      const reg = this.vm.compileAndRegisterFragment({
        fragmentId: probeFragId,
        kind: 'prop_expression',
        scopeId: stDecl.scopeId,
        code: probeCode,
      });
      if (reg.ok) {
        this.compiledInVmFragmentIds.add(probeFragId);
      }
    }
    if (this.compiledInVmFragmentIds.has(probeFragId)) {
      const evalRes = this.vm.invokeCoordinator<{
        readonly ok: true;
        readonly value: JsonValue;
        readonly isUndefined?: boolean;
      }>('EVAL_PROP', {
        fragmentId: probeFragId,
        scopeId: stDecl.scopeId,
      });
      if (evalRes.ok && !evalRes.data.isUndefined) {
        return evalRes.data.value;
      }
    }
    return fallbackCommitted[stateDeclarationId] ?? null;
  }

  private recordDynamicSubtreeFingerprints(
    node: EvaluatedUiNode,
    nextMap: Map<string, string>,
    changedOut: string[],
  ): void {
    for (const ch of node.children) {
      this.recordDynamicSubtreeFingerprints(ch, nextMap, changedOut);
    }
    this.recordNodeFingerprint(node, nextMap, changedOut);
  }

  private recordNodeFingerprint(
    node: EvaluatedUiNode,
    nextMap: Map<string, string>,
    changedOut: string[],
  ): void {
    const fp = JSON.stringify({
      k: node.nodeKind,
      t: node.componentType,
      txt: node.textContent,
      p: node.props,
      c: node.children.map((ch) => ch.nodeId),
      st: node.completionStatus,
      iso: node.isolatedDiagnostic?.errorCode,
    });
    nextMap.set(node.nodeId, fp);
    if (this.lastNodeFingerprints.get(node.nodeId) !== fp) {
      changedOut.push(node.nodeId);
    }
  }

  private buildIsolatedErrorUiNode(
    inst: ComponentInstruction,
    diag: RuntimeDiagnostic,
    sourceSpan: import('@campus-shopping/intelligent-ui-compiler').SourceSpan,
    openingTagSpan?: import('@campus-shopping/intelligent-ui-compiler').SourceSpan,
  ): EvaluatedUiNode {
    return Object.freeze({
      nodeId: inst.nodeId,
      parentScopePath: inst.parentNodeId ?? inst.scopeId,
      blockId: inst.blockId,
      scopeId: inst.scopeId,
      nodeKind: 'error',
      componentType: inst.componentType,
      localKey: inst.localKey,
      props: Object.freeze({}),
      events: Object.freeze({}),
      children: Object.freeze([]),
      syntheticAutoClosed: false,
      completionStatus: inst.completionStatus === 'REJECTED' ? 'REJECTED' : 'RECOVERABLE',
      executionEligibility: 'BLOCKED_INVALID',
      sourceSpan,
      ...(openingTagSpan ? { openingTagSpan } : {}),
      isolatedDiagnostic: diag,
    });
  }

  private finalizeEvaluationPass(params: {
    readonly t0: number;
    readonly diagnostics: readonly RuntimeDiagnostic[];
    readonly prefetchRequests: readonly ResourcePrefetchRequest[];
    readonly dirtyReactiveIds: ReadonlySet<string> | null;
    readonly forceReevaluateAllExpressions: boolean;
    readonly forcedFragmentIds?: ReadonlySet<string>;
    readonly newlyCompiledFragments: number;
    readonly idempotentSkippedFragments: number;
    readonly derivedRecomputedCount: number;
    readonly derivedSkippedCount: number;
  }): {
    readonly output: SafeRuntimeEvaluationOutput;
    readonly checkpoint: HealthyRuntimeCheckpoint;
  } {
    const evalRes = this.evaluateCandidateTree({
      dirtyReactiveIds: params.dirtyReactiveIds,
      forceReevaluateAllExpressions: params.forceReevaluateAllExpressions,
      forcedFragmentIds: params.forcedFragmentIds,
      transactionalStrictAbortOnInvalid: false,
    });

    const nodes = evalRes.ok ? evalRes.nodes : this.lastHealthyEvaluatedNodes;
    const changedNodeIds = evalRes.ok ? evalRes.changedNodeIds : [];
    const mergedDiags: RuntimeDiagnostic[] = [
      ...params.diagnostics,
      ...(evalRes.ok ? evalRes.diagnostics : []),
    ];

    this.lastHealthyEvaluatedNodes = nodes;

    const tCkpt0 = performance.now();
    const checkpoint = this.saveHealthyCheckpoint();
    const checkpointSaveMs = Number((performance.now() - tCkpt0).toFixed(4));
    const evaluationWallMs = Number((performance.now() - params.t0).toFixed(4));

    const output = this.buildSafeEvaluationOutput({
      evaluatedNodes: nodes,
      changedNodeIds,
      draftIntents: extractCommittedCommerceDraftIntents(
        nodes,
        this.messageId,
        this.runtimeRevision,
      ),
      prefetchRequests: params.prefetchRequests,
      diagnostics: mergedDiags,
      evaluationWallMs,
      rollbackRecoveryMs: null,
      userPerceivedTotalMs: null,
      checkpointSaveMs,
      derivedRecomputedCount: params.derivedRecomputedCount,
      derivedSkippedCount: params.derivedSkippedCount,
      newlyCompiledFragments: params.newlyCompiledFragments,
      idempotentSkippedFragments: params.idempotentSkippedFragments,
    });

    return { output, checkpoint };
  }

  private buildSafeEvaluationOutput(params: {
    readonly evaluatedNodes: readonly EvaluatedUiNode[];
    readonly changedNodeIds: readonly string[];
    readonly draftIntents: readonly CommerceDraftIntentRecord[];
    readonly prefetchRequests: readonly ResourcePrefetchRequest[];
    readonly diagnostics: readonly RuntimeDiagnostic[];
    readonly evaluationWallMs: number;
    readonly rollbackRecoveryMs: number | null;
    readonly userPerceivedTotalMs: number | null;
    readonly checkpointSaveMs: number;
    readonly derivedRecomputedCount: number;
    readonly derivedSkippedCount: number;
    readonly newlyCompiledFragments: number;
    readonly idempotentSkippedFragments: number;
  }): SafeRuntimeEvaluationOutput {
    const snap = this.exportSandboxSnapshot();
    const handleCounters = this.engine.handleRegistry.snapshot();
    const memory = this.vm.measureMemoryBreakdown();

    const lifecycleStats: RuntimeLifecycleStats = Object.freeze({
      liveVmCount: handleCounters.liveVmCount,
      liveContextCount: handleCounters.liveContextCount,
      liveHandleCount: handleCounters.liveHandleCount,
      disposedHandleCount: handleCounters.disposedHandleCount,
      totalAllocatedHandleCount: handleCounters.totalAllocatedHandleCount,
      activeFragmentCount: snap.activeFragmentCount,
      retiredFragmentCount: this.retiredFragmentIds.size,
      waitingFragmentCount: this.waitingFragments.size,
      activeEventCount: snap.activeEventCount,
      revokedEventCount: Math.max(this.revokedEventIds.size, snap.revokedEventCount),
      activeStateSlotCount: snap.activeStateSlotCount,
      activeDerivedSlotCount: snap.activeDerivedSlotCount,
      activeResourceSlotCount: Math.max(
        this.resourceManager.activeResourceCount,
        snap.activeResourceSlotCount,
      ),
      vmRebuildCount: this.vmRebuildCount,
      transactionCommitCount: this.transactionCommitCount,
      transactionRollbackCount: this.transactionRollbackCount,
    });

    const candidateOutput: SafeRuntimeEvaluationOutput = Object.freeze({
      contractVersion: RUNTIME_OUTPUT_CONTRACT_VERSION,
      sessionId: this.sessionId,
      messageId: this.messageId,
      stateIdentity: this.stateIdentity,
      programRevision: this.programRevision,
      runtimeRevision: this.runtimeRevision,
      streamTermination: this.streamTermination,
      evaluatedNodes: params.evaluatedNodes,
      changedNodeIds: Object.freeze([...params.changedNodeIds]),
      committedStateSnapshot: deepCloneAndFreezeJson(snap.committedState),
      derivedSnapshot: deepCloneAndFreezeJson(snap.derivedState),
      draftIntents: Object.freeze([...params.draftIntents]),
      prefetchRequests: Object.freeze([...params.prefetchRequests]),
      diagnostics: Object.freeze([...params.diagnostics]),
      timing: Object.freeze({
        evaluationWallMs: Number(params.evaluationWallMs.toFixed(4)),
        rollbackRecoveryMs: params.rollbackRecoveryMs,
        userPerceivedTotalMs:
          params.userPerceivedTotalMs !== null
            ? Number(params.userPerceivedTotalMs.toFixed(4))
            : null,
        checkpointSaveMs: params.checkpointSaveMs,
        derivedRecomputedCount: params.derivedRecomputedCount,
        derivedSkippedCount: params.derivedSkippedCount,
        newlyCompiledFragments: params.newlyCompiledFragments,
        idempotentSkippedFragments: params.idempotentSkippedFragments,
        stateInitializerCallsBySlot: deepCloneAndFreezeJson(snap.stateInitCounts),
      }),
      lifecycleStats,
      memory,
    });

    const outputBytes = estimateUtf8Bytes(JSON.stringify(candidateOutput.evaluatedNodes));
    if (outputBytes > this.vm.limits.maxEvaluationOutputBytes) {
      const limitDiag = createRuntimeDiagnostic({
        errorCode: 'IUI-RT-BOUNDARY-013',
        category: 'BOUNDARY_VALIDATION_ERROR',
        recoverability: 'recoverable_local',
        recoveryAction: 'isolate_prop_or_subtree',
        rawMessage: `Evaluation output size ${outputBytes}B exceeds maxEvaluationOutputBytes ${this.vm.limits.maxEvaluationOutputBytes}B`,
        sessionId: this.sessionId,
        messageId: this.messageId,
        programRevision: this.programRevision,
      });
      return Object.freeze({
        ...candidateOutput,
        evaluatedNodes: Object.freeze([]),
        diagnostics: Object.freeze([...candidateOutput.diagnostics, limitDiag]),
      });
    }

    return candidateOutput;
  }

  // ===========================================================================
  // 7. Healthy Checkpoint Creation & `< 15ms` VM / Worker Disaster Restoration
  // ===========================================================================
  private exportSandboxSnapshot(): SandboxSnapshotExport {
    const res = this.vm.invokeCoordinator<SandboxSnapshotExport>('EXPORT_SNAPSHOT');
    if (res.ok) return res.data;
    return {
      ok: true,
      committedState: this.lastHealthyCheckpoint?.committedStateValues ?? {},
      derivedState: this.lastHealthyCheckpoint?.committedDerivedValues ?? {},
      stateInitCounts: this.lastHealthyCheckpoint?.stateInitializerCallCounts ?? {},
      committedClosureState: this.lastHealthyCheckpoint?.committedClosureState,
      activeFragmentCount: 0,
      retiredFragmentCount: this.retiredFragmentIds.size,
      activeEventCount: 0,
      revokedEventCount: this.revokedEventIds.size,
      activeStateSlotCount: 0,
      activeDerivedSlotCount: 0,
      activeResourceSlotCount: this.resourceManager.activeResourceCount,
    };
  }

  private buildCurrentManifestSnapshot(): ProgramManifest {
    // Structural sharing: ProgramFragment, StateDeclarationDescriptor, etc. are already frozen immutable objects!
    return Object.freeze({
      manifestVersion: AUTHORITATIVE_MANIFEST_VERSION,
      protocolIdentifier: AUTHORITATIVE_PROTOCOL_IDENTIFIER,
      languageVersion: AUTHORITATIVE_LANGUAGE_VERSION,
      sessionId: this.sessionId,
      messageId: this.messageId,
      conversationId: this.conversationId,
      tenantId: this.tenantId,
      revision: this.programRevision,
      documentScopeSymbols: Object.freeze(Array.from(this.documentScopeSymbols)),
      blockScopeIds: Object.freeze(
        Array.from(this.knownScopeIds).filter((id) => id !== 'doc'),
      ),
      topLevelNodeIds: Object.freeze([...this.topLevelNodeIds]),
      fragments: Object.freeze(
        Array.from(this.fragmentsById.values()).filter(
          (f) => !this.retiredFragmentIds.has(f.fragmentId),
        ),
      ),
      stateDeclarations: Object.freeze(Array.from(this.stateDeclsById.values())),
      derivedDeclarations: Object.freeze(Array.from(this.derivedDeclsById.values())),
      eventHandlers: Object.freeze(Array.from(this.eventDescsById.values())),
      resources: Object.freeze([]),
      componentInstructions: Object.freeze(Array.from(this.instructionsByNodeId.values())),
      dependencies: Object.freeze([...this.dependencies]),
      runtimeValidations: Object.freeze(
        Array.from(this.runtimeValidationsByNodeProp.values()),
      ),
      sourceMappings: Object.freeze(this.sourceMappings.exportAll()),
      hostBridgeContract: this.hostBridgeContract,
    });
  }

  saveHealthyCheckpoint(): HealthyRuntimeCheckpoint {
    const snap = this.exportSandboxSnapshot();
    const isolatedObj: Record<string, RuntimeDiagnostic> = {};
    for (const [nid, diag] of this.isolatedNodeDiagnostics.entries()) {
      isolatedObj[nid] = diag;
    }
    const textObj: Record<string, string> = {};
    for (const [nid, txt] of this.textBuffersByNodeId.entries()) {
      textObj[nid] = txt;
    }

    const ckpt: HealthyRuntimeCheckpoint = Object.freeze({
      checkpointVersion: 'iui-checkpoint/1.0',
      sessionId: this.sessionId,
      messageId: this.messageId,
      conversationId: this.conversationId,
      tenantId: this.tenantId,
      stateIdentity: this.stateIdentity,
      lastPatchSequence: this.lastPatchSequence,
      programRevision: this.programRevision,
      runtimeRevision: this.runtimeRevision,
      streamTermination: this.streamTermination,
      hostBridgeContract: this.hostBridgeContract,
      catalogItems: this.catalogItems,
      committedStateValues: deepCloneAndFreezeJson(snap.committedState),
      stateInitializerCallCounts: deepCloneAndFreezeJson(snap.stateInitCounts),
      committedDerivedValues: deepCloneAndFreezeJson(snap.derivedState),
      ...(snap.committedClosureState
        ? { committedClosureState: deepCloneAndFreezeJson(snap.committedClosureState) }
        : {}),
      manifestSnapshot: this.buildCurrentManifestSnapshot(),
      retiredFragmentIds: Object.freeze(Array.from(this.retiredFragmentIds)),
      isolatedNodeDiagnostics: Object.freeze(isolatedObj),
      textBuffersByNodeId: Object.freeze(textObj),
      resourceSlots: Object.freeze(this.resourceManager.exportCheckpointRecords()),
      lastHealthyEvaluatedNodes: this.lastHealthyEvaluatedNodes,
      ...(this.engine.mutationFlags.r2ReplayLastCommittedEventOnRestore &&
      this.lastCommittedEventForMutant
        ? { lastCommittedEventForMutant: this.lastCommittedEventForMutant }
        : {}),
    });
    this.lastHealthyCheckpoint = ckpt;
    return ckpt;
  }

  exportCheckpoint(): HealthyRuntimeCheckpoint {
    return this.lastHealthyCheckpoint ?? this.saveHealthyCheckpoint();
  }

  /**
   * Destroys contaminated QuickJS VM and restores 100% of committed user state, resources,
   * scope logic, and event bindings from `lastHealthyCheckpoint` WITHOUT re-executing `initThunk`
   * and WITHOUT replaying already-committed user events!
   */
  private rebuildVmFromHealthyCheckpoint(): void {
    const ckpt = this.lastHealthyCheckpoint;
    this.vm.rebuildCleanVm();
    this.vmRebuildCount += 1;
    this.compiledInVmFragmentIds.clear();
    this.readyFragmentIds.clear();
    this.boundStaticEventIds.clear();
    this.cachedPropValues.clear();
    this.evaluatedPropFragmentIds.clear();
    this.cachedRenderChildren.clear();

    if (!ckpt) return;
    this.restoreIntoCleanVm(ckpt);
  }

  restoreFromCheckpointNow(ckpt: HealthyRuntimeCheckpoint): {
    readonly output: SafeRuntimeEvaluationOutput;
    readonly checkpoint: HealthyRuntimeCheckpoint;
    readonly restoreMetrics: import('../protocol/runtimeProtocol.js').CheckpointSessionRestoreMetrics;
  } {
    const t0 = performance.now();
    this.ensureAlive();
    if (
      !ckpt ||
      typeof ckpt !== 'object' ||
      ckpt.checkpointVersion !== 'iui-checkpoint/1.0' ||
      !ckpt.stateIdentity ||
      !ckpt.manifestSnapshot
    ) {
      throw this.createProtocolRejectionError(
        'IUI-RT-ABI-001',
        'ABI_INCOMPATIBLE',
        'Corrupted or unsupported checkpoint envelope version/structure rejected',
      );
    }
    const ignoreTenant = Boolean(this.engine.mutationFlags.r1IgnoreTenantIdOnRestore);
    const ignoreInstance = Boolean(this.engine.mutationFlags.r1IgnoreInstanceIdOnRestore);
    const ckId = ckpt.stateIdentity;
    const tenantOk = ignoreTenant
      ? true
      : (ckpt.tenantId ?? null) === this.tenantId &&
        (ckId.tenantId ?? null) === (this.stateIdentity.tenantId ?? null) &&
        (ckpt.manifestSnapshot.tenantId ?? null) === this.tenantId;
    const instanceOk = ignoreInstance
      ? true
      : ckId.instanceId === this.stateIdentity.instanceId;
    if (
      ckpt.sessionId !== this.sessionId ||
      ckpt.messageId !== this.messageId ||
      ckpt.conversationId !== this.conversationId ||
      ckId.conversationId !== this.stateIdentity.conversationId ||
      ckId.messageId !== this.stateIdentity.messageId ||
      ckId.stateNamespace !== this.stateIdentity.stateNamespace ||
      ckpt.manifestSnapshot.sessionId !== this.sessionId ||
      ckpt.manifestSnapshot.messageId !== this.messageId ||
      ckpt.manifestSnapshot.conversationId !== this.conversationId ||
      !tenantOk ||
      !instanceOk
    ) {
      throw this.createProtocolRejectionError(
        'IUI-RT-ABI-001',
        'ABI_INCOMPATIBLE',
        'Checkpoint 5-tuple StateIdentity or sessionId/messageId mismatch rejected',
      );
    }

    this.lastPatchSequence = ckpt.lastPatchSequence;
    this.programRevision = ckpt.programRevision;
    this.runtimeRevision = ckpt.runtimeRevision;
    this.streamTermination = ckpt.streamTermination;
    this.isStreamFinalized = ckpt.streamTermination !== 'STREAMING';
    this.hostBridgeContract = ckpt.hostBridgeContract;
    this.catalogItems = sanitizeReadonlyCatalogSnapshot(ckpt.catalogItems, this.vm.limits);

    this.knownScopeIds.clear();
    this.knownScopeIds.add('doc');
    for (const bId of ckpt.manifestSnapshot.blockScopeIds) this.knownScopeIds.add(bId);
    this.documentScopeSymbols.clear();
    for (const s of ckpt.manifestSnapshot.documentScopeSymbols) this.documentScopeSymbols.add(s);
    this.topLevelNodeIds.length = 0;
    this.topLevelNodeIds.push(...ckpt.manifestSnapshot.topLevelNodeIds);

    this.retiredFragmentIds.clear();
    for (const r of ckpt.retiredFragmentIds) this.retiredFragmentIds.add(r);

    this.fragmentsById.clear();
    this.waitingFragments.clear();
    this.failedFragmentIds.clear();
    this.compiledInVmFragmentIds.clear();
    this.readyFragmentIds.clear();
    this.boundStaticEventIds.clear();
    this.cachedPropValues.clear();
    this.evaluatedPropFragmentIds.clear();
    this.cachedRenderChildren.clear();

    this.stateDeclsById.clear();
    for (const st of ckpt.manifestSnapshot.stateDeclarations) {
      this.stateDeclsById.set(st.stateDeclarationId, st);
    }

    this.derivedDeclsById.clear();
    this.depGraph.clear();
    for (const dv of ckpt.manifestSnapshot.derivedDeclarations) {
      this.derivedDeclsById.set(dv.derivedDeclarationId, dv);
      this.depGraph.registerDerived(dv);
    }

    this.dependencies.length = 0;
    this.dependencyKeys.clear();
    for (const dep of ckpt.manifestSnapshot.dependencies) {
      const dk = `${dep.fromId}::${dep.toId}::${dep.kind}`;
      this.dependencyKeys.add(dk);
      this.dependencies.push(dep);
      this.depGraph.addProgramDependency(dep);
    }

    this.runtimeValidationsByNodeProp.clear();
    for (const rv of ckpt.manifestSnapshot.runtimeValidations) {
      this.runtimeValidationsByNodeProp.set(`${rv.nodeId}::${rv.propName}`, rv);
    }

    this.eventDescsById.clear();
    for (const ev of ckpt.manifestSnapshot.eventHandlers) {
      this.eventDescsById.set(ev.eventId, ev);
    }

    this.instructionsByNodeId.clear();
    for (const inst of ckpt.manifestSnapshot.componentInstructions) {
      this.instructionsByNodeId.set(inst.nodeId, inst);
    }

    this.sourceMappings.loadAll(ckpt.manifestSnapshot.sourceMappings);
    const tResHost0 = performance.now();
    this.resourceManager.restoreFromCheckpoint(ckpt.resourceSlots);
    const hostResMs = performance.now() - tResHost0;

    this.isolatedNodeDiagnostics.clear();
    for (const [nid, diag] of Object.entries(ckpt.isolatedNodeDiagnostics)) {
      this.isolatedNodeDiagnostics.set(nid, diag);
    }
    this.textBuffersByNodeId.clear();
    for (const [nid, txt] of Object.entries(ckpt.textBuffersByNodeId)) {
      this.textBuffersByNodeId.set(nid, txt);
    }

    this.vm.rebuildCleanVm();
    for (const frag of ckpt.manifestSnapshot.fragments) {
      this.fragmentsById.set(frag.fragmentId, frag);
    }
    const innerMetrics = this.restoreIntoCleanVm(ckpt, hostResMs);

    // Anti-cheat mutant R2-MUT-11 (`r2ReplayLastCommittedEventOnRestore`): erroneously replays last committed event!
    if (
      this.engine.mutationFlags.r2ReplayLastCommittedEventOnRestore &&
      ckpt.lastCommittedEventForMutant
    ) {
      this.lastCommittedEventForMutant = ckpt.lastCommittedEventForMutant;
      this.executeUserEventNow({
        kind: 'USER_EVENT',
        dispatchSeq: 999999,
        eventId: ckpt.lastCommittedEventForMutant.eventId,
        deliveryMode: ckpt.lastCommittedEventForMutant.deliveryMode,
        payload: ckpt.lastCommittedEventForMutant.payload,
        coalescedCount: 1,
        clientEnqueueTimestampMs: performance.now(),
        sealed: true,
        resolve: () => {},
        supersededResolvers: [],
      });
    }

    const tFinalEval0 = performance.now();
    const finalized = this.finalizeEvaluationPass({
      t0,
      diagnostics: [],
      prefetchRequests: [],
      dirtyReactiveIds: null,
      forceReevaluateAllExpressions: true,
      newlyCompiledFragments: ckpt.manifestSnapshot.fragments.length,
      idempotentSkippedFragments: 0,
      derivedRecomputedCount: this.depGraph.totalDerivedCount,
      derivedSkippedCount: 0,
    });
    const finalTreeMs = performance.now() - tFinalEval0;

    return {
      ...finalized,
      restoreMetrics: Object.freeze({
        programFragmentRecompileMs: Number(innerMetrics.programFragmentRecompileMs.toFixed(4)),
        stateSlotRestoreMs: Number(innerMetrics.stateSlotRestoreMs.toFixed(4)),
        closureEnvironmentRestoreMs: Number(innerMetrics.closureEnvironmentRestoreMs.toFixed(4)),
        resourceBindingRestoreMs: Number(innerMetrics.resourceBindingRestoreMs.toFixed(4)),
        eventRebindAndTreeEvalMs: Number(
          (innerMetrics.eventRebindAndTreeEvalMs + finalTreeMs).toFixed(4),
        ),
        restoredCounts: innerMetrics.restoredCounts,
      }),
    };
  }

  private restoreIntoCleanVm(
    ckpt: HealthyRuntimeCheckpoint,
    hostResourceRestoreMs = 0,
  ): import('../protocol/runtimeProtocol.js').CheckpointSessionRestoreMetrics {
    this.isRestoringFromCheckpoint = true;
    try {
      const tState0 = performance.now();
      this.syncCatalogToVm();
      // 1a. Pre-seed committed user state & initializer counts BEFORE executing scope_logic so `ensureStateSlot` skips `initThunk`!
      const seedStateRes = this.vm.invokeCoordinator('SEED_CHECKPOINT_STATE', {
        committedStateValues: ckpt.committedStateValues,
        stateInitializerCallCounts: ckpt.stateInitializerCallCounts,
      });
      if (!seedStateRes.ok) {
        throw this.createProtocolRejectionError(
          seedStateRes.failure.errorCode,
          seedStateRes.failure.category,
          seedStateRes.failure.message,
        );
      }
      const stateSlotRestoreMs = performance.now() - tState0;

      // 1b. Pre-seed resource slots
      const tRes0 = performance.now();
      if (ckpt.resourceSlots.length > 0) {
        const seedRes = this.vm.invokeCoordinator('SEED_CHECKPOINT_STATE', {
          resourceSlots: ckpt.resourceSlots,
        });
        if (!seedRes.ok) {
          throw this.createProtocolRejectionError(
            seedRes.failure.errorCode,
            seedRes.failure.category,
            seedRes.failure.message,
          );
        }
      }
      const resourceBindingRestoreMs = hostResourceRestoreMs + (performance.now() - tRes0);

      // 1c. Pre-seed committed closure object heap, lexical cells & scope roots
      const tClosureSeed0 = performance.now();
      if (ckpt.committedClosureState) {
        const seedClosureRes = this.vm.invokeCoordinator('SEED_CHECKPOINT_STATE', {
          committedClosureState: ckpt.committedClosureState,
        });
        if (!seedClosureRes.ok) {
          throw this.createProtocolRejectionError(
            seedClosureRes.failure.errorCode,
            seedClosureRes.failure.category,
            seedClosureRes.failure.message,
          );
        }
      }
      const closureSeedMs = performance.now() - tClosureSeed0;

      // 2. Re-compile active verified fragments into the fresh QuickJS VM
      const tCompile0 = performance.now();
      for (const [fid, frag] of this.fragmentsById.entries()) {
        if (this.retiredFragmentIds.has(fid) || this.failedFragmentIds.has(fid)) {
          continue;
        }
        const reg = this.vm.compileAndRegisterFragment({
          fragmentId: frag.fragmentId,
          kind: frag.kind,
          scopeId: frag.scopeId,
          code: frag.code,
        });
        if (!reg.ok) {
          throw this.createProtocolRejectionError(
            reg.failure.errorCode,
            reg.failure.category,
            `Failed to recompile fragment "${fid}" during checkpoint restore: ${reg.failure.message}`,
          );
        }
        this.compiledInVmFragmentIds.add(fid);
        this.waitingFragments.set(fid, frag);
      }
      const programFragmentRecompileMs = performance.now() - tCompile0;

      // 3. Promote ready fragments (`scope_logic` registers closure builders & binds restored closures; zero event replay!)
      const tPromote0 = performance.now();
      const restoreDiags: RuntimeDiagnostic[] = [];
      this.promoteReadyFragments(restoreDiags);
      if (!this.engine.mutationFlags.allowRevokedEventExecution && this.revokedEventIds.size > 0) {
        this.vm.invokeCoordinator('REVOKE_EVENTS', {
          eventIds: Array.from(this.revokedEventIds),
        });
      }
      const promoteMs = performance.now() - tPromote0;

      // 4. Re-evaluate dynamic render expressions so dynamic list event handlers are immediately live!
      const tTree0 = performance.now();
      if (!this.engine.mutationFlags.r2SkipEventRebindOnRestore) {
        this.evaluateCandidateTree({
          dirtyReactiveIds: null,
          forceReevaluateAllExpressions: true,
          transactionalStrictAbortOnInvalid: false,
        });
      }
      const treeEvalMs = performance.now() - tTree0;

      // 5. Mandatory Section 6 Post-Restore Behavioral Verification BEFORE reporting recovery success!
      const tVerify0 = performance.now();
      const verifyRes = this.vm.invokeCoordinator<{
        readonly ok: true;
        readonly stateSlotCount: number;
        readonly closureCellCount: number;
        readonly closureObjectCount: number;
        readonly callableFunctionBindingCount: number;
        readonly eventBindingCount: number;
      }>('VERIFY_RESTORED_BEHAVIOR');
      if (!verifyRes.ok) {
        throw this.createProtocolRejectionError(
          verifyRes.failure.errorCode,
          verifyRes.failure.category,
          `Post-restore behavioral verification failed: ${verifyRes.failure.message}`,
        );
      }

      if (!this.engine.mutationFlags.r2SkipEventRebindOnRestore) {
        for (const [evId, evDesc] of this.eventDescsById.entries()) {
          if (this.revokedEventIds.has(evId)) continue;
          const evFrag = this.fragmentsById.get(evDesc.fragmentId);
          if (!evFrag || evFrag.kind !== 'event_handler') continue;
          const shouldBeBound =
            evDesc.readyWhenFragmentIds.every((reqId) => this.readyFragmentIds.has(reqId)) &&
            this.readyFragmentIds.has(evDesc.fragmentId);
          if (shouldBeBound && !this.boundStaticEventIds.has(evId)) {
            throw this.createProtocolRejectionError(
              'IUI-RT-TX-007',
              'EVENT_TRANSACTION_FAILURE',
              `Post-restore verification failed: static event "${evId}" was not rebound`,
            );
          }
        }
      }

      if (!this.engine.mutationFlags.r2PrematureReadyBeforeDependenciesOnRestore) {
        for (const readyFid of this.readyFragmentIds) {
          const frag = this.fragmentsById.get(readyFid);
          if (frag && !this.areFragmentDependenciesReady(frag)) {
            throw this.createProtocolRejectionError(
              'IUI-RT-DEP-003',
              'DEPENDENCY_NOT_READY',
              `Post-restore verification failed: fragment "${readyFid}" marked ready with unmet dependencies`,
            );
          }
        }
      }
      const verifyMs = performance.now() - tVerify0;

      return {
        programFragmentRecompileMs,
        stateSlotRestoreMs,
        closureEnvironmentRestoreMs: closureSeedMs + promoteMs + verifyMs,
        resourceBindingRestoreMs,
        eventRebindAndTreeEvalMs: treeEvalMs,
        restoredCounts: Object.freeze({
          stateSlotCount: verifyRes.data.stateSlotCount,
          closureCellCount: verifyRes.data.closureCellCount,
          closureObjectCount: verifyRes.data.closureObjectCount,
          callableFunctionBindingCount: verifyRes.data.callableFunctionBindingCount,
          eventBindingCount: verifyRes.data.eventBindingCount,
        }),
      };
    } finally {
      this.isRestoringFromCheckpoint = false;
    }
  }

  getObservability(): {
    readonly lifecycleStats: RuntimeLifecycleStats;
    readonly memory: import('../protocol/runtimeProtocol.js').RuntimeMemoryBreakdown;
  } {
    const snap = this.exportSandboxSnapshot();
    const handleCounters = this.engine.handleRegistry.snapshot();
    return {
      lifecycleStats: Object.freeze({
        liveVmCount: handleCounters.liveVmCount,
        liveContextCount: handleCounters.liveContextCount,
        liveHandleCount: handleCounters.liveHandleCount,
        disposedHandleCount: handleCounters.disposedHandleCount,
        totalAllocatedHandleCount: handleCounters.totalAllocatedHandleCount,
        activeFragmentCount: snap.activeFragmentCount,
        retiredFragmentCount: this.retiredFragmentIds.size,
        waitingFragmentCount: this.waitingFragments.size,
        activeEventCount: snap.activeEventCount,
        revokedEventCount: Math.max(this.revokedEventIds.size, snap.revokedEventCount),
        activeStateSlotCount: snap.activeStateSlotCount,
        activeDerivedSlotCount: snap.activeDerivedSlotCount,
        activeResourceSlotCount: Math.max(
          this.resourceManager.activeResourceCount,
          snap.activeResourceSlotCount,
        ),
        vmRebuildCount: this.vmRebuildCount,
        transactionCommitCount: this.transactionCommitCount,
        transactionRollbackCount: this.transactionRollbackCount,
      }),
      memory: this.vm.measureMemoryBreakdown(),
    };
  }

  private ensureAlive(): void {
    if (this.disposed || this.permanentlyTombstonedForMutant) {
      throw this.createProtocolRejectionError(
        'IUI-RT-WORKER-012',
        'WORKER_LIFECYCLE_ERROR',
        `Runtime session "${this.sessionId}" has been disposed`,
      );
    }
  }

  private createProtocolRejectionError(
    errorCode: RuntimeErrorCode,
    category: RuntimeErrorCategory,
    rawMessage: string,
  ): Error & { readonly diagnostic: RuntimeDiagnostic } {
    const diag = createRuntimeDiagnostic({
      errorCode,
      category,
      recoverability: 'non_recoverable_protocol',
      recoveryAction: 'reject_manifest_or_patch',
      rawMessage,
      sessionId: this.sessionId,
      messageId: this.messageId,
      programRevision: this.programRevision,
    });
    const err = new Error(diag.message) as Error & { diagnostic: RuntimeDiagnostic };
    err.diagnostic = diag;
    return err;
  }

  dispose(options: { readonly keepSharedMutantVmAlive?: boolean } = {}): void {
    if (this.disposed) return;
    this.disposed = true;
    this.waitingFragments.clear();
    this.readyFragmentIds.clear();
    this.boundStaticEventIds.clear();
    this.cachedPropValues.clear();
    this.evaluatedPropFragmentIds.clear();
    this.cachedRenderChildren.clear();
    if (!options.keepSharedMutantVmAlive) {
      this.vm.dispose();
    }
  }
}
