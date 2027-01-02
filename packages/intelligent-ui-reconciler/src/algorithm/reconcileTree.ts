/**
 * Retained-Mode Hierarchical Tree & Two-Ended LIS Sibling Reconciler (Phase 04 Sections 3, 4, 6, 8).
 *
 * Algorithm Contract (Section 19):
 *   - Input:
 *       Previous retained index `ReconcilerNodeIndex` (`Map<ScopedNodeId, NodeEntry>`),
 *       `InteractionStateArbiter`, and incoming `SafeRuntimeEvaluationOutput` (`iui-runtime-output/1.0`).
 *   - Output:
 *       Platform-neutral `UiPatchBatch` (`iui-ui-patch/1.0`) containing the minimal ordered sequence
 *       of `UiPatchOperation`s + updated O(1) `ReconcilerNodeIndex` + honest `ReconcileStepMetrics`.
 *   - Complexity:
 *       - Node index lookup / event lookup: O(1) average via `Map<ScopedNodeId, NodeEntry>`.
 *       - Keyed sibling reconciliation of k children: O(k) prefix/suffix/map + O(r log r) LIS over
 *         displaced retained middle children (`r <= k`), emitting strictly `retainedCount - LISLength`
 *         `MOVE_NODE` operations.
 *       - Full input tree scan: O(N_visited) where unchanged immutable `EvaluatedUiNode` subtrees
 *         shared by reference (`prevEntry.lastEvaluatedNodeRef === nextNode` and zero pending
 *         rollback resync) short-circuit in O(1); when a brand-new full tree of N nodes is passed,
 *         honestly counts all N visited nodes (`metrics.inputNodesVisited === N`). Never falsely
 *         claims whole-tree update is O(1).
 *   - Invariants:
 *       1. Consecutive identical inputs emit 0 operations (`isNoOp === true`).
 *       2. Coarse `changedNodeIds` is NEVER trusted as a completeness proof (omissions, duplicates,
 *          reordering, or `changedNodeIds === []` on structural/event changes still reconcile 100% accurately).
 *       3. Cross-parent identical keys are strictly isolated by `parentScopedNodeId`.
 *       4. Duplicate sibling keys under the same parent emit `IUI-RC-DUP-KEY-002` and disambiguate
 *          colliding siblings (`:dup:1`, ...) without overwriting or merging with the healthy sibling.
 *       5. Node removal or incompatible replacement cleans `NodeEntry`, revokes old event bindings,
 *          and purges Tier C/D transient interaction state; subsequent re-insertion with the same key
 *          receives a strictly higher `mountedGeneration` and fresh `RendererInstanceId`.
 *   - Failure Conditions & Recovery:
 *       - Illegal keys emit `IUI-RC-KEY-001` and isolate only the offending node to an inline error node.
 *       - Stale snapshots (`runtimeRevision < causalWatermark`) are rejected with `IUI-RC-STALE-006`
 *         and emit a safe 0-op batch preserving newer user-committed UI state.
 *
 * Attribution: [PROJECT_DECISION] + [ENGINEERING_INFERENCE].
 */

import {
  RUNTIME_OUTPUT_CONTRACT_VERSION,
  type EvaluatedEventBindingRef,
  type EvaluatedUiNode,
  type JsonValue,
  type SafeRuntimeEvaluationOutput,
} from '@campus-shopping/intelligent-ui-runtime';

import {
  DEFAULT_MAX_LOCAL_KEY_LENGTH,
  ROOT_SCOPED_PARENT_ID,
  buildScopedNodeId,
  createRendererInstanceId,
  extractUnkeyedOriginSlot,
  isCompatibleNodeType,
  isSameStateIdentity,
  validateAndNormalizeLocalKey,
  type NormalizedLocalKey,
  type RendererInstanceId,
  type ScopedNodeId,
  type StateIdentity,
} from '../identity/scopedIdentity.js';
import {
  ReconcilerNodeIndex,
  computeEventBindingFingerprint,
  computePropFingerprint,
  type NodeEntry,
} from '../index/nodeIndex.js';
import type { InteractionStateArbiter } from '../interaction/interactionStateArbiter.js';
import {
  UI_PATCH_PROTOCOL_VERSION,
  computeUiPatchBatchHash,
  type ReconcileStepMetrics,
  type SerializedLogicalUiTreeSnapshot,
  type SerializedUiNodeSnapshot,
  type UiPatchBatch,
  type UiPatchOperation,
} from '../protocol/uiPatchProtocol.js';
import {
  DEFAULT_RECONCILER_FAULT_HOOKS,
  type ReconcilerFaultInjectionHooks,
} from '../testing/mutationHooks.js';
import {
  createReconcilerDiagnostic,
  type ReconcilerDiagnostic,
} from '../types/diagnostics.js';
import { computeLongestIncreasingSubsequence } from './lis.js';

const INTERACTIVE_COMPONENT_TYPES = new Set([
  'Slider',
  'Input',
  'Checkbox',
  'Select',
  'Tabs',
  'AuthoritativeItem',
]);

interface MutableMetricsAccumulator {
  inputNodesVisited: number;
  subtreesSkippedByRef: number;
  mountCount: number;
  insertCount: number;
  removeCount: number;
  moveCount: number;
  replaceCount: number;
  propUpdateCount: number;
  propRemoveCount: number;
  textUpdateCount: number;
  eventUpdateCount: number;
  eventRemoveCount: number;
  reorderGroupCount: number;
  completionTransitionCount: number;
}

interface PreparedChildCandidate {
  readonly rawNode: EvaluatedUiNode;
  readonly normalizedKey: NormalizedLocalKey;
  readonly unkeyedOriginSlot: string;
  readonly duplicateOrdinal: number | null;
  readonly matchSlotToken: string;
  readonly scopedNodeId: ScopedNodeId;
  readonly isUnkeyedInteractiveShift: boolean;
}

export interface ReconcileExecutionContext {
  readonly sessionId: string;
  readonly logicalMessageId: string;
  readonly expectedStateIdentity: StateIdentity;
  readonly sessionEpoch: number;
  readonly workerGeneration: number;
  readonly currentPatchRevision: number;
  readonly index: ReconcilerNodeIndex;
  readonly arbiter: InteractionStateArbiter;
  readonly allocateGeneration: () => number;
  readonly allocateInstanceSeq: () => number;
  readonly maxLocalKeyLength?: number;
  readonly maxUiDepth?: number;
  readonly maxNodesPerTree?: number;
  readonly faultHooks?: ReconcilerFaultInjectionHooks;
}

function deepJsonEqual(a: JsonValue | undefined, b: JsonValue | undefined): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined || a === null || b === null) return false;
  if (typeof a !== typeof b) return false;
  if (typeof a !== 'object') return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepJsonEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (Array.isArray(b)) return false;
  const recA = a as Readonly<Record<string, JsonValue>>;
  const recB = b as Readonly<Record<string, JsonValue>>;
  const keysA = Object.keys(recA);
  const keysB = Object.keys(recB);
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i += 1) {
    const k = keysA[i];
    if (!Object.prototype.hasOwnProperty.call(recB, k)) return false;
    if (!deepJsonEqual(recA[k], recB[k])) return false;
  }
  return true;
}

function isSameEventBinding(a: EvaluatedEventBindingRef, b: EvaluatedEventBindingRef): boolean {
  return (
    a.eventId === b.eventId &&
    a.eventName === b.eventName &&
    a.deliveryMode === b.deliveryMode &&
    a.ready === b.ready &&
    a.origin === b.origin
  );
}

function serializeLocalKey(k: NormalizedLocalKey): SerializedUiNodeSnapshot['localKey'] {
  if (k.kind === 'none') {
    return Object.freeze({ kind: 'none', value: null });
  }
  return Object.freeze({ kind: k.kind, value: k.rawValue });
}

function buildMatchSlotToken(
  normalizedKey: NormalizedLocalKey,
  unkeyedOriginSlot: string,
  duplicateOrdinal: number | null,
  childIdx: number,
  faultHooks: ReconcilerFaultInjectionHooks,
): string {
  if (faultHooks.useArrayIndexInsteadOfKey) {
    return `u:idx@${childIdx}`;
  }
  if (normalizedKey.kind !== 'none') {
    const dup = duplicateOrdinal !== null && duplicateOrdinal > 0 ? `:dup:${duplicateOrdinal}` : '';
    return `${normalizedKey.encodedToken}${dup}`;
  }
  return `u:${unkeyedOriginSlot}`;
}

export function exportEntrySubtreeSnapshot(
  scopedNodeId: ScopedNodeId,
  index: ReconcilerNodeIndex,
): SerializedUiNodeSnapshot {
  const entry = index.get(scopedNodeId);
  if (!entry) {
    throw new Error(`Missing NodeEntry "${scopedNodeId}" during snapshot export`);
  }
  const children = entry.childOrder.map((cid) => exportEntrySubtreeSnapshot(cid, index));
  return Object.freeze({
    scopedNodeId: entry.scopedNodeId,
    compilerNodeId: entry.compilerNodeId,
    rendererInstanceId: entry.rendererInstanceId,
    mountedGeneration: entry.mountedGeneration,
    parentScopedNodeId: entry.parentScopedNodeId,
    blockId: entry.blockId,
    scopeId: entry.scopeId,
    nodeKind: entry.nodeKind,
    componentType: entry.componentType,
    localKey: serializeLocalKey(entry.localKey),
    props: entry.props,
    ...(entry.textContent !== undefined ? { textContent: entry.textContent } : {}),
    events: entry.events,
    children,
    completionStatus: entry.completionStatus,
    syntheticAutoClosed: entry.syntheticAutoClosed,
    executionEligibility: entry.executionEligibility,
    ...(entry.isolatedDiagnostic ? { isolatedDiagnostic: entry.isolatedDiagnostic } : {}),
  });
}

export function exportFullLogicalTreeSnapshot(
  index: ReconcilerNodeIndex,
): SerializedLogicalUiTreeSnapshot {
  const roots = index.rootScopedNodeIds.map((rid) => exportEntrySubtreeSnapshot(rid, index));
  return Object.freeze({
    roots,
    totalNodeCount: index.size,
  });
}

function subtreeNeedsRollbackResync(
  scopedNodeId: ScopedNodeId,
  index: ReconcilerNodeIndex,
  arbiter: InteractionStateArbiter,
): boolean {
  if (arbiter.hasPendingRollbackResync(scopedNodeId)) {
    return true;
  }
  const entry = index.get(scopedNodeId);
  if (!entry) return false;
  for (const cid of entry.childOrder) {
    if (subtreeNeedsRollbackResync(cid, index, arbiter)) {
      return true;
    }
  }
  return false;
}

export function reconcileEvaluationOutput(
  ctx: ReconcileExecutionContext,
  output: SafeRuntimeEvaluationOutput,
): UiPatchBatch {
  const t0 = performance.now();
  const hooks = ctx.faultHooks ?? DEFAULT_RECONCILER_FAULT_HOOKS;
  const maxKeyLen = ctx.maxLocalKeyLength ?? DEFAULT_MAX_LOCAL_KEY_LENGTH;
  const maxUiDepth = ctx.maxUiDepth ?? 18;
  const maxNodes = ctx.maxNodesPerTree ?? 20000;
  const diagnostics: ReconcilerDiagnostic[] = [];
  const operations: UiPatchOperation[] = [];
  const baseRevision = ctx.currentPatchRevision;
  const targetRevision = baseRevision + 1;

  ctx.index.resetStepLookupCounter();

  const metricsAcc: MutableMetricsAccumulator = {
    inputNodesVisited: 0,
    subtreesSkippedByRef: 0,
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
  };

  const finalizeBatch = (): UiPatchBatch => {
    const durationMs = Number((performance.now() - t0).toFixed(4));
    const stepMetrics: ReconcileStepMetrics = Object.freeze({
      inputNodesVisited: metricsAcc.inputNodesVisited,
      subtreesSkippedByRef: metricsAcc.subtreesSkippedByRef,
      indexLookups: ctx.index.getStepLookupCount(),
      indexSizeAfter: ctx.index.size,
      activeEventBindingsAfter: ctx.index.activeEventBindingCount,
      interactionRecordsAfter: ctx.arbiter.recordCount,
      operationsCount: operations.length,
      mountCount: metricsAcc.mountCount,
      insertCount: metricsAcc.insertCount,
      removeCount: metricsAcc.removeCount,
      moveCount: metricsAcc.moveCount,
      replaceCount: metricsAcc.replaceCount,
      propUpdateCount: metricsAcc.propUpdateCount,
      propRemoveCount: metricsAcc.propRemoveCount,
      textUpdateCount: metricsAcc.textUpdateCount,
      eventUpdateCount: metricsAcc.eventUpdateCount,
      eventRemoveCount: metricsAcc.eventRemoveCount,
      reorderGroupCount: metricsAcc.reorderGroupCount,
      completionTransitionCount: metricsAcc.completionTransitionCount,
      isNoOp: operations.length === 0,
      reconcileDurationMs: durationMs,
    });

    const frozenOps: readonly UiPatchOperation[] = operations;
    const frozenDiags: readonly ReconcilerDiagnostic[] = diagnostics;
    const batchHash = computeUiPatchBatchHash({
      protocolVersion: UI_PATCH_PROTOCOL_VERSION,
      deliveryKind: 'INCREMENTAL_PATCH',
      sessionId: ctx.sessionId,
      stateIdentity: ctx.expectedStateIdentity,
      baseRevision,
      targetRevision,
      programRevision: output.programRevision,
      runtimeRevision: output.runtimeRevision,
      operations: frozenOps,
    });
    const patchBatchId = `pbatch::${ctx.sessionId}::${baseRevision}->${targetRevision}::${batchHash.slice(7, 23)}`;

    return Object.freeze({
      protocolVersion: UI_PATCH_PROTOCOL_VERSION,
      patchBatchId,
      batchHash,
      deliveryKind: 'INCREMENTAL_PATCH',
      sessionId: ctx.sessionId,
      messageId: output.messageId,
      logicalMessageId: ctx.logicalMessageId,
      stateIdentity: ctx.expectedStateIdentity,
      sessionEpoch: ctx.sessionEpoch,
      workerGeneration: ctx.workerGeneration,
      baseRevision,
      targetRevision,
      programRevision: output.programRevision,
      runtimeRevision: output.runtimeRevision,
      streamTermination: output.streamTermination,
      operations: frozenOps,
      draftIntents: [...output.draftIntents],
      diagnostics: frozenDiags,
      metrics: stepMetrics,
    });
  };

  // 1. Validate Phase 03 input contract & StateIdentity isolation
  if (output.contractVersion !== RUNTIME_OUTPUT_CONTRACT_VERSION) {
    diagnostics.push(
      createReconcilerDiagnostic({
        errorCode: 'IUI-RC-CONTRACT-004',
        category: 'INPUT_CONTRACT_VIOLATION',
        severity: 'error',
        recoveryAction: 'reject_node_or_batch',
        rawMessage: `Unsupported runtime contractVersion "${String(output.contractVersion)}"`,
        sessionId: ctx.sessionId,
        messageId: output.messageId,
        programRevision: output.programRevision,
        runtimeRevision: output.runtimeRevision,
      }),
    );
    return finalizeBatch();
  }

  if (
    output.sessionId !== ctx.sessionId ||
    !isSameStateIdentity(output.stateIdentity, ctx.expectedStateIdentity)
  ) {
    diagnostics.push(
      createReconcilerDiagnostic({
        errorCode: 'IUI-RC-CONTRACT-004',
        category: 'INPUT_CONTRACT_VIOLATION',
        severity: 'error',
        recoveryAction: 'reject_node_or_batch',
        rawMessage: 'SessionId or 5-tuple StateIdentity mismatch rejected by Reconciler boundary guard',
        sessionId: ctx.sessionId,
        messageId: output.messageId,
        programRevision: output.programRevision,
        runtimeRevision: output.runtimeRevision,
      }),
    );
    return finalizeBatch();
  }

  // 2. Causal revision guard: never allow older pre-event streaming snapshots to clobber newer committed state
  if (!ctx.arbiter.isSnapshotCausallyAcceptable(output.runtimeRevision, hooks)) {
    diagnostics.push(
      createReconcilerDiagnostic({
        errorCode: 'IUI-RC-STALE-006',
        category: 'STALE_OR_DISORDERED_SNAPSHOT',
        severity: 'warning',
        recoveryAction: 'ignore_stale_or_duplicate',
        rawMessage: `Rejected stale snapshot runtimeRevision=${output.runtimeRevision} < causalWatermark=${ctx.arbiter.causalRuntimeRevisionWatermark}`,
        sessionId: ctx.sessionId,
        messageId: output.messageId,
        programRevision: output.programRevision,
        runtimeRevision: output.runtimeRevision,
      }),
    );
    return finalizeBatch();
  }
  ctx.arbiter.advanceCausalWatermark(output.runtimeRevision);

  // Mutant M21 ONLY: erroneously trust empty `changedNodeIds` as completeness proof
  if (
    hooks.skipUpdateWhenChangedNodeIdsEmpty &&
    output.changedNodeIds.length === 0 &&
    ctx.index.size > 0
  ) {
    return finalizeBatch();
  }

  // Mutant M22 ONLY: erroneously tear down and remount entire tree on stream completion ('done')
  if (
    hooks.remountOnStreamDone &&
    output.streamTermination === 'EOF_NORMAL' &&
    ctx.index.size > 0
  ) {
    const oldRoots = [...ctx.index.rootScopedNodeIds];
    for (const rid of oldRoots) {
      const entry = ctx.index.get(rid);
      if (!entry) continue;
      const rem = ctx.index.removeSubtree(rid, output.runtimeRevision, ctx.arbiter, hooks);
      operations.push(
        Object.freeze({
          op: 'REMOVE_NODE',
          parentScopedNodeId: ROOT_SCOPED_PARENT_ID,
          scopedNodeId: rid,
          rendererInstanceId: entry.rendererInstanceId,
          disposedRendererInstanceIds: rem.disposedRendererInstanceIds,
          revokedEventIds: rem.revokedEventIds,
        }),
      );
      metricsAcc.removeCount += 1;
    }
    ctx.index.setRootOrder([]);
  }

  let liveTotalNodes = 0;
  const EMPTY_CANDIDATES: readonly PreparedChildCandidate[] = [];
  const EMPTY_SCOPED_IDS: readonly ScopedNodeId[] = [];

  const prepareChildren = (
    parentScopedNodeId: ScopedNodeId,
    prevChildIds: readonly ScopedNodeId[],
    rawChildren: readonly EvaluatedUiNode[],
    uiDepth: number,
  ): readonly PreparedChildCandidate[] => {
    if (rawChildren.length === 0) {
      return EMPTY_CANDIDATES;
    }
    const seenKeys = new Map<string, number>();
    const unkeyedOrdinalByPrefix = new Map<string, number>();
    const out: PreparedChildCandidate[] = new Array(rawChildren.length);
    const childCountChanged = prevChildIds.length !== rawChildren.length;

    for (let i = 0; i < rawChildren.length; i += 1) {
      let rawChild = rawChildren[i];
      metricsAcc.inputNodesVisited += 1;
      liveTotalNodes += 1;

      if (uiDepth > maxUiDepth || liveTotalNodes > maxNodes || rawChild.componentType === 'HtmlSandbox') {
        const limitReason =
          rawChild.componentType === 'HtmlSandbox'
            ? 'Disabled componentType "HtmlSandbox" isolated by Reconciler security boundary'
            : uiDepth > maxUiDepth
              ? `UI tree depth (${uiDepth}) exceeds maxUiDepth (${maxUiDepth})`
              : `Evaluated node count (${liveTotalNodes}) exceeds maxNodesPerTree (${maxNodes})`;
        diagnostics.push(
          createReconcilerDiagnostic({
            errorCode: 'IUI-RC-BOUNDARY-005',
            category: 'SECURITY_OR_QUOTA_BOUNDARY',
            severity: 'error',
            recoveryAction: 'preserve_healthy_siblings',
            rawMessage: limitReason,
            sessionId: ctx.sessionId,
            messageId: output.messageId,
            compilerNodeId: rawChild.nodeId,
            programRevision: output.programRevision,
            runtimeRevision: output.runtimeRevision,
            sourceSpan: rawChild.sourceSpan,
          }),
        );
        rawChild = Object.freeze({
          ...rawChild,
          nodeKind: 'error',
          componentType: null,
          props: Object.freeze({}),
          events: Object.freeze({}),
          children: Object.freeze([]),
          executionEligibility: 'BLOCKED_INVALID',
        });
      }

      const keyCheck = validateAndNormalizeLocalKey(
        rawChild.localKey,
        rawChild.localKeyType,
        maxKeyLen,
      );

      let normalizedKey: NormalizedLocalKey;
      if (!keyCheck.valid) {
        diagnostics.push(
          createReconcilerDiagnostic({
            errorCode: 'IUI-RC-KEY-001',
            category: 'ILLEGAL_NODE_KEY',
            severity: 'error',
            recoveryAction: 'preserve_healthy_siblings',
            rawMessage: `Rejected illegal key on "${rawChild.nodeId}": ${keyCheck.reason}`,
            sessionId: ctx.sessionId,
            messageId: output.messageId,
            compilerNodeId: rawChild.nodeId,
            programRevision: output.programRevision,
            runtimeRevision: output.runtimeRevision,
            sourceSpan: rawChild.sourceSpan,
          }),
        );
        rawChild = Object.freeze({
          ...rawChild,
          nodeKind: 'error',
          componentType: null,
          localKey: null,
          props: Object.freeze({}),
          events: Object.freeze({}),
          children: Object.freeze([]),
          executionEligibility: 'BLOCKED_INVALID',
        });
        normalizedKey = Object.freeze({ kind: 'none', rawValue: null, encodedToken: null });
      } else {
        normalizedKey = keyCheck.key;
      }

      let duplicateOrdinal: number | null = null;
      let unkeyedOriginSlot = '';
      let isUnkeyedInteractiveShift = false;

      if (normalizedKey.kind !== 'none') {
        const seen = seenKeys.get(normalizedKey.encodedToken) ?? 0;
        seenKeys.set(normalizedKey.encodedToken, seen + 1);
        if (seen > 0) {
          duplicateOrdinal = seen;
          diagnostics.push(
            createReconcilerDiagnostic({
              errorCode: 'IUI-RC-DUP-KEY-002',
              category: 'DUPLICATE_SIBLING_KEY',
              severity: 'warning',
              recoveryAction: 'disambiguate_and_isolate_duplicate',
              rawMessage: `Duplicate sibling key "${String(normalizedKey.rawValue)}" (${normalizedKey.kind}) under parent "${parentScopedNodeId}"; disambiguated as #dup:${seen} to protect primary sibling`,
              sessionId: ctx.sessionId,
              messageId: output.messageId,
              compilerNodeId: rawChild.nodeId,
              programRevision: output.programRevision,
              runtimeRevision: output.runtimeRevision,
              sourceSpan: rawChild.sourceSpan,
            }),
          );
        }
      } else {
        const prefixBucket = rawChild.componentType ?? rawChild.nodeKind;
        const seqInBucket = unkeyedOrdinalByPrefix.get(prefixBucket) ?? 0;
        unkeyedOrdinalByPrefix.set(prefixBucket, seqInBucket + 1);
        unkeyedOriginSlot = `${prefixBucket}:${extractUnkeyedOriginSlot(rawChild, seqInBucket)}`;

        if (
          childCountChanged &&
          prevChildIds.length > 0 &&
          rawChild.componentType !== null &&
          INTERACTIVE_COMPONENT_TYPES.has(rawChild.componentType)
        ) {
          isUnkeyedInteractiveShift = true;
          diagnostics.push(
            createReconcilerDiagnostic({
              errorCode: 'IUI-RC-UNKEYED-003',
              category: 'UNKEYED_DYNAMIC_INTERACTIVE_NODE',
              severity: 'info',
              recoveryAction: 'conservative_transient_invalidation',
              rawMessage: `Unkeyed interactive <${rawChild.componentType}> under "${parentScopedNodeId}" experienced sibling count change; transient focus/input state conservatively invalidated because semantic identity requires an explicit key`,
              sessionId: ctx.sessionId,
              messageId: output.messageId,
              compilerNodeId: rawChild.nodeId,
              programRevision: output.programRevision,
              runtimeRevision: output.runtimeRevision,
              sourceSpan: rawChild.sourceSpan,
            }),
          );
        }
      }

      const scopedNodeId = buildScopedNodeId({
        parentScopedNodeId,
        nodeKind: rawChild.nodeKind,
        componentType: rawChild.componentType,
        normalizedKey,
        unkeyedOriginSlot,
        childIndexInParent: i,
        duplicateOrdinal,
        faultHooks: hooks,
      });

      const matchSlotToken = buildMatchSlotToken(
        normalizedKey,
        unkeyedOriginSlot,
        duplicateOrdinal,
        i,
        hooks,
      );

      out[i] = {
        rawNode: rawChild,
        normalizedKey,
        unkeyedOriginSlot,
        duplicateOrdinal,
        matchSlotToken,
        scopedNodeId,
        isUnkeyedInteractiveShift,
      };
    }

    return out;
  };

  const mountNewSubtree = (
    cand: PreparedChildCandidate,
    parentScopedNodeId: ScopedNodeId | null,
    uiDepth: number,
  ): {
    readonly entry: NodeEntry;
    readonly snapshot: SerializedUiNodeSnapshot;
  } => {
    const mountedGeneration = ctx.allocateGeneration();
    const rendererInstanceId: RendererInstanceId = createRendererInstanceId(
      ctx.sessionId,
      mountedGeneration,
      ctx.allocateInstanceSeq(),
    );

    const childUiDepth = cand.rawNode.nodeKind === 'fragment' ? uiDepth : uiDepth + 1;
    const preparedGrandchildren = prepareChildren(
      cand.scopedNodeId,
      EMPTY_SCOPED_IDS,
      cand.rawNode.children,
      childUiDepth,
    );

    const childIds: ScopedNodeId[] = [];
    const childSnaps: SerializedUiNodeSnapshot[] = [];
    for (let i = 0; i < preparedGrandchildren.length; i += 1) {
      const mountedChild = mountNewSubtree(preparedGrandchildren[i], cand.scopedNodeId, childUiDepth);
      childIds.push(mountedChild.entry.scopedNodeId);
      childSnaps.push(mountedChild.snapshot);
    }

    const propRes = ctx.arbiter.resolveNodeProps({
      scopedNodeId: cand.scopedNodeId,
      rendererInstanceId,
      mountedGeneration,
      incomingProps: cand.rawNode.props,
      runtimeRevision: output.runtimeRevision,
      isUnkeyedStructuralShift: false,
      faultHooks: hooks,
    });

    const entry: NodeEntry = Object.freeze({
      scopedNodeId: cand.scopedNodeId,
      compilerNodeId: cand.rawNode.nodeId,
      rendererInstanceId,
      parentScopedNodeId,
      parentScopePath: cand.rawNode.parentScopePath,
      blockId: cand.rawNode.blockId,
      scopeId: cand.rawNode.scopeId,
      localKey: cand.normalizedKey,
      unkeyedOriginSlot: cand.unkeyedOriginSlot,
      duplicateOrdinal: cand.duplicateOrdinal,
      nodeKind: cand.rawNode.nodeKind,
      componentType: cand.rawNode.componentType,
      childOrder: childIds,
      props: propRes.effectiveProps,
      textContent: cand.rawNode.textContent,
      events: cand.rawNode.events,
      propFingerprint: computePropFingerprint(propRes.effectiveProps),
      eventBindingFingerprint: computeEventBindingFingerprint(cand.rawNode.events),
      completionStatus: cand.rawNode.completionStatus,
      syntheticAutoClosed: cand.rawNode.syntheticAutoClosed,
      executionEligibility: cand.rawNode.executionEligibility,
      ...(cand.rawNode.sourceSpan ? { sourceSpan: cand.rawNode.sourceSpan } : {}),
      ...(cand.rawNode.openingTagSpan ? { openingTagSpan: cand.rawNode.openingTagSpan } : {}),
      ...(cand.rawNode.isolatedDiagnostic ? { isolatedDiagnostic: cand.rawNode.isolatedDiagnostic } : {}),
      lifecycle: 'MOUNTED',
      mountedGeneration,
      revision: targetRevision,
      interactionMetadata: propRes.metadata,
      lastEvaluatedNodeRef: cand.rawNode,
    });

    ctx.index.upsertEntry(entry, output.runtimeRevision, hooks);

    const snapshot: SerializedUiNodeSnapshot = Object.freeze({
      scopedNodeId: entry.scopedNodeId,
      compilerNodeId: entry.compilerNodeId,
      rendererInstanceId: entry.rendererInstanceId,
      mountedGeneration: entry.mountedGeneration,
      parentScopedNodeId,
      blockId: entry.blockId,
      scopeId: entry.scopeId,
      nodeKind: entry.nodeKind,
      componentType: entry.componentType,
      localKey: serializeLocalKey(entry.localKey),
      props: entry.props,
      ...(entry.textContent !== undefined ? { textContent: entry.textContent } : {}),
      events: entry.events,
      children: childSnaps,
      completionStatus: entry.completionStatus,
      syntheticAutoClosed: entry.syntheticAutoClosed,
      executionEligibility: entry.executionEligibility,
      ...(entry.isolatedDiagnostic ? { isolatedDiagnostic: entry.isolatedDiagnostic } : {}),
    });

    return { entry, snapshot };
  };

  const updateRetainedNodeInPlace = (
    prevEntry: NodeEntry,
    cand: PreparedChildCandidate,
    uiDepth: number,
  ): NodeEntry => {
    // O(1) immutable reference-equality subtree short-circuit when runtime reused cached subtree object
    if (
      ctx.index.getLastEvaluatedNodeRef(prevEntry.scopedNodeId) === cand.rawNode &&
      !cand.isUnkeyedInteractiveShift &&
      !subtreeNeedsRollbackResync(prevEntry.scopedNodeId, ctx.index, ctx.arbiter)
    ) {
      metricsAcc.subtreesSkippedByRef += 1;
      return prevEntry;
    }

    const activeScopedId = prevEntry.scopedNodeId;
    const rendererInstanceId = prevEntry.rendererInstanceId;
    const mountedGeneration = prevEntry.mountedGeneration;

    // 1. Resolve Tier A/B/C/D props & diff added/changed/removed props
    const propRes = ctx.arbiter.resolveNodeProps({
      scopedNodeId: activeScopedId,
      rendererInstanceId,
      mountedGeneration,
      incomingProps: cand.rawNode.props,
      runtimeRevision: output.runtimeRevision,
      isUnkeyedStructuralShift: cand.isUnkeyedInteractiveShift,
      faultHooks: hooks,
    });

    const nextProps = propRes.effectiveProps;
    const prevProps = prevEntry.props;
    const forcedSet =
      propRes.forcedResyncPropNames.length > 0 ? new Set(propRes.forcedResyncPropNames) : null;

    const changedProps: Record<string, JsonValue> = {};
    let changedPropCount = 0;
    const removedPropNames: string[] = [];

    if (prevProps !== nextProps || forcedSet !== null) {
      for (const k of Object.keys(nextProps)) {
        if (
          (forcedSet !== null && forcedSet.has(k)) ||
          !Object.prototype.hasOwnProperty.call(prevProps, k) ||
          !deepJsonEqual(prevProps[k], nextProps[k])
        ) {
          changedProps[k] = nextProps[k];
          changedPropCount += 1;
        }
      }

      if (!hooks.ignorePropRemoval) {
        for (const oldKey of Object.keys(prevProps)) {
          if (!Object.prototype.hasOwnProperty.call(nextProps, oldKey)) {
            removedPropNames.push(oldKey);
          }
        }
      }
    }

    if (changedPropCount > 0) {
      operations.push(
        Object.freeze({
          op: 'UPDATE_PROPS',
          scopedNodeId: activeScopedId,
          rendererInstanceId,
          props: Object.freeze(changedProps),
          interactionHints: Object.freeze({
            shieldedProps: propRes.shieldedPropNames,
            preserveFocus: propRes.metadata.focused && !hooks.clearFocusOnUpdate,
            preserveSelection:
              propRes.metadata.selectionStart !== null && !hooks.clearSelectionOnUpdate,
            preserveComposition: propRes.metadata.isComposing && !hooks.ignoreImeComposition,
            preservePointerCapture: propRes.metadata.isPointerDragging,
          }),
        }),
      );
      metricsAcc.propUpdateCount += 1;
    }

    if (removedPropNames.length > 0) {
      operations.push(
        Object.freeze({
          op: 'REMOVE_PROPS',
          scopedNodeId: activeScopedId,
          rendererInstanceId,
          propNames: Object.freeze(removedPropNames),
        }),
      );
      metricsAcc.propRemoveCount += 1;
    }

    // 2. Text / Markdown content diff
    if (
      !hooks.ignoreTextChange &&
      cand.rawNode.textContent !== undefined &&
      cand.rawNode.textContent !== prevEntry.textContent
    ) {
      operations.push(
        Object.freeze({
          op: 'UPDATE_TEXT',
          scopedNodeId: activeScopedId,
          rendererInstanceId,
          textContent: cand.rawNode.textContent,
        }),
      );
      metricsAcc.textUpdateCount += 1;
    }

    // 3. Event bindings diff (additions, handler rebinds, readiness changes, removals)
    let eventsChanged = false;
    if (!hooks.ignoreEventBindingChange) {
      const prevEvents = prevEntry.events;
      const nextEvents = cand.rawNode.events;
      const nextEvKeys = Object.keys(nextEvents);
      const prevEvKeys = Object.keys(prevEvents);

      if (nextEvKeys.length > 0 || prevEvKeys.length > 0) {
        const updatedEvents: Record<string, EvaluatedEventBindingRef> = {};
        let updatedEventCount = 0;

        for (let ei = 0; ei < nextEvKeys.length; ei += 1) {
          const evName = nextEvKeys[ei];
          const nextEv = nextEvents[evName];
          const prevEv = prevEvents[evName];
          if (!prevEv || !isSameEventBinding(prevEv, nextEv)) {
            updatedEvents[evName] = nextEv;
            updatedEventCount += 1;
          }
        }

        const removedEventNames: string[] = [];
        const revokedEventIds: string[] = [];
        for (let ei = 0; ei < prevEvKeys.length; ei += 1) {
          const oldEvName = prevEvKeys[ei];
          if (!Object.prototype.hasOwnProperty.call(nextEvents, oldEvName)) {
            removedEventNames.push(oldEvName);
            revokedEventIds.push(prevEvents[oldEvName].eventId);
          } else if (prevEvents[oldEvName].eventId !== nextEvents[oldEvName].eventId) {
            revokedEventIds.push(prevEvents[oldEvName].eventId);
          }
        }

        if (removedEventNames.length > 0 && !hooks.skipOldEventCleanup) {
          eventsChanged = true;
          operations.push(
            Object.freeze({
              op: 'REMOVE_EVENTS',
              scopedNodeId: activeScopedId,
              rendererInstanceId,
              eventNames: Object.freeze(removedEventNames),
              revokedEventIds: Object.freeze(revokedEventIds),
            }),
          );
          metricsAcc.eventRemoveCount += 1;
        }

        if (updatedEventCount > 0) {
          eventsChanged = true;
          operations.push(
            Object.freeze({
              op: 'UPDATE_EVENTS',
              scopedNodeId: activeScopedId,
              rendererInstanceId,
              mountedGeneration,
              events: Object.freeze(updatedEvents),
            }),
          );
          metricsAcc.eventUpdateCount += 1;
        }
      }
    }

    // 4. Streaming auto-close -> committed completion / isolation transition (0 remount!)
    const prevDiagCode = prevEntry.isolatedDiagnostic?.errorCode;
    const nextDiagCode = cand.rawNode.isolatedDiagnostic?.errorCode;
    if (
      prevEntry.completionStatus !== cand.rawNode.completionStatus ||
      prevEntry.syntheticAutoClosed !== cand.rawNode.syntheticAutoClosed ||
      prevEntry.executionEligibility !== cand.rawNode.executionEligibility ||
      prevDiagCode !== nextDiagCode
    ) {
      operations.push(
        Object.freeze({
          op: 'TRANSITION_COMPLETION',
          scopedNodeId: activeScopedId,
          rendererInstanceId,
          completionStatus: cand.rawNode.completionStatus,
          syntheticAutoClosed: cand.rawNode.syntheticAutoClosed,
          executionEligibility: cand.rawNode.executionEligibility,
          ...(cand.rawNode.isolatedDiagnostic
            ? { isolatedDiagnostic: cand.rawNode.isolatedDiagnostic }
            : {}),
        }),
      );
      metricsAcc.completionTransitionCount += 1;
    }

    // 5. Reconcile children recursively
    const childUiDepth = cand.rawNode.nodeKind === 'fragment' ? uiDepth : uiDepth + 1;
    const nextChildIds = reconcileSiblingList(
      activeScopedId,
      prevEntry.childOrder,
      cand.rawNode.children,
      childUiDepth,
      false,
    );

    const nextPropFp =
      changedPropCount === 0 && removedPropNames.length === 0
        ? prevEntry.propFingerprint
        : computePropFingerprint(nextProps);
    const nextEvFp = !eventsChanged
      ? prevEntry.eventBindingFingerprint
      : computeEventBindingFingerprint(
          hooks.ignoreEventBindingChange ? prevEntry.events : cand.rawNode.events,
        );

    // Preserve previous NodeEntry identity if literally nothing changed
    const childrenIdentical =
      nextChildIds.length === prevEntry.childOrder.length &&
      nextChildIds.every((cid, idx) => cid === prevEntry.childOrder[idx]);

    const effectiveText = hooks.ignoreTextChange ? prevEntry.textContent : cand.rawNode.textContent;
    if (
      changedPropCount === 0 &&
      removedPropNames.length === 0 &&
      !eventsChanged &&
      childrenIdentical &&
      effectiveText === prevEntry.textContent &&
      prevEntry.completionStatus === cand.rawNode.completionStatus &&
      prevEntry.syntheticAutoClosed === cand.rawNode.syntheticAutoClosed &&
      prevEntry.executionEligibility === cand.rawNode.executionEligibility &&
      prevDiagCode === nextDiagCode &&
      !hooks.forceReuseIncompatibleType &&
      prevEntry.compilerNodeId === cand.rawNode.nodeId &&
      prevEntry.parentScopePath === cand.rawNode.parentScopePath &&
      prevEntry.interactionMetadata === propRes.metadata
    ) {
      return ctx.index.refreshRetainedUnchangedEntry(prevEntry, cand.rawNode);
    }

    const updatedEntry: NodeEntry = Object.freeze({
      scopedNodeId: activeScopedId,
      compilerNodeId: cand.rawNode.nodeId,
      rendererInstanceId,
      parentScopedNodeId: prevEntry.parentScopedNodeId,
      parentScopePath: cand.rawNode.parentScopePath,
      blockId: cand.rawNode.blockId,
      scopeId: cand.rawNode.scopeId,
      localKey: cand.normalizedKey,
      unkeyedOriginSlot: cand.unkeyedOriginSlot,
      duplicateOrdinal: cand.duplicateOrdinal,
      nodeKind: hooks.forceReuseIncompatibleType ? prevEntry.nodeKind : cand.rawNode.nodeKind,
      componentType: hooks.forceReuseIncompatibleType
        ? prevEntry.componentType
        : cand.rawNode.componentType,
      childOrder: childrenIdentical ? prevEntry.childOrder : nextChildIds,
      props: nextProps,
      textContent: hooks.ignoreTextChange ? prevEntry.textContent : cand.rawNode.textContent,
      events: hooks.ignoreEventBindingChange ? prevEntry.events : cand.rawNode.events,
      propFingerprint: nextPropFp,
      eventBindingFingerprint: nextEvFp,
      completionStatus: cand.rawNode.completionStatus,
      syntheticAutoClosed: cand.rawNode.syntheticAutoClosed,
      executionEligibility: cand.rawNode.executionEligibility,
      ...(cand.rawNode.sourceSpan ? { sourceSpan: cand.rawNode.sourceSpan } : {}),
      ...(cand.rawNode.openingTagSpan ? { openingTagSpan: cand.rawNode.openingTagSpan } : {}),
      ...(cand.rawNode.isolatedDiagnostic
        ? { isolatedDiagnostic: cand.rawNode.isolatedDiagnostic }
        : {}),
      lifecycle: 'MOUNTED',
      mountedGeneration,
      revision:
        changedPropCount > 0 ||
        removedPropNames.length > 0 ||
        !childrenIdentical ||
        cand.rawNode.textContent !== prevEntry.textContent
          ? targetRevision
          : prevEntry.revision,
      interactionMetadata: propRes.metadata,
      lastEvaluatedNodeRef: cand.rawNode,
    });

    ctx.index.upsertEntry(updatedEntry, output.runtimeRevision, hooks);
    return updatedEntry;
  };

  const reconcileSiblingList = (
    parentScopedNodeId: ScopedNodeId,
    oldChildIds: readonly ScopedNodeId[],
    nextRawChildren: readonly EvaluatedUiNode[],
    uiDepth: number,
    isInitialEmptyRootMount: boolean,
  ): readonly ScopedNodeId[] => {
    if (oldChildIds.length === 0 && nextRawChildren.length === 0) {
      return oldChildIds;
    }
    const cands = prepareChildren(parentScopedNodeId, oldChildIds, nextRawChildren, uiDepth);
    const oldLen = oldChildIds.length;
    const newLen = cands.length;

    if (isInitialEmptyRootMount && oldLen === 0) {
      const mountedRoots: ScopedNodeId[] = new Array(newLen);
      for (let i = 0; i < newLen; i += 1) {
        const mounted = mountNewSubtree(cands[i], null, uiDepth);
        operations.push(
          Object.freeze({
            op: 'MOUNT_NODE',
            rootIndex: i,
            node: mounted.snapshot,
          }),
        );
        metricsAcc.mountCount += 1;
        mountedRoots[i] = mounted.entry.scopedNodeId;
      }
      return mountedRoots;
    }

    const oldEntries: Array<{
      readonly entry: NodeEntry;
      readonly matchSlotToken: string;
    }> = new Array(oldLen);

    for (let i = 0; i < oldLen; i += 1) {
      const e = ctx.index.get(oldChildIds[i]);
      if (!e) {
        throw new Error(`Corrupted ReconcilerNodeIndex: missing child "${oldChildIds[i]}"`);
      }
      oldEntries[i] = {
        entry: e,
        matchSlotToken: buildMatchSlotToken(
          e.localKey,
          e.unkeyedOriginSlot,
          e.duplicateOrdinal,
          i,
          hooks,
        ),
      };
    }

    // Mutant M07 ONLY: destroy and remount all siblings whenever order changes
    if (hooks.remountAllOnReorder && oldLen > 1 && newLen > 1) {
      const oldTokens = oldEntries.map((o) => o.matchSlotToken).join('|');
      const newTokens = cands.map((c) => c.matchSlotToken).join('|');
      if (oldTokens !== newTokens) {
        for (let i = 0; i < oldLen; i += 1) {
          const oldE = oldEntries[i].entry;
          const rem = ctx.index.removeSubtree(
            oldE.scopedNodeId,
            output.runtimeRevision,
            ctx.arbiter,
            hooks,
          );
          operations.push(
            Object.freeze({
              op: 'REMOVE_NODE',
              parentScopedNodeId,
              scopedNodeId: oldE.scopedNodeId,
              rendererInstanceId: oldE.rendererInstanceId,
              disposedRendererInstanceIds: rem.disposedRendererInstanceIds,
              revokedEventIds: rem.revokedEventIds,
            }),
          );
          metricsAcc.removeCount += 1;
        }
        const remountedIds: ScopedNodeId[] = new Array(newLen);
        const logicalParent = parentScopedNodeId === ROOT_SCOPED_PARENT_ID ? null : parentScopedNodeId;
        for (let i = 0; i < newLen; i += 1) {
          const mounted = mountNewSubtree(cands[i], logicalParent, uiDepth);
          operations.push(
            Object.freeze({
              op: 'INSERT_NODE',
              parentScopedNodeId,
              index: i,
              anchorScopedNodeId: null,
              node: mounted.snapshot,
            }),
          );
          metricsAcc.insertCount += 1;
          remountedIds[i] = mounted.entry.scopedNodeId;
        }
        return remountedIds;
      }
    }

    const finalChildIds: ScopedNodeId[] = new Array(newLen);
    const logicalParentForEntry =
      parentScopedNodeId === ROOT_SCOPED_PARENT_ID ? null : parentScopedNodeId;

    // 1. Common Prefix Scan
    let head = 0;
    let prefixRetained = 0;
    while (
      head < oldLen &&
      head < newLen &&
      oldEntries[head].matchSlotToken === cands[head].matchSlotToken
    ) {
      const oldE = oldEntries[head].entry;
      const cand = cands[head];
      if (
        isCompatibleNodeType(
          oldE.nodeKind,
          oldE.componentType,
          cand.rawNode.nodeKind,
          cand.rawNode.componentType,
          hooks,
        )
      ) {
        const updated = updateRetainedNodeInPlace(oldE, cand, uiDepth);
        finalChildIds[head] = updated.scopedNodeId;
        prefixRetained += 1;
      } else {
        const rem = ctx.index.removeSubtree(
          oldE.scopedNodeId,
          output.runtimeRevision,
          ctx.arbiter,
          hooks,
        );
        const mounted = mountNewSubtree(cand, logicalParentForEntry, uiDepth);
        operations.push(
          Object.freeze({
            op: 'REPLACE_NODE',
            parentScopedNodeId,
            index: head,
            oldScopedNodeId: oldE.scopedNodeId,
            oldRendererInstanceId: oldE.rendererInstanceId,
            disposedRendererInstanceIds: rem.disposedRendererInstanceIds,
            revokedEventIds: rem.revokedEventIds,
            newNode: mounted.snapshot,
          }),
        );
        metricsAcc.replaceCount += 1;
        finalChildIds[head] = mounted.entry.scopedNodeId;
      }
      head += 1;
    }

    // 2. Common Suffix Scan (compatible retained tail nodes form fixed right-hand anchors)
    let oldEnd = oldLen - 1;
    let newEnd = newLen - 1;
    let suffixRetained = 0;
    while (
      oldEnd >= head &&
      newEnd >= head &&
      oldEntries[oldEnd].matchSlotToken === cands[newEnd].matchSlotToken &&
      isCompatibleNodeType(
        oldEntries[oldEnd].entry.nodeKind,
        oldEntries[oldEnd].entry.componentType,
        cands[newEnd].rawNode.nodeKind,
        cands[newEnd].rawNode.componentType,
        hooks,
      )
    ) {
      const updated = updateRetainedNodeInPlace(oldEntries[oldEnd].entry, cands[newEnd], uiDepth);
      finalChildIds[newEnd] = updated.scopedNodeId;
      suffixRetained += 1;
      oldEnd -= 1;
      newEnd -= 1;
    }

    // 3. Fast Path A: Pure Insertion
    if (head > oldEnd && head <= newEnd) {
      const anchorId = newEnd + 1 < newLen ? finalChildIds[newEnd + 1] : null;
      for (let j = head; j <= newEnd; j += 1) {
        const mounted = mountNewSubtree(cands[j], logicalParentForEntry, uiDepth);
        operations.push(
          Object.freeze({
            op: 'INSERT_NODE',
            parentScopedNodeId,
            index: j,
            anchorScopedNodeId: anchorId,
            node: mounted.snapshot,
          }),
        );
        metricsAcc.insertCount += 1;
        finalChildIds[j] = mounted.entry.scopedNodeId;
      }
      return finalChildIds;
    }

    // 4. Fast Path B: Pure Removal
    if (head > newEnd && head <= oldEnd) {
      if (!hooks.ignoreNodeDeletion) {
        for (let j = head; j <= oldEnd; j += 1) {
          const oldE = oldEntries[j].entry;
          const rem = ctx.index.removeSubtree(
            oldE.scopedNodeId,
            output.runtimeRevision,
            ctx.arbiter,
            hooks,
          );
          operations.push(
            Object.freeze({
              op: 'REMOVE_NODE',
              parentScopedNodeId,
              scopedNodeId: oldE.scopedNodeId,
              rendererInstanceId: oldE.rendererInstanceId,
              disposedRendererInstanceIds: rem.disposedRendererInstanceIds,
              revokedEventIds: rem.revokedEventIds,
            }),
          );
          metricsAcc.removeCount += 1;
        }
      } else {
        // Mutant M09: leave deleted child IDs alive in order
        const retainedWithDeleted = [
          ...finalChildIds.slice(0, head),
          ...oldEntries.slice(head, oldEnd + 1).map((o) => o.entry.scopedNodeId),
          ...finalChildIds.slice(newEnd + 1),
        ];
        return retainedWithDeleted;
      }
      return finalChildIds;
    }

    // 5. General Middle Window: Key-to-Old-Index Map + LIS Minimal Move Resolution
    if (head <= oldEnd && head <= newEnd) {
      const midNewLen = newEnd - head + 1;
      const midOldLen = oldEnd - head + 1;

      // Single stationary incompatible replacement fast check (e.g. [A(Text)] -> [A(Badge)])
      if (
        midOldLen === 1 &&
        midNewLen === 1 &&
        oldEntries[head].matchSlotToken === cands[head].matchSlotToken &&
        !isCompatibleNodeType(
          oldEntries[head].entry.nodeKind,
          oldEntries[head].entry.componentType,
          cands[head].rawNode.nodeKind,
          cands[head].rawNode.componentType,
          hooks,
        )
      ) {
        const oldE = oldEntries[head].entry;
        const rem = ctx.index.removeSubtree(
          oldE.scopedNodeId,
          output.runtimeRevision,
          ctx.arbiter,
          hooks,
        );
        const mounted = mountNewSubtree(cands[head], logicalParentForEntry, uiDepth);
        operations.push(
          Object.freeze({
            op: 'REPLACE_NODE',
            parentScopedNodeId,
            index: head,
            oldScopedNodeId: oldE.scopedNodeId,
            oldRendererInstanceId: oldE.rendererInstanceId,
            disposedRendererInstanceIds: rem.disposedRendererInstanceIds,
            revokedEventIds: rem.revokedEventIds,
            newNode: mounted.snapshot,
          }),
        );
        metricsAcc.replaceCount += 1;
        finalChildIds[head] = mounted.entry.scopedNodeId;
        return finalChildIds;
      }

      const oldIndexByToken = new Map<string, number>();
      for (let oldIdx = head; oldIdx <= oldEnd; oldIdx += 1) {
        oldIndexByToken.set(oldEntries[oldIdx].matchSlotToken, oldIdx);
      }

      type MidPlanItem =
        | { readonly kind: 'RETAIN'; readonly oldIdx: number; readonly entry: NodeEntry }
        | { readonly kind: 'INSERT'; readonly cand: PreparedChildCandidate }
        | {
            readonly kind: 'REPLACE_STATIONARY';
            readonly oldEntry: NodeEntry;
            readonly cand: PreparedChildCandidate;
          };

      const midPlan: MidPlanItem[] = new Array(midNewLen);
      const consumedOldIndices = new Set<number>();
      const retainedMidPositions: number[] = [];
      const retainedOldIndices: number[] = [];
      let isStrictlyIncreasingOrder = true;
      let lastRetainedOldIdx = -1;

      for (let m = 0; m < midNewLen; m += 1) {
        const newIdx = head + m;
        const cand = cands[newIdx];
        const matchedOldIdx = oldIndexByToken.get(cand.matchSlotToken);

        if (matchedOldIdx !== undefined && !consumedOldIndices.has(matchedOldIdx)) {
          const oldE = oldEntries[matchedOldIdx].entry;
          if (
            isCompatibleNodeType(
              oldE.nodeKind,
              oldE.componentType,
              cand.rawNode.nodeKind,
              cand.rawNode.componentType,
              hooks,
            )
          ) {
            consumedOldIndices.add(matchedOldIdx);
            const updated = updateRetainedNodeInPlace(oldE, cand, uiDepth);
            midPlan[m] = { kind: 'RETAIN', oldIdx: matchedOldIdx, entry: updated };
            retainedMidPositions.push(m);
            retainedOldIndices.push(matchedOldIdx);
            if (matchedOldIdx < lastRetainedOldIdx) {
              isStrictlyIncreasingOrder = false;
            }
            lastRetainedOldIdx = matchedOldIdx;
            continue;
          }
          if (matchedOldIdx === newIdx && midOldLen === midNewLen) {
            consumedOldIndices.add(matchedOldIdx);
            midPlan[m] = { kind: 'REPLACE_STATIONARY', oldEntry: oldE, cand };
            continue;
          }
        }

        midPlan[m] = { kind: 'INSERT', cand };
      }

      // Remove unmatched old middle children first
      if (!hooks.ignoreNodeDeletion) {
        for (let oldIdx = head; oldIdx <= oldEnd; oldIdx += 1) {
          if (!consumedOldIndices.has(oldIdx)) {
            const oldE = oldEntries[oldIdx].entry;
            const rem = ctx.index.removeSubtree(
              oldE.scopedNodeId,
              output.runtimeRevision,
              ctx.arbiter,
              hooks,
            );
            operations.push(
              Object.freeze({
                op: 'REMOVE_NODE',
                parentScopedNodeId,
                scopedNodeId: oldE.scopedNodeId,
                rendererInstanceId: oldE.rendererInstanceId,
                disposedRendererInstanceIds: rem.disposedRendererInstanceIds,
                revokedEventIds: rem.revokedEventIds,
              }),
            );
            metricsAcc.removeCount += 1;
          }
        }
      }

      // Compute LIS stationary anchor set over retained compatible middle children
      let lisMidSet: Set<number>;
      let midLisLength: number;
      if (retainedOldIndices.length === 0) {
        lisMidSet = new Set();
        midLisLength = 0;
      } else if (isStrictlyIncreasingOrder) {
        lisMidSet = new Set(retainedMidPositions);
        midLisLength = retainedMidPositions.length;
      } else if (hooks.disableLisMinimalMoves) {
        lisMidSet = new Set();
        midLisLength = 0;
      } else {
        const lisPos = computeLongestIncreasingSubsequence(retainedOldIndices);
        midLisLength = lisPos.length;
        lisMidSet = new Set<number>();
        for (let i = 0; i < lisPos.length; i += 1) {
          lisMidSet.add(retainedMidPositions[lisPos[i]]);
        }
      }

      // Right-to-left application pass with exact right-sibling anchor
      let rightAnchorId: ScopedNodeId | null =
        newEnd + 1 < newLen ? finalChildIds[newEnd + 1] : null;
      let parentMoveCount = 0;

      for (let m = midNewLen - 1; m >= 0; m -= 1) {
        const targetIdx = head + m;
        const step = midPlan[m];

        if (step.kind === 'REPLACE_STATIONARY') {
          const rem = ctx.index.removeSubtree(
            step.oldEntry.scopedNodeId,
            output.runtimeRevision,
            ctx.arbiter,
            hooks,
          );
          const mounted = mountNewSubtree(step.cand, logicalParentForEntry, uiDepth);
          operations.push(
            Object.freeze({
              op: 'REPLACE_NODE',
              parentScopedNodeId,
              index: targetIdx,
              oldScopedNodeId: step.oldEntry.scopedNodeId,
              oldRendererInstanceId: step.oldEntry.rendererInstanceId,
              disposedRendererInstanceIds: rem.disposedRendererInstanceIds,
              revokedEventIds: rem.revokedEventIds,
              newNode: mounted.snapshot,
            }),
          );
          metricsAcc.replaceCount += 1;
          finalChildIds[targetIdx] = mounted.entry.scopedNodeId;
          rightAnchorId = mounted.entry.scopedNodeId;
        } else if (step.kind === 'INSERT') {
          const mounted = mountNewSubtree(step.cand, logicalParentForEntry, uiDepth);
          operations.push(
            Object.freeze({
              op: 'INSERT_NODE',
              parentScopedNodeId,
              index: targetIdx,
              anchorScopedNodeId: rightAnchorId,
              node: mounted.snapshot,
            }),
          );
          metricsAcc.insertCount += 1;
          finalChildIds[targetIdx] = mounted.entry.scopedNodeId;
          rightAnchorId = mounted.entry.scopedNodeId;
        } else {
          finalChildIds[targetIdx] = step.entry.scopedNodeId;
          if (!lisMidSet.has(m)) {
            operations.push({
              anchorScopedNodeId: rightAnchorId,
              fromIndex: step.oldIdx,
              op: 'MOVE_NODE',
              parentScopedNodeId,
              rendererInstanceId: step.entry.rendererInstanceId,
              scopedNodeId: step.entry.scopedNodeId,
              toIndex: targetIdx,
            });
            metricsAcc.moveCount += 1;
            parentMoveCount += 1;
          }
          rightAnchorId = step.entry.scopedNodeId;
        }
      }

      if (parentMoveCount > 0) {
        const totalRetained = prefixRetained + retainedOldIndices.length + suffixRetained;
        const totalLis = prefixRetained + midLisLength + suffixRetained;
        operations.push({
          op: 'REORDER_CHILDREN',
          parentScopedNodeId,
          nextChildOrder: [...finalChildIds],
          retainedCount: totalRetained,
          lisLength: totalLis,
          moveCount: parentMoveCount,
        });
        metricsAcc.reorderGroupCount += 1;
      }
    }

    return finalChildIds;
  };

  const isInitialRootMount = ctx.index.rootScopedNodeIds.length === 0 && ctx.index.size === 0;
  const nextRootOrder = reconcileSiblingList(
    ROOT_SCOPED_PARENT_ID,
    ctx.index.rootScopedNodeIds,
    output.evaluatedNodes,
    1,
    isInitialRootMount,
  );
  ctx.index.setRootOrder(nextRootOrder);

  return finalizeBatch();
}
