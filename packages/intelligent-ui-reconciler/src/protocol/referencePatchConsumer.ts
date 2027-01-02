/**
 * Independent Transactional Reference Patch Consumer for `iui-ui-patch/1.0` (Phase 04 Section 7).
 *
 * Strictly decoupled from `reconcileTree.ts`, `lis.ts`, and `nodeIndex.ts`: NEVER calls the
 * production Reconciler to compute expected state. Applies incoming `UiPatchBatch` operations
 * onto an independent logical UI tree to prove:
 *
 *   ReferenceApply(oldTree, patchBatch) === expectedNewTree
 *
 * Capabilities:
 *   1. Duplicate batch detection (`IGNORED_DUPLICATE_BATCH`).
 *   2. Stale / conflicting revision detection (`REJECTED_STALE_BATCH`).
 *   3. Missing predecessor gap detection (`REJECTED_REVISION_GAP_NEEDS_SNAPSHOT`).
 *   4. Cross-session & cross-`StateIdentity` rejection (`REJECTED_IDENTITY_MISMATCH`).
 *   5. All-or-nothing atomic commit: stages mutations on a deep working clone; any mid-batch
 *      operation failure rolls back 100% of partial mutations (`ROLLED_BACK_ATOMIC`) and marks
 *      `needsSnapshotResync = true` until a `FULL_SNAPSHOT_RECOVERY` batch resynchronizes state.
 *
 * Attribution: [PROJECT_DECISION] + [ENGINEERING_INFERENCE].
 */

import { isSameStateIdentity, type StateIdentity } from '@campus-shopping/intelligent-ui-compiler';
import type {
  EvaluatedEventBindingRef,
  JsonValue,
  RuntimeDiagnostic,
} from '@campus-shopping/intelligent-ui-runtime';

import {
  ROOT_SCOPED_PARENT_ID,
  type RendererInstanceId,
  type ScopedNodeId,
} from '../identity/scopedIdentity.js';
import type { ReconcilerFaultInjectionHooks } from '../testing/mutationHooks.js';
import {
  type SerializedLocalKey,
  type SerializedLogicalUiTreeSnapshot,
  type SerializedUiNodeSnapshot,
  type UiPatchBatch,
  type UiPatchOperation,
} from './uiPatchProtocol.js';
import {
  DEFAULT_UI_PATCH_BOUNDARY_LIMITS,
  validateUiPatchBatch,
  type UiPatchBoundaryLimits,
} from './uiPatchValidator.js';

export interface ConsumerLogicalNode {
  scopedNodeId: ScopedNodeId;
  compilerNodeId: string;
  rendererInstanceId: RendererInstanceId;
  mountedGeneration: number;
  parentScopedNodeId: ScopedNodeId | null;
  blockId: string | null;
  scopeId: string;
  nodeKind: SerializedUiNodeSnapshot['nodeKind'];
  componentType: string | null;
  localKey: SerializedLocalKey;
  props: Record<string, JsonValue>;
  textContent?: string;
  events: Record<string, EvaluatedEventBindingRef>;
  children: ConsumerLogicalNode[];
  completionStatus: SerializedUiNodeSnapshot['completionStatus'];
  syntheticAutoClosed: boolean;
  executionEligibility: SerializedUiNodeSnapshot['executionEligibility'];
  isolatedDiagnostic?: RuntimeDiagnostic;
}

export type PatchApplyStatus =
  | 'APPLIED'
  | 'APPLIED_SNAPSHOT_RECOVERY'
  | 'IGNORED_DUPLICATE_BATCH'
  | 'REJECTED_STALE_BATCH'
  | 'REJECTED_REVISION_GAP_NEEDS_SNAPSHOT'
  | 'REJECTED_IDENTITY_MISMATCH'
  | 'REJECTED_INVALID_PROTOCOL'
  | 'ROLLED_BACK_ATOMIC';

export interface PatchApplyReceipt {
  readonly status: PatchApplyStatus;
  readonly currentRevision: number;
  readonly appliedOperationsCount: number;
  readonly needsSnapshotResync: boolean;
  readonly reason?: string;
}

interface WorkingTreeState {
  roots: ConsumerLogicalNode[];
  byId: Map<ScopedNodeId, ConsumerLogicalNode>;
  disposed: boolean;
}

function deepCloneJsonRecord<T>(obj: T): T {
  return JSON.parse(JSON.stringify(obj)) as T;
}

function cloneSnapshotToConsumerNode(
  snap: SerializedUiNodeSnapshot,
  byId: Map<ScopedNodeId, ConsumerLogicalNode>,
): ConsumerLogicalNode {
  if (byId.has(snap.scopedNodeId)) {
    throw new Error(`Duplicate ScopedNodeId "${snap.scopedNodeId}" detected while mounting snapshot`);
  }
  const node: ConsumerLogicalNode = {
    scopedNodeId: snap.scopedNodeId,
    compilerNodeId: snap.compilerNodeId,
    rendererInstanceId: snap.rendererInstanceId,
    mountedGeneration: snap.mountedGeneration,
    parentScopedNodeId: snap.parentScopedNodeId,
    blockId: snap.blockId,
    scopeId: snap.scopeId,
    nodeKind: snap.nodeKind,
    componentType: snap.componentType,
    localKey: deepCloneJsonRecord(snap.localKey),
    props: deepCloneJsonRecord(snap.props) as Record<string, JsonValue>,
    ...(snap.textContent !== undefined ? { textContent: snap.textContent } : {}),
    events: deepCloneJsonRecord(snap.events) as Record<string, EvaluatedEventBindingRef>,
    children: [],
    completionStatus: snap.completionStatus,
    syntheticAutoClosed: snap.syntheticAutoClosed,
    executionEligibility: snap.executionEligibility,
    ...(snap.isolatedDiagnostic
      ? { isolatedDiagnostic: deepCloneJsonRecord(snap.isolatedDiagnostic) }
      : {}),
  };
  byId.set(node.scopedNodeId, node);
  node.children = snap.children.map((ch) => cloneSnapshotToConsumerNode(ch, byId));
  return node;
}

function cloneWorkingNode(
  src: ConsumerLogicalNode,
  byId: Map<ScopedNodeId, ConsumerLogicalNode>,
): ConsumerLogicalNode {
  const copy: ConsumerLogicalNode = {
    scopedNodeId: src.scopedNodeId,
    compilerNodeId: src.compilerNodeId,
    rendererInstanceId: src.rendererInstanceId,
    mountedGeneration: src.mountedGeneration,
    parentScopedNodeId: src.parentScopedNodeId,
    blockId: src.blockId,
    scopeId: src.scopeId,
    nodeKind: src.nodeKind,
    componentType: src.componentType,
    localKey: { ...src.localKey },
    props: deepCloneJsonRecord(src.props),
    ...(src.textContent !== undefined ? { textContent: src.textContent } : {}),
    events: deepCloneJsonRecord(src.events),
    children: [],
    completionStatus: src.completionStatus,
    syntheticAutoClosed: src.syntheticAutoClosed,
    executionEligibility: src.executionEligibility,
    ...(src.isolatedDiagnostic
      ? { isolatedDiagnostic: deepCloneJsonRecord(src.isolatedDiagnostic) }
      : {}),
  };
  byId.set(copy.scopedNodeId, copy);
  copy.children = src.children.map((ch) => cloneWorkingNode(ch, byId));
  return copy;
}

function deleteSubtreeFromMap(
  node: ConsumerLogicalNode,
  byId: Map<ScopedNodeId, ConsumerLogicalNode>,
): void {
  for (const ch of node.children) {
    deleteSubtreeFromMap(ch, byId);
  }
  byId.delete(node.scopedNodeId);
}

function exportConsumerNodeToSnapshot(node: ConsumerLogicalNode): SerializedUiNodeSnapshot {
  return Object.freeze({
    scopedNodeId: node.scopedNodeId,
    compilerNodeId: node.compilerNodeId,
    rendererInstanceId: node.rendererInstanceId,
    mountedGeneration: node.mountedGeneration,
    parentScopedNodeId: node.parentScopedNodeId,
    blockId: node.blockId,
    scopeId: node.scopeId,
    nodeKind: node.nodeKind,
    componentType: node.componentType,
    localKey: Object.freeze({ ...node.localKey }),
    props: Object.freeze(deepCloneJsonRecord(node.props)),
    ...(node.textContent !== undefined ? { textContent: node.textContent } : {}),
    events: Object.freeze(deepCloneJsonRecord(node.events)),
    children: Object.freeze(node.children.map((ch) => exportConsumerNodeToSnapshot(ch))),
    completionStatus: node.completionStatus,
    syntheticAutoClosed: node.syntheticAutoClosed,
    executionEligibility: node.executionEligibility,
    ...(node.isolatedDiagnostic
      ? { isolatedDiagnostic: Object.freeze(deepCloneJsonRecord(node.isolatedDiagnostic)) }
      : {}),
  });
}

export interface ReferencePatchConsumerOptions {
  readonly sessionId: string;
  readonly stateIdentity: StateIdentity;
  readonly limits?: UiPatchBoundaryLimits;
  readonly faultHooks?: ReconcilerFaultInjectionHooks;
  /** Optional native renderer failure simulation hook at a specific 0-based operation index. */
  readonly failAtOperationIndex?: number;
}

export class ReferencePatchConsumer {
  private readonly sessionId: string;
  private readonly stateIdentity: StateIdentity;
  private readonly limits: UiPatchBoundaryLimits;
  private readonly faultHooks?: ReconcilerFaultInjectionHooks;
  private failAtOperationIndex: number | undefined;

  private currentRevision = 0;
  private committedState: WorkingTreeState = {
    roots: [],
    byId: new Map(),
    disposed: false,
  };
  private readonly appliedBatchHashesByTargetRev = new Map<number, string>();
  private readonly appliedBatchIds = new Set<string>();
  private needsSnapshotResync = false;

  constructor(options: ReferencePatchConsumerOptions) {
    this.sessionId = options.sessionId;
    this.stateIdentity = options.stateIdentity;
    this.limits = options.limits ?? DEFAULT_UI_PATCH_BOUNDARY_LIMITS;
    this.faultHooks = options.faultHooks;
    this.failAtOperationIndex = options.failAtOperationIndex;
  }

  get revision(): number {
    return this.currentRevision;
  }

  get nodeCount(): number {
    return this.committedState.byId.size;
  }

  get isDisposed(): boolean {
    return this.committedState.disposed;
  }

  get requiresSnapshotResync(): boolean {
    return this.needsSnapshotResync;
  }

  setSimulatedFailureAtOperationIndex(opIndex: number | undefined): void {
    this.failAtOperationIndex = opIndex;
  }

  getNode(scopedNodeId: ScopedNodeId): SerializedUiNodeSnapshot | undefined {
    const n = this.committedState.byId.get(scopedNodeId);
    return n ? exportConsumerNodeToSnapshot(n) : undefined;
  }

  exportSnapshot(): SerializedLogicalUiTreeSnapshot {
    const roots = this.committedState.roots.map((r) => exportConsumerNodeToSnapshot(r));
    return Object.freeze({
      roots: Object.freeze(roots),
      totalNodeCount: this.committedState.byId.size,
    });
  }

  applyBatch(rawCandidate: unknown): PatchApplyReceipt {
    const validated = validateUiPatchBatch(rawCandidate, this.limits);
    if (!validated.valid) {
      return Object.freeze({
        status: 'REJECTED_INVALID_PROTOCOL',
        currentRevision: this.currentRevision,
        appliedOperationsCount: 0,
        needsSnapshotResync: this.needsSnapshotResync,
        reason: `${validated.path}: ${validated.reason}`,
      });
    }

    const batch: UiPatchBatch = validated.batch;

    // 1. Session & 5-tuple StateIdentity isolation check
    if (!this.faultHooks?.allowCrossSessionPatchApply) {
      if (
        batch.sessionId !== this.sessionId ||
        !isSameStateIdentity(batch.stateIdentity, this.stateIdentity)
      ) {
        return Object.freeze({
          status: 'REJECTED_IDENTITY_MISMATCH',
          currentRevision: this.currentRevision,
          appliedOperationsCount: 0,
          needsSnapshotResync: this.needsSnapshotResync,
          reason: `Cross-session or StateIdentity mismatch (expected session="${this.sessionId}", received "${batch.sessionId}")`,
        });
      }
    }

    // 2. Duplicate batch idempotence check
    if (!this.faultHooks?.allowDuplicatePatchApply) {
      if (
        this.appliedBatchIds.has(batch.patchBatchId) ||
        this.appliedBatchHashesByTargetRev.get(batch.targetRevision) === batch.batchHash
      ) {
        return Object.freeze({
          status: 'IGNORED_DUPLICATE_BATCH',
          currentRevision: this.currentRevision,
          appliedOperationsCount: 0,
          needsSnapshotResync: this.needsSnapshotResync,
        });
      }
    }

    // 3. Full Snapshot Recovery path (heals revision gaps or prior mid-batch native failure)
    if (batch.deliveryKind === 'FULL_SNAPSHOT_RECOVERY') {
      if (
        !this.faultHooks?.allowDuplicatePatchApply &&
        batch.targetRevision < this.currentRevision
      ) {
        return Object.freeze({
          status: 'REJECTED_STALE_BATCH',
          currentRevision: this.currentRevision,
          appliedOperationsCount: 0,
          needsSnapshotResync: this.needsSnapshotResync,
          reason: `Stale snapshot recovery targetRevision=${batch.targetRevision} < currentRevision=${this.currentRevision}`,
        });
      }
      try {
        const nextMap = new Map<ScopedNodeId, ConsumerLogicalNode>();
        const nextRoots = (batch.fullSnapshot?.roots ?? []).map((r) =>
          cloneSnapshotToConsumerNode(r, nextMap),
        );
        this.committedState = {
          roots: nextRoots,
          byId: nextMap,
          disposed: false,
        };
        this.currentRevision = batch.targetRevision;
        this.needsSnapshotResync = false;
        this.appliedBatchIds.add(batch.patchBatchId);
        this.appliedBatchHashesByTargetRev.set(batch.targetRevision, batch.batchHash);
        return Object.freeze({
          status: 'APPLIED_SNAPSHOT_RECOVERY',
          currentRevision: this.currentRevision,
          appliedOperationsCount: nextRoots.length,
          needsSnapshotResync: false,
        });
      } catch (err) {
        this.needsSnapshotResync = true;
        return Object.freeze({
          status: 'ROLLED_BACK_ATOMIC',
          currentRevision: this.currentRevision,
          appliedOperationsCount: 0,
          needsSnapshotResync: true,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // 4. Revision ordering & predecessor continuity checks
    if (!this.faultHooks?.skipBaseRevisionCheck) {
      if (batch.targetRevision <= this.currentRevision && !this.faultHooks?.allowDuplicatePatchApply) {
        return Object.freeze({
          status: 'REJECTED_STALE_BATCH',
          currentRevision: this.currentRevision,
          appliedOperationsCount: 0,
          needsSnapshotResync: this.needsSnapshotResync,
          reason: `Stale or conflicting targetRevision=${batch.targetRevision} (currentRevision=${this.currentRevision})`,
        });
      }
      if (batch.baseRevision > this.currentRevision || this.needsSnapshotResync) {
        this.needsSnapshotResync = true;
        return Object.freeze({
          status: 'REJECTED_REVISION_GAP_NEEDS_SNAPSHOT',
          currentRevision: this.currentRevision,
          appliedOperationsCount: 0,
          needsSnapshotResync: true,
          reason: `Missing predecessor revisions: consumer at ${this.currentRevision}, batch requires baseRevision=${batch.baseRevision}`,
        });
      }
      if (batch.baseRevision < this.currentRevision && !this.faultHooks?.allowDuplicatePatchApply) {
        return Object.freeze({
          status: 'REJECTED_STALE_BATCH',
          currentRevision: this.currentRevision,
          appliedOperationsCount: 0,
          needsSnapshotResync: this.needsSnapshotResync,
          reason: `Outdated baseRevision=${batch.baseRevision} < currentRevision=${this.currentRevision}`,
        });
      }
    }

    // 5. Stage operations on working tree (unless M17 partial-apply mutant directly mutates committedState)
    const working: WorkingTreeState = this.faultHooks?.partialApplyOnMidBatchFailure
      ? this.committedState
      : (() => {
          const clonedMap = new Map<ScopedNodeId, ConsumerLogicalNode>();
          const clonedRoots = this.committedState.roots.map((r) => cloneWorkingNode(r, clonedMap));
          return {
            roots: clonedRoots,
            byId: clonedMap,
            disposed: this.committedState.disposed,
          };
        })();

    try {
      for (let i = 0; i < batch.operations.length; i += 1) {
        if (this.failAtOperationIndex !== undefined && i === this.failAtOperationIndex) {
          throw new Error(`Simulated mid-batch native apply failure at operation index ${i}`);
        }
        this.applySingleOperation(working, batch.operations[i]);
      }
    } catch (err) {
      if (!this.faultHooks?.partialApplyOnMidBatchFailure) {
        this.needsSnapshotResync = true;
      }
      return Object.freeze({
        status: 'ROLLED_BACK_ATOMIC',
        currentRevision: this.currentRevision,
        appliedOperationsCount: 0,
        needsSnapshotResync: true,
        reason: err instanceof Error ? err.message : String(err),
      });
    }

    // 6. Atomic commit
    this.committedState = working;
    this.currentRevision = batch.targetRevision;
    this.appliedBatchIds.add(batch.patchBatchId);
    this.appliedBatchHashesByTargetRev.set(batch.targetRevision, batch.batchHash);

    return Object.freeze({
      status: 'APPLIED',
      currentRevision: this.currentRevision,
      appliedOperationsCount: batch.operations.length,
      needsSnapshotResync: false,
    });
  }

  private resolveChildList(
    working: WorkingTreeState,
    parentScopedNodeId: ScopedNodeId | null,
  ): ConsumerLogicalNode[] {
    if (parentScopedNodeId === null || parentScopedNodeId === ROOT_SCOPED_PARENT_ID) {
      return working.roots;
    }
    const parent = working.byId.get(parentScopedNodeId);
    if (!parent) {
      throw new Error(`Target parent "${parentScopedNodeId}" not found in consumer logical tree`);
    }
    return parent.children;
  }

  private applySingleOperation(working: WorkingTreeState, op: UiPatchOperation): void {
    switch (op.op) {
      case 'MOUNT_NODE': {
        const mounted = cloneSnapshotToConsumerNode(op.node, working.byId);
        if (op.rootIndex < 0 || op.rootIndex > working.roots.length) {
          throw new Error(`MOUNT_NODE rootIndex ${op.rootIndex} out of bounds (0..${working.roots.length})`);
        }
        working.roots.splice(op.rootIndex, 0, mounted);
        working.disposed = false;
        break;
      }

      case 'INSERT_NODE': {
        const list = this.resolveChildList(working, op.parentScopedNodeId);
        const inserted = cloneSnapshotToConsumerNode(op.node, working.byId);
        if (op.anchorScopedNodeId !== null) {
          const anchorIdx = list.findIndex((c) => c.scopedNodeId === op.anchorScopedNodeId);
          if (anchorIdx < 0) {
            throw new Error(
              `INSERT_NODE anchor "${op.anchorScopedNodeId}" not found under "${op.parentScopedNodeId}"`,
            );
          }
          list.splice(anchorIdx, 0, inserted);
        } else {
          list.push(inserted);
        }
        break;
      }

      case 'REMOVE_NODE': {
        const target = working.byId.get(op.scopedNodeId);
        if (!target) {
          throw new Error(`REMOVE_NODE target "${op.scopedNodeId}" does not exist`);
        }
        const list = this.resolveChildList(
          working,
          op.parentScopedNodeId ?? target.parentScopedNodeId,
        );
        const idx = list.findIndex((c) => c.scopedNodeId === op.scopedNodeId);
        if (idx < 0) {
          throw new Error(`REMOVE_NODE target "${op.scopedNodeId}" missing from parent children`);
        }
        list.splice(idx, 1);
        deleteSubtreeFromMap(target, working.byId);
        break;
      }

      case 'MOVE_NODE': {
        const list = this.resolveChildList(working, op.parentScopedNodeId);
        const curIdx = list.findIndex((c) => c.scopedNodeId === op.scopedNodeId);
        if (curIdx < 0) {
          throw new Error(
            `MOVE_NODE target "${op.scopedNodeId}" not found under "${op.parentScopedNodeId}"`,
          );
        }
        const [moved] = list.splice(curIdx, 1);
        if (moved.rendererInstanceId !== op.rendererInstanceId) {
          throw new Error(
            `MOVE_NODE rendererInstanceId mismatch on "${op.scopedNodeId}" (${moved.rendererInstanceId} vs ${op.rendererInstanceId})`,
          );
        }
        if (op.anchorScopedNodeId !== null) {
          const anchorIdx = list.findIndex((c) => c.scopedNodeId === op.anchorScopedNodeId);
          if (anchorIdx < 0) {
            throw new Error(
              `MOVE_NODE anchor "${op.anchorScopedNodeId}" not found under "${op.parentScopedNodeId}"`,
            );
          }
          list.splice(anchorIdx, 0, moved);
        } else {
          list.push(moved);
        }
        break;
      }

      case 'REPLACE_NODE': {
        const oldNode = working.byId.get(op.oldScopedNodeId);
        if (!oldNode) {
          throw new Error(`REPLACE_NODE old target "${op.oldScopedNodeId}" does not exist`);
        }
        const list = this.resolveChildList(
          working,
          op.parentScopedNodeId ?? oldNode.parentScopedNodeId,
        );
        const curIdx = list.findIndex((c) => c.scopedNodeId === op.oldScopedNodeId);
        if (curIdx < 0) {
          throw new Error(`REPLACE_NODE old target "${op.oldScopedNodeId}" missing from parent`);
        }
        deleteSubtreeFromMap(oldNode, working.byId);
        const replacement = cloneSnapshotToConsumerNode(op.newNode, working.byId);
        list[curIdx] = replacement;
        break;
      }

      case 'UPDATE_PROPS': {
        const target = working.byId.get(op.scopedNodeId);
        if (!target || target.rendererInstanceId !== op.rendererInstanceId) {
          throw new Error(`UPDATE_PROPS target "${op.scopedNodeId}" missing or instance mismatch`);
        }
        for (const [k, v] of Object.entries(op.props)) {
          target.props[k] = deepCloneJsonRecord(v);
        }
        break;
      }

      case 'REMOVE_PROPS': {
        const target = working.byId.get(op.scopedNodeId);
        if (!target || target.rendererInstanceId !== op.rendererInstanceId) {
          throw new Error(`REMOVE_PROPS target "${op.scopedNodeId}" missing or instance mismatch`);
        }
        for (const k of op.propNames) {
          delete target.props[k];
        }
        break;
      }

      case 'UPDATE_TEXT': {
        const target = working.byId.get(op.scopedNodeId);
        if (!target || target.rendererInstanceId !== op.rendererInstanceId) {
          throw new Error(`UPDATE_TEXT target "${op.scopedNodeId}" missing or instance mismatch`);
        }
        target.textContent = op.textContent;
        break;
      }

      case 'UPDATE_EVENTS': {
        const target = working.byId.get(op.scopedNodeId);
        if (!target || target.rendererInstanceId !== op.rendererInstanceId) {
          throw new Error(`UPDATE_EVENTS target "${op.scopedNodeId}" missing or instance mismatch`);
        }
        for (const [k, ev] of Object.entries(op.events)) {
          target.events[k] = deepCloneJsonRecord(ev);
        }
        break;
      }

      case 'REMOVE_EVENTS': {
        const target = working.byId.get(op.scopedNodeId);
        if (!target || target.rendererInstanceId !== op.rendererInstanceId) {
          throw new Error(`REMOVE_EVENTS target "${op.scopedNodeId}" missing or instance mismatch`);
        }
        for (const k of op.eventNames) {
          delete target.events[k];
        }
        break;
      }

      case 'REORDER_CHILDREN': {
        const list = this.resolveChildList(working, op.parentScopedNodeId);
        if (list.length !== op.nextChildOrder.length) {
          throw new Error(
            `REORDER_CHILDREN length mismatch on "${op.parentScopedNodeId}": expected ${op.nextChildOrder.length}, actual ${list.length}`,
          );
        }
        for (let i = 0; i < list.length; i += 1) {
          if (list[i].scopedNodeId !== op.nextChildOrder[i]) {
            throw new Error(
              `REORDER_CHILDREN order mismatch at index ${i} on "${op.parentScopedNodeId}": expected "${op.nextChildOrder[i]}", actual "${list[i].scopedNodeId}"`,
            );
          }
        }
        break;
      }

      case 'TRANSITION_COMPLETION': {
        const target = working.byId.get(op.scopedNodeId);
        if (!target || target.rendererInstanceId !== op.rendererInstanceId) {
          throw new Error(
            `TRANSITION_COMPLETION target "${op.scopedNodeId}" missing or instance mismatch`,
          );
        }
        target.completionStatus = op.completionStatus;
        target.syntheticAutoClosed = op.syntheticAutoClosed;
        target.executionEligibility = op.executionEligibility;
        if (op.isolatedDiagnostic !== undefined) {
          target.isolatedDiagnostic = deepCloneJsonRecord(op.isolatedDiagnostic);
        } else {
          delete target.isolatedDiagnostic;
        }
        break;
      }

      case 'DISPOSE_TREE': {
        working.roots = [];
        working.byId.clear();
        working.disposed = true;
        break;
      }
    }
  }
}
