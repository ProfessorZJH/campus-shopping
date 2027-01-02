/**
 * Four-Tier Interaction State Ownership & Causal Conflict Arbiter (Phase 04 Section 8).
 *
 * Strictly distinguishes four state tiers WITHOUT creating a competing business state store:
 *   - Tier A: Model Declarative Defaults (lowest priority; used only before Tier B/C initialization).
 *   - Tier B: Runtime Committed Program State (`SafeRuntimeEvaluationOutput` at monotonic `runtimeRevision`;
 *             the SINGLE authoritative business state source).
 *   - Tier C: Active In-Flight User Transient Interaction State (active IME composition buffer,
 *             active pointer-captured drag, or unacknowledged `dispatchSeq` currently in flight to Worker).
 *   - Tier D: Platform-Native Ephemeral UI State (`focused`, `[selectionStart, selectionEnd]`,
 *             `scrollTop`/`scrollLeft`, local `expanded`, `highlightedOptionIndex`).
 *
 * Algorithm Contract:
 *   - Complexity: O(p) per touched node where p = number of props on that node (`p <= 32`); O(1) map lookups.
 *   - Invariants:
 *       1. Stale snapshots (`runtimeRevision < minCausalRuntimeRevision`) are causally rejected.
 *       2. Confirmed new Tier B program updates (`runtimeRevision >= minCausalRuntimeRevision` with no
 *          active IME/pointer-drag/in-flight `dispatchSeq` on that prop) ALWAYS take effect (e.g. Reset,
 *          proportional slider recalculation, undo/redo).
 *       3. Transaction rollbacks (`ROLLED_BACK`) immediately discard optimistic Tier C state and schedule
 *          authoritative Tier B prop resynchronization back to the native widget.
 *       4. Node deletion or incompatible type replacement purges Tier C/D records for the disposed instance.
 *
 * Attribution: [PROJECT_DECISION] + [ENGINEERING_INFERENCE].
 */

import type { JsonValue } from '@campus-shopping/intelligent-ui-runtime';

import type { RendererInstanceId, ScopedNodeId } from '../identity/scopedIdentity.js';
import type { ReconcilerFaultInjectionHooks } from '../testing/mutationHooks.js';

export type SelectionDirection = 'forward' | 'backward' | 'none';

export interface NodeInteractionMetadata {
  readonly focused: boolean;
  readonly selectionStart: number | null;
  readonly selectionEnd: number | null;
  readonly selectionDirection: SelectionDirection | null;
  readonly isComposing: boolean;
  readonly compositionBuffer: string | null;
  readonly isPointerDragging: boolean;
  readonly activePointerId: number | null;
  readonly scrollTop: number;
  readonly scrollLeft: number;
  readonly expanded: boolean | null;
  readonly highlightedOptionIndex: number | null;
  readonly pendingTransientPropName: string | null;
  readonly pendingTransientValue: JsonValue | undefined;
  readonly pendingDispatchSeq: number | null;
  readonly pendingStartedAtRuntimeRevision: number | null;
  readonly lastUserCommittedRuntimeRevision: number;
}

export const INITIAL_INTERACTION_METADATA: NodeInteractionMetadata = Object.freeze({
  focused: false,
  selectionStart: null,
  selectionEnd: null,
  selectionDirection: null,
  isComposing: false,
  compositionBuffer: null,
  isPointerDragging: false,
  activePointerId: null,
  scrollTop: 0,
  scrollLeft: 0,
  expanded: null,
  highlightedOptionIndex: null,
  pendingTransientPropName: null,
  pendingTransientValue: undefined,
  pendingDispatchSeq: null,
  pendingStartedAtRuntimeRevision: null,
  lastUserCommittedRuntimeRevision: 0,
});

const EMPTY_FROZEN_STRING_ARRAY: readonly string[] = Object.freeze([]);

interface MutableInteractionRecord {
  scopedNodeId: ScopedNodeId;
  rendererInstanceId: RendererInstanceId;
  mountedGeneration: number;
  focused: boolean;
  selectionStart: number | null;
  selectionEnd: number | null;
  selectionDirection: SelectionDirection | null;
  isComposing: boolean;
  compositionBuffer: string | null;
  isPointerDragging: boolean;
  activePointerId: number | null;
  scrollTop: number;
  scrollLeft: number;
  expanded: boolean | null;
  highlightedOptionIndex: number | null;
  pendingTransientPropName: string | null;
  pendingTransientValue: JsonValue | undefined;
  pendingDispatchSeq: number | null;
  pendingStartedAtRuntimeRevision: number | null;
  lastUserCommittedRuntimeRevision: number;
  needsRollbackPropResync: boolean;
}

export interface RestorableEphemeralViewEntry {
  readonly scopedNodeId: ScopedNodeId;
  readonly scrollTop: number;
  readonly scrollLeft: number;
  readonly expanded: boolean | null;
}

export interface RestorableInteractionSnapshot {
  readonly minCausalRuntimeRevision: number;
  readonly lastAcknowledgedDispatchSeq: number;
  readonly entries: readonly RestorableEphemeralViewEntry[];
}

export type RecoveryEnvironmentKind =
  | 'WORKER_RESTART_IN_MEMORY_DOM'
  | 'PAGE_REFRESH_COLD_DOM'
  | 'HISTORY_MESSAGE_REOPEN';

export interface PropResolutionOutcome {
  readonly effectiveProps: Readonly<Record<string, JsonValue>>;
  readonly shieldedPropNames: readonly string[];
  readonly forcedResyncPropNames: readonly string[];
  readonly metadata: NodeInteractionMetadata;
}

function freezeMetadata(rec: MutableInteractionRecord): NodeInteractionMetadata {
  return Object.freeze({
    focused: rec.focused,
    selectionStart: rec.selectionStart,
    selectionEnd: rec.selectionEnd,
    selectionDirection: rec.selectionDirection,
    isComposing: rec.isComposing,
    compositionBuffer: rec.compositionBuffer,
    isPointerDragging: rec.isPointerDragging,
    activePointerId: rec.activePointerId,
    scrollTop: rec.scrollTop,
    scrollLeft: rec.scrollLeft,
    expanded: rec.expanded,
    highlightedOptionIndex: rec.highlightedOptionIndex,
    pendingTransientPropName: rec.pendingTransientPropName,
    pendingTransientValue: rec.pendingTransientValue,
    pendingDispatchSeq: rec.pendingDispatchSeq,
    pendingStartedAtRuntimeRevision: rec.pendingStartedAtRuntimeRevision,
    lastUserCommittedRuntimeRevision: rec.lastUserCommittedRuntimeRevision,
  });
}

export class InteractionStateArbiter {
  private readonly records = new Map<ScopedNodeId, MutableInteractionRecord>();
  private minCausalRuntimeRevision = 0;
  private lastAcknowledgedDispatchSeq = 0;
  private activeFocusedNodeId: ScopedNodeId | null = null;

  get recordCount(): number {
    return this.records.size;
  }

  get causalRuntimeRevisionWatermark(): number {
    return this.minCausalRuntimeRevision;
  }

  get focusedScopedNodeId(): ScopedNodeId | null {
    return this.activeFocusedNodeId;
  }

  private getOrCreate(
    scopedNodeId: ScopedNodeId,
    rendererInstanceId: RendererInstanceId,
    mountedGeneration: number,
  ): MutableInteractionRecord {
    const existing = this.records.get(scopedNodeId);
    if (
      existing &&
      existing.rendererInstanceId === rendererInstanceId &&
      existing.mountedGeneration === mountedGeneration
    ) {
      return existing;
    }
    const created: MutableInteractionRecord = {
      scopedNodeId,
      rendererInstanceId,
      mountedGeneration,
      focused: false,
      selectionStart: null,
      selectionEnd: null,
      selectionDirection: null,
      isComposing: false,
      compositionBuffer: null,
      isPointerDragging: false,
      activePointerId: null,
      scrollTop: 0,
      scrollLeft: 0,
      expanded: null,
      highlightedOptionIndex: null,
      pendingTransientPropName: null,
      pendingTransientValue: undefined,
      pendingDispatchSeq: null,
      pendingStartedAtRuntimeRevision: null,
      lastUserCommittedRuntimeRevision: 0,
      needsRollbackPropResync: false,
    };
    this.records.set(scopedNodeId, created);
    return created;
  }

  getMetadata(scopedNodeId: ScopedNodeId): NodeInteractionMetadata {
    const rec = this.records.get(scopedNodeId);
    return rec ? freezeMetadata(rec) : INITIAL_INTERACTION_METADATA;
  }

  hasPendingRollbackResync(scopedNodeId: ScopedNodeId): boolean {
    return this.records.get(scopedNodeId)?.needsRollbackPropResync === true;
  }

  isSnapshotCausallyAcceptable(
    incomingRuntimeRevision: number,
    faultHooks?: ReconcilerFaultInjectionHooks,
  ): boolean {
    if (faultHooks?.ignoreRuntimeRevision || faultHooks?.acceptStaleSnapshot) {
      return true;
    }
    return incomingRuntimeRevision >= this.minCausalRuntimeRevision;
  }

  advanceCausalWatermark(runtimeRevision: number): void {
    if (runtimeRevision > this.minCausalRuntimeRevision) {
      this.minCausalRuntimeRevision = runtimeRevision;
    }
  }

  recordFocus(params: {
    readonly scopedNodeId: ScopedNodeId;
    readonly rendererInstanceId: RendererInstanceId;
    readonly mountedGeneration: number;
    readonly selectionStart?: number | null;
    readonly selectionEnd?: number | null;
    readonly selectionDirection?: SelectionDirection | null;
  }): NodeInteractionMetadata {
    if (this.activeFocusedNodeId && this.activeFocusedNodeId !== params.scopedNodeId) {
      const prev = this.records.get(this.activeFocusedNodeId);
      if (prev) {
        prev.focused = false;
      }
    }
    const rec = this.getOrCreate(
      params.scopedNodeId,
      params.rendererInstanceId,
      params.mountedGeneration,
    );
    rec.focused = true;
    if (params.selectionStart !== undefined) rec.selectionStart = params.selectionStart;
    if (params.selectionEnd !== undefined) rec.selectionEnd = params.selectionEnd;
    if (params.selectionDirection !== undefined) rec.selectionDirection = params.selectionDirection;
    this.activeFocusedNodeId = params.scopedNodeId;
    return freezeMetadata(rec);
  }

  recordBlur(scopedNodeId: ScopedNodeId, rendererInstanceId: RendererInstanceId): void {
    const rec = this.records.get(scopedNodeId);
    if (!rec || rec.rendererInstanceId !== rendererInstanceId) return;
    rec.focused = false;
    if (this.activeFocusedNodeId === scopedNodeId) {
      this.activeFocusedNodeId = null;
    }
  }

  updateSelection(params: {
    readonly scopedNodeId: ScopedNodeId;
    readonly rendererInstanceId: RendererInstanceId;
    readonly mountedGeneration: number;
    readonly selectionStart: number | null;
    readonly selectionEnd: number | null;
    readonly selectionDirection?: SelectionDirection | null;
  }): NodeInteractionMetadata {
    const rec = this.getOrCreate(
      params.scopedNodeId,
      params.rendererInstanceId,
      params.mountedGeneration,
    );
    rec.selectionStart = params.selectionStart;
    rec.selectionEnd = params.selectionEnd;
    rec.selectionDirection = params.selectionDirection ?? rec.selectionDirection;
    return freezeMetadata(rec);
  }

  beginComposition(params: {
    readonly scopedNodeId: ScopedNodeId;
    readonly rendererInstanceId: RendererInstanceId;
    readonly mountedGeneration: number;
    readonly initialBuffer: string;
    readonly selectionStart?: number | null;
    readonly selectionEnd?: number | null;
  }): NodeInteractionMetadata {
    const rec = this.getOrCreate(
      params.scopedNodeId,
      params.rendererInstanceId,
      params.mountedGeneration,
    );
    rec.focused = true;
    this.activeFocusedNodeId = params.scopedNodeId;
    rec.isComposing = true;
    rec.compositionBuffer = params.initialBuffer;
    if (params.selectionStart !== undefined) rec.selectionStart = params.selectionStart;
    if (params.selectionEnd !== undefined) rec.selectionEnd = params.selectionEnd;
    return freezeMetadata(rec);
  }

  updateComposition(params: {
    readonly scopedNodeId: ScopedNodeId;
    readonly rendererInstanceId: RendererInstanceId;
    readonly compositionBuffer: string;
    readonly selectionStart?: number | null;
    readonly selectionEnd?: number | null;
  }): NodeInteractionMetadata | null {
    const rec = this.records.get(params.scopedNodeId);
    if (!rec || rec.rendererInstanceId !== params.rendererInstanceId) return null;
    rec.isComposing = true;
    rec.compositionBuffer = params.compositionBuffer;
    if (params.selectionStart !== undefined) rec.selectionStart = params.selectionStart;
    if (params.selectionEnd !== undefined) rec.selectionEnd = params.selectionEnd;
    return freezeMetadata(rec);
  }

  endComposition(params: {
    readonly scopedNodeId: ScopedNodeId;
    readonly rendererInstanceId: RendererInstanceId;
    readonly committedText: string;
    readonly dispatchSeq: number;
    readonly currentRuntimeRevision: number;
    readonly selectionStart?: number | null;
    readonly selectionEnd?: number | null;
  }): NodeInteractionMetadata | null {
    const rec = this.records.get(params.scopedNodeId);
    if (!rec || rec.rendererInstanceId !== params.rendererInstanceId) return null;
    rec.isComposing = false;
    rec.compositionBuffer = null;
    rec.pendingTransientPropName = 'value';
    rec.pendingTransientValue = params.committedText;
    rec.pendingDispatchSeq = params.dispatchSeq;
    rec.pendingStartedAtRuntimeRevision = params.currentRuntimeRevision;
    if (params.selectionStart !== undefined) rec.selectionStart = params.selectionStart;
    if (params.selectionEnd !== undefined) rec.selectionEnd = params.selectionEnd;
    return freezeMetadata(rec);
  }

  beginPointerDrag(params: {
    readonly scopedNodeId: ScopedNodeId;
    readonly rendererInstanceId: RendererInstanceId;
    readonly mountedGeneration: number;
    readonly pointerId: number;
    readonly propName: string;
    readonly value: JsonValue;
    readonly dispatchSeq?: number;
    readonly currentRuntimeRevision: number;
  }): NodeInteractionMetadata {
    const rec = this.getOrCreate(
      params.scopedNodeId,
      params.rendererInstanceId,
      params.mountedGeneration,
    );
    rec.isPointerDragging = true;
    rec.activePointerId = params.pointerId;
    rec.pendingTransientPropName = params.propName;
    rec.pendingTransientValue = params.value;
    if (params.dispatchSeq !== undefined) {
      rec.pendingDispatchSeq = params.dispatchSeq;
    }
    rec.pendingStartedAtRuntimeRevision = params.currentRuntimeRevision;
    return freezeMetadata(rec);
  }

  updatePointerDrag(params: {
    readonly scopedNodeId: ScopedNodeId;
    readonly rendererInstanceId: RendererInstanceId;
    readonly pointerId: number;
    readonly propName: string;
    readonly value: JsonValue;
    readonly dispatchSeq?: number;
    readonly currentRuntimeRevision: number;
  }): NodeInteractionMetadata | null {
    const rec = this.records.get(params.scopedNodeId);
    if (!rec || rec.rendererInstanceId !== params.rendererInstanceId) return null;
    if (rec.activePointerId !== null && rec.activePointerId !== params.pointerId) return null;
    rec.isPointerDragging = true;
    rec.activePointerId = params.pointerId;
    rec.pendingTransientPropName = params.propName;
    rec.pendingTransientValue = params.value;
    if (params.dispatchSeq !== undefined) {
      rec.pendingDispatchSeq = params.dispatchSeq;
    }
    rec.pendingStartedAtRuntimeRevision = params.currentRuntimeRevision;
    return freezeMetadata(rec);
  }

  endPointerDrag(params: {
    readonly scopedNodeId: ScopedNodeId;
    readonly rendererInstanceId: RendererInstanceId;
    readonly pointerId: number;
  }): NodeInteractionMetadata | null {
    const rec = this.records.get(params.scopedNodeId);
    if (!rec || rec.rendererInstanceId !== params.rendererInstanceId) return null;
    if (rec.activePointerId !== null && rec.activePointerId !== params.pointerId) return null;
    rec.isPointerDragging = false;
    rec.activePointerId = null;
    if (
      rec.pendingDispatchSeq === null ||
      rec.pendingDispatchSeq <= this.lastAcknowledgedDispatchSeq
    ) {
      rec.pendingTransientPropName = null;
      rec.pendingTransientValue = undefined;
      rec.pendingDispatchSeq = null;
      rec.pendingStartedAtRuntimeRevision = null;
    }
    return freezeMetadata(rec);
  }

  recordTransientUserInput(params: {
    readonly scopedNodeId: ScopedNodeId;
    readonly rendererInstanceId: RendererInstanceId;
    readonly mountedGeneration: number;
    readonly propName: string;
    readonly value: JsonValue;
    readonly dispatchSeq: number;
    readonly currentRuntimeRevision: number;
    readonly selectionStart?: number | null;
    readonly selectionEnd?: number | null;
  }): NodeInteractionMetadata {
    const rec = this.getOrCreate(
      params.scopedNodeId,
      params.rendererInstanceId,
      params.mountedGeneration,
    );
    rec.pendingTransientPropName = params.propName;
    rec.pendingTransientValue = params.value;
    rec.pendingDispatchSeq = params.dispatchSeq;
    rec.pendingStartedAtRuntimeRevision = params.currentRuntimeRevision;
    if (params.selectionStart !== undefined) rec.selectionStart = params.selectionStart;
    if (params.selectionEnd !== undefined) rec.selectionEnd = params.selectionEnd;
    return freezeMetadata(rec);
  }

  updateScrollPosition(params: {
    readonly scopedNodeId: ScopedNodeId;
    readonly rendererInstanceId: RendererInstanceId;
    readonly mountedGeneration: number;
    readonly scrollTop: number;
    readonly scrollLeft: number;
  }): NodeInteractionMetadata {
    const rec = this.getOrCreate(
      params.scopedNodeId,
      params.rendererInstanceId,
      params.mountedGeneration,
    );
    rec.scrollTop = params.scrollTop;
    rec.scrollLeft = params.scrollLeft;
    return freezeMetadata(rec);
  }

  updateExpandCollapse(params: {
    readonly scopedNodeId: ScopedNodeId;
    readonly rendererInstanceId: RendererInstanceId;
    readonly mountedGeneration: number;
    readonly expanded: boolean;
  }): NodeInteractionMetadata {
    const rec = this.getOrCreate(
      params.scopedNodeId,
      params.rendererInstanceId,
      params.mountedGeneration,
    );
    rec.expanded = params.expanded;
    return freezeMetadata(rec);
  }

  updateHighlightedOption(params: {
    readonly scopedNodeId: ScopedNodeId;
    readonly rendererInstanceId: RendererInstanceId;
    readonly mountedGeneration: number;
    readonly highlightedOptionIndex: number | null;
  }): NodeInteractionMetadata {
    const rec = this.getOrCreate(
      params.scopedNodeId,
      params.rendererInstanceId,
      params.mountedGeneration,
    );
    rec.highlightedOptionIndex = params.highlightedOptionIndex;
    return freezeMetadata(rec);
  }

  acknowledgeEventReceipt(params: {
    readonly dispatchSeq: number;
    readonly status:
      | 'COMMITTED'
      | 'COALESCED_SUPERSEDED'
      | 'ROLLED_BACK'
      | 'REJECTED_NOT_READY'
      | 'REJECTED_REVOKED'
      | 'REJECTED_ISOLATED'
      | 'REJECTED_DISPOSED'
      | 'REJECTED_BOUNDARY';
    readonly runtimeRevision: number;
    readonly targetScopedNodeId?: ScopedNodeId;
  }): void {
    if (params.dispatchSeq > this.lastAcknowledgedDispatchSeq) {
      this.lastAcknowledgedDispatchSeq = params.dispatchSeq;
    }

    if (params.status === 'COMMITTED' || params.status === 'COALESCED_SUPERSEDED') {
      if (params.runtimeRevision > this.minCausalRuntimeRevision) {
        this.minCausalRuntimeRevision = params.runtimeRevision;
      }
      for (const rec of this.records.values()) {
        const matchesNode =
          params.targetScopedNodeId !== undefined
            ? rec.scopedNodeId === params.targetScopedNodeId &&
              rec.pendingDispatchSeq !== null &&
              rec.pendingDispatchSeq <= params.dispatchSeq
            : rec.pendingDispatchSeq === params.dispatchSeq;
        if (matchesNode) {
          rec.lastUserCommittedRuntimeRevision = Math.max(
            rec.lastUserCommittedRuntimeRevision,
            params.runtimeRevision,
          );
          if (!rec.isComposing && !rec.isPointerDragging) {
            rec.pendingTransientPropName = null;
            rec.pendingTransientValue = undefined;
            rec.pendingDispatchSeq = null;
            rec.pendingStartedAtRuntimeRevision = null;
          }
        }
      }
      return;
    }

    // Rollback or rejection: purge optimistic transient value and force authoritative Tier B resync
    for (const rec of this.records.values()) {
      const matchesTarget =
        params.targetScopedNodeId !== undefined && rec.scopedNodeId === params.targetScopedNodeId;
      const matchesSeq =
        rec.pendingDispatchSeq !== null && rec.pendingDispatchSeq === params.dispatchSeq;
      if (matchesTarget || matchesSeq) {
        rec.pendingTransientPropName = null;
        rec.pendingTransientValue = undefined;
        rec.pendingDispatchSeq = null;
        rec.pendingStartedAtRuntimeRevision = null;
        rec.isPointerDragging = false;
        rec.activePointerId = null;
        rec.needsRollbackPropResync = true;
      }
    }
  }

  resolveNodeProps(params: {
    readonly scopedNodeId: ScopedNodeId;
    readonly rendererInstanceId: RendererInstanceId;
    readonly mountedGeneration: number;
    readonly incomingProps: Readonly<Record<string, JsonValue>>;
    readonly runtimeRevision: number;
    readonly isUnkeyedStructuralShift: boolean;
    readonly faultHooks?: ReconcilerFaultInjectionHooks;
  }): PropResolutionOutcome {
    const rec = this.records.get(params.scopedNodeId);
    if (
      !rec ||
      rec.rendererInstanceId !== params.rendererInstanceId ||
      rec.mountedGeneration !== params.mountedGeneration
    ) {
      return {
        effectiveProps: params.incomingProps,
        shieldedPropNames: EMPTY_FROZEN_STRING_ARRAY,
        forcedResyncPropNames: EMPTY_FROZEN_STRING_ARRAY,
        metadata: INITIAL_INTERACTION_METADATA,
      };
    }

    if (params.faultHooks?.clearFocusOnUpdate) {
      rec.focused = false;
      if (this.activeFocusedNodeId === params.scopedNodeId) {
        this.activeFocusedNodeId = null;
      }
    }
    if (params.faultHooks?.clearSelectionOnUpdate) {
      rec.selectionStart = null;
      rec.selectionEnd = null;
      rec.selectionDirection = null;
    }

    // Conservative invalidation when an unkeyed dynamic interactive node suffers a positional shift
    if (params.isUnkeyedStructuralShift) {
      rec.focused = false;
      rec.selectionStart = null;
      rec.selectionEnd = null;
      rec.isComposing = false;
      rec.compositionBuffer = null;
      rec.isPointerDragging = false;
      rec.activePointerId = null;
      rec.pendingTransientPropName = null;
      rec.pendingTransientValue = undefined;
      rec.pendingDispatchSeq = null;
      rec.pendingStartedAtRuntimeRevision = null;
      if (this.activeFocusedNodeId === params.scopedNodeId) {
        this.activeFocusedNodeId = null;
      }
    }

    const forcedResync: string[] = [];
    if (rec.needsRollbackPropResync) {
      rec.needsRollbackPropResync = false;
      for (const k of Object.keys(params.incomingProps)) {
        forcedResync.push(k);
      }
    }

    if (params.faultHooks?.overwriteUserValueWithDefault) {
      return {
        effectiveProps: params.incomingProps,
        shieldedPropNames: Object.freeze([]),
        forcedResyncPropNames: Object.freeze(forcedResync),
        metadata: freezeMetadata(rec),
      };
    }

    const shielded: string[] = [];
    let outProps: Record<string, JsonValue> | null = null;

    // 1. Active IME composition protection (unless M26 fault injected)
    if (
      rec.isComposing &&
      rec.compositionBuffer !== null &&
      !params.faultHooks?.ignoreImeComposition
    ) {
      outProps = { ...params.incomingProps, value: rec.compositionBuffer };
      shielded.push('value');
    } else if (
      rec.isPointerDragging &&
      rec.pendingTransientPropName !== null &&
      rec.pendingTransientValue !== undefined
    ) {
      // 2. Active pointer-captured drag continuity protection
      outProps = {
        ...params.incomingProps,
        [rec.pendingTransientPropName]: rec.pendingTransientValue,
      };
      shielded.push(rec.pendingTransientPropName);
    } else if (
      rec.pendingDispatchSeq !== null &&
      rec.pendingTransientPropName !== null &&
      rec.pendingTransientValue !== undefined
    ) {
      // 3. In-flight unacknowledged user event protection for this specific control
      outProps = {
        ...params.incomingProps,
        [rec.pendingTransientPropName]: rec.pendingTransientValue,
      };
      shielded.push(rec.pendingTransientPropName);
    }

    return {
      effectiveProps: outProps ? Object.freeze(outProps) : params.incomingProps,
      shieldedPropNames: Object.freeze(shielded),
      forcedResyncPropNames: Object.freeze(forcedResync),
      metadata: freezeMetadata(rec),
    };
  }

  deleteNodeRecord(scopedNodeId: ScopedNodeId): void {
    this.records.delete(scopedNodeId);
    if (this.activeFocusedNodeId === scopedNodeId) {
      this.activeFocusedNodeId = null;
    }
  }

  /**
   * Explicitly codifies what ephemeral UI state survives across the three recovery boundaries
   * required by Section 8:
   *   1. `WORKER_RESTART_IN_MEMORY_DOM`: Live DOM remains mounted; Tier B comes from Runtime checkpoint,
   *      in-flight unacked `dispatchSeq` is cleared (Worker crashed before ack), while focus, selection,
   *      scroll offsets, and local expand/collapse survive 100% in place.
   *   2. `PAGE_REFRESH_COLD_DOM`: Tier B committed state + saved scroll/expand hints restore; active IME
   *      composition, pointer capture, and transient focus/selection cannot and must not be fabricated.
   *   3. `HISTORY_MESSAGE_REOPEN`: Only Tier B `Saved state` (and optional persisted expand state) restores;
   *      all transient focus/selection/IME/pointer states start clean.
   */
  applyRecoveryBoundaryPolicy(boundary: RecoveryEnvironmentKind): void {
    if (boundary === 'WORKER_RESTART_IN_MEMORY_DOM') {
      for (const rec of this.records.values()) {
        rec.pendingDispatchSeq = null;
        rec.pendingStartedAtRuntimeRevision = null;
        if (!rec.isComposing && !rec.isPointerDragging) {
          rec.pendingTransientPropName = null;
          rec.pendingTransientValue = undefined;
        }
      }
      return;
    }

    if (boundary === 'PAGE_REFRESH_COLD_DOM') {
      this.activeFocusedNodeId = null;
      for (const rec of this.records.values()) {
        rec.focused = false;
        rec.selectionStart = null;
        rec.selectionEnd = null;
        rec.selectionDirection = null;
        rec.isComposing = false;
        rec.compositionBuffer = null;
        rec.isPointerDragging = false;
        rec.activePointerId = null;
        rec.pendingTransientPropName = null;
        rec.pendingTransientValue = undefined;
        rec.pendingDispatchSeq = null;
        rec.pendingStartedAtRuntimeRevision = null;
      }
      return;
    }

    // HISTORY_MESSAGE_REOPEN
    this.activeFocusedNodeId = null;
    for (const rec of this.records.values()) {
      rec.focused = false;
      rec.selectionStart = null;
      rec.selectionEnd = null;
      rec.selectionDirection = null;
      rec.isComposing = false;
      rec.compositionBuffer = null;
      rec.isPointerDragging = false;
      rec.activePointerId = null;
      rec.scrollTop = 0;
      rec.scrollLeft = 0;
      rec.highlightedOptionIndex = null;
      rec.pendingTransientPropName = null;
      rec.pendingTransientValue = undefined;
      rec.pendingDispatchSeq = null;
      rec.pendingStartedAtRuntimeRevision = null;
    }
  }

  exportRestorableSnapshot(): RestorableInteractionSnapshot {
    const entries: RestorableEphemeralViewEntry[] = [];
    for (const rec of this.records.values()) {
      if (rec.scrollTop !== 0 || rec.scrollLeft !== 0 || rec.expanded !== null) {
        entries.push(
          Object.freeze({
            scopedNodeId: rec.scopedNodeId,
            scrollTop: rec.scrollTop,
            scrollLeft: rec.scrollLeft,
            expanded: rec.expanded,
          }),
        );
      }
    }
    return Object.freeze({
      minCausalRuntimeRevision: this.minCausalRuntimeRevision,
      lastAcknowledgedDispatchSeq: this.lastAcknowledgedDispatchSeq,
      entries: Object.freeze(entries),
    });
  }

  clearAll(): void {
    this.records.clear();
    this.activeFocusedNodeId = null;
    this.minCausalRuntimeRevision = 0;
    this.lastAcknowledgedDispatchSeq = 0;
  }
}
