/**
 * Isolated Fault-Injection & Anti-Cheat Mutant Hooks Interface (Phase 04 Section 16 & Section 19).
 *
 * Kept strictly separated from business logic: in production `DEFAULT_RECONCILER_FAULT_HOOKS`
 * has every flag set to `false` (zero behavioral distortion). Test harnesses inject specific
 * single-flag fault hooks to verify that behavioral assertions and independent Oracles detect
 * all 30 mandatory error variants without ever reading mutant names.
 *
 * Attribution: [PROJECT_DECISION].
 */

export interface ReconcilerFaultInjectionHooks {
  /** M01: Build global index by localKey alone (collision across parents/blocks). */
  readonly indexByGlobalKeyOnly?: boolean;
  /** M02: Ignore parentScopedNodeId when matching & building ScopedNodeId. */
  readonly ignoreParentScope?: boolean;
  /** M03: Force reuse of existing instance even when componentType/nodeKind is incompatible. */
  readonly forceReuseIncompatibleType?: boolean;
  /** M04: Use child array index instead of explicit localKey for matching. */
  readonly useArrayIndexInsteadOfKey?: boolean;
  /** M05: Strip parent identity when generating dynamic text ScopedNodeId. */
  readonly stripParentFromDynamicText?: boolean;
  /** M06: Strip parent identity when generating fragment ScopedNodeId. */
  readonly stripParentFromFragment?: boolean;
  /** M07: Destroy and remount all children whenever sibling order changes. */
  readonly remountAllOnReorder?: boolean;
  /** M08: Disable Longest Increasing Subsequence (move every shifted child instead of minimal LIS complement). */
  readonly disableLisMinimalMoves?: boolean;
  /** M09: Ignore node deletions (leave removed children in index and skip REMOVE_NODE). */
  readonly ignoreNodeDeletion?: boolean;
  /** M10: Skip cleaning up old event bindings when nodes are removed/replaced/updated. */
  readonly skipOldEventCleanup?: boolean;
  /** M11: Ignore mountedGeneration check when validating incoming UI event targets. */
  readonly ignoreEventGeneration?: boolean;
  /** M12: Ignore runtimeRevision causal ordering on incoming snapshots. */
  readonly ignoreRuntimeRevision?: boolean;
  /** M13: Accept stale snapshots whose runtimeRevision regresses behind committed user events. */
  readonly acceptStaleSnapshot?: boolean;
  /** M14: Re-apply duplicate UI Patch batches instead of idempotently ignoring them. */
  readonly allowDuplicatePatchApply?: boolean;
  /** M15: Apply UI Patch batches belonging to another sessionId or StateIdentity. */
  readonly allowCrossSessionPatchApply?: boolean;
  /** M16: Skip baseRevision continuity check in Patch Consumer. */
  readonly skipBaseRevisionCheck?: boolean;
  /** M17: Mutate target tree in-place without atomic rollback when a mid-batch patch operation fails. */
  readonly partialApplyOnMidBatchFailure?: boolean;
  /** M18: Ignore deleted properties (omit REMOVE_PROPS). */
  readonly ignorePropRemoval?: boolean;
  /** M19: Ignore textContent updates (omit UPDATE_TEXT). */
  readonly ignoreTextChange?: boolean;
  /** M20: Ignore event binding additions/updates/removals. */
  readonly ignoreEventBindingChange?: boolean;
  /** M21: Trust changedNodeIds === [] as proof of zero changes and skip reconciliation completely. */
  readonly skipUpdateWhenChangedNodeIdsEmpty?: boolean;
  /** M22: Force full tree dispose + remount when streamTermination transitions to EOF_NORMAL ('done') or message ID migrates. */
  readonly remountOnStreamDone?: boolean;
  /** M23: Allow declarative/stale model prop defaults to overwrite active or committed user state. */
  readonly overwriteUserValueWithDefault?: boolean;
  /** M24: Clear focus metadata / emit blur-inducing replacement on in-place prop/text updates. */
  readonly clearFocusOnUpdate?: boolean;
  /** M25: Reset text selection range [selectionStart, selectionEnd] on updates. */
  readonly clearSelectionOnUpdate?: boolean;
  /** M26: Overwrite active IME composition buffer during compositionupdate. */
  readonly ignoreImeComposition?: boolean;
  /** M27: Dispatch duplicate user event twice for a single user action. */
  readonly duplicateUserEventDispatch?: boolean;
  /** M28: Re-execute already-committed user events during Worker recovery. */
  readonly replayCommittedEventsOnWorkerRecovery?: boolean;
  /** M29: Retain old NodeEntry index & event bindings after session dispose(). */
  readonly retainNodeIndexAfterDispose?: boolean;
}

export const DEFAULT_RECONCILER_FAULT_HOOKS: Readonly<Required<ReconcilerFaultInjectionHooks>> =
  Object.freeze({
    indexByGlobalKeyOnly: false,
    ignoreParentScope: false,
    forceReuseIncompatibleType: false,
    useArrayIndexInsteadOfKey: false,
    stripParentFromDynamicText: false,
    stripParentFromFragment: false,
    remountAllOnReorder: false,
    disableLisMinimalMoves: false,
    ignoreNodeDeletion: false,
    skipOldEventCleanup: false,
    ignoreEventGeneration: false,
    ignoreRuntimeRevision: false,
    acceptStaleSnapshot: false,
    allowDuplicatePatchApply: false,
    allowCrossSessionPatchApply: false,
    skipBaseRevisionCheck: false,
    partialApplyOnMidBatchFailure: false,
    ignorePropRemoval: false,
    ignoreTextChange: false,
    ignoreEventBindingChange: false,
    skipUpdateWhenChangedNodeIdsEmpty: false,
    remountOnStreamDone: false,
    overwriteUserValueWithDefault: false,
    clearFocusOnUpdate: false,
    clearSelectionOnUpdate: false,
    ignoreImeComposition: false,
    duplicateUserEventDispatch: false,
    replayCommittedEventsOnWorkerRecovery: false,
    retainNodeIndexAfterDispose: false,
  });
