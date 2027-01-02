/**
 * O(1) Hierarchical Scoped Node Index & Generation-Guarded Event Registry (Phase 04 Section 4 & Section 10).
 *
 * Maintains `Map<ScopedNodeId, NodeEntry>` with guaranteed O(1) average lookup, insertion, update,
 * and recursive subtree disposal, alongside O(1) event target validation and generation tombstones.
 *
 * Attribution: [PROJECT_DECISION] + [ENGINEERING_INFERENCE].
 */

import type { CompletionStatus, ExecutionEligibility, SourceSpan } from '@campus-shopping/intelligent-ui-compiler';
import type {
  EvaluatedEventBindingRef,
  EvaluatedUiNode,
  JsonValue,
  RuntimeDiagnostic,
} from '@campus-shopping/intelligent-ui-runtime';

import {
  computeDeterministicHash,
  type CompilerNodeId,
  type NormalizedLocalKey,
  type RendererInstanceId,
  type ScopedNodeId,
} from '../identity/scopedIdentity.js';
import type { InteractionStateArbiter, NodeInteractionMetadata } from '../interaction/interactionStateArbiter.js';
import type { ReconcilerFaultInjectionHooks } from '../testing/mutationHooks.js';

export type LogicalNodeLifecycle = 'MOUNTED' | 'DISPOSED';

export interface NodeEntry {
  readonly scopedNodeId: ScopedNodeId;
  readonly compilerNodeId: CompilerNodeId;
  readonly rendererInstanceId: RendererInstanceId;
  readonly parentScopedNodeId: ScopedNodeId | null;
  readonly parentScopePath: string;
  readonly blockId: string | null;
  readonly scopeId: string;
  readonly localKey: NormalizedLocalKey;
  readonly unkeyedOriginSlot: string;
  readonly duplicateOrdinal: number | null;
  readonly nodeKind: EvaluatedUiNode['nodeKind'];
  readonly componentType: string | null;
  readonly childOrder: readonly ScopedNodeId[];
  readonly props: Readonly<Record<string, JsonValue>>;
  readonly textContent: string | undefined;
  readonly events: Readonly<Record<string, EvaluatedEventBindingRef>>;
  readonly propFingerprint: string;
  readonly eventBindingFingerprint: string;
  readonly completionStatus: CompletionStatus;
  readonly syntheticAutoClosed: boolean;
  readonly executionEligibility: ExecutionEligibility;
  readonly sourceSpan?: SourceSpan;
  readonly openingTagSpan?: SourceSpan;
  readonly isolatedDiagnostic?: RuntimeDiagnostic;
  readonly lifecycle: LogicalNodeLifecycle;
  readonly mountedGeneration: number;
  readonly revision: number;
  readonly interactionMetadata: NodeInteractionMetadata;
  /** Reference to the last raw EvaluatedUiNode for O(1) immutable subtree reference-skip. */
  readonly lastEvaluatedNodeRef: EvaluatedUiNode;
}

export interface IndexedEventBindingRecord {
  readonly eventId: string;
  readonly eventName: string;
  readonly scopedNodeId: ScopedNodeId;
  readonly rendererInstanceId: RendererInstanceId;
  readonly mountedGeneration: number;
  readonly runtimeRevision: number;
  readonly deliveryMode: EvaluatedEventBindingRef['deliveryMode'];
  readonly ready: boolean;
}

export interface RevokedEventTombstone {
  readonly eventId: string;
  readonly lastScopedNodeId: ScopedNodeId;
  readonly lastRendererInstanceId: RendererInstanceId;
  readonly revokedAtGeneration: number;
  readonly revokedAtRevision: number;
}

export function computePropFingerprint(props: Readonly<Record<string, JsonValue>>): string {
  const keys = Object.keys(props);
  if (keys.length === 0) return 'props:empty';
  keys.sort();
  const pairs: Array<readonly [string, JsonValue]> = new Array(keys.length);
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i];
    pairs[i] = [k, props[k]];
  }
  return computeDeterministicHash(JSON.stringify(pairs));
}

export function computeEventBindingFingerprint(
  events: Readonly<Record<string, EvaluatedEventBindingRef>>,
): string {
  const keys = Object.keys(events);
  if (keys.length === 0) return 'events:empty';
  keys.sort();
  const rows: Array<readonly [string, string, string, boolean, string]> = new Array(keys.length);
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i];
    const ev = events[k];
    rows[i] = [k, ev.eventId, ev.deliveryMode, ev.ready, ev.origin];
  }
  return computeDeterministicHash(JSON.stringify(rows));
}

export class ReconcilerNodeIndex {
  private readonly entries = new Map<ScopedNodeId, NodeEntry>();
  private readonly latestRawRefs = new Map<ScopedNodeId, EvaluatedUiNode>();
  private readonly compilerToScoped = new Map<CompilerNodeId, ScopedNodeId>();
  private readonly rendererToScoped = new Map<RendererInstanceId, ScopedNodeId>();
  private readonly activeEvents = new Map<string, IndexedEventBindingRecord>();
  private readonly revokedEvents = new Map<string, RevokedEventTombstone>();
  private rootOrder: readonly ScopedNodeId[] = [];
  private lookupCounter = 0;

  get size(): number {
    return this.entries.size;
  }

  get activeEventBindingCount(): number {
    return this.activeEvents.size;
  }

  get revokedEventTombstoneCount(): number {
    return this.revokedEvents.size;
  }

  get rootScopedNodeIds(): readonly ScopedNodeId[] {
    return this.rootOrder;
  }

  /** Direct read-only view of the underlying `Map<ScopedNodeId, NodeEntry>`. */
  asReadonlyMap(): ReadonlyMap<ScopedNodeId, NodeEntry> {
    return this.entries;
  }

  resetStepLookupCounter(): void {
    this.lookupCounter = 0;
  }

  getStepLookupCount(): number {
    return this.lookupCounter;
  }

  get(scopedNodeId: ScopedNodeId): NodeEntry | undefined {
    this.lookupCounter += 1;
    return this.entries.get(scopedNodeId);
  }

  has(scopedNodeId: ScopedNodeId): boolean {
    this.lookupCounter += 1;
    return this.entries.has(scopedNodeId);
  }

  resolveByCompilerNodeId(compilerNodeId: CompilerNodeId): NodeEntry | undefined {
    this.lookupCounter += 1;
    const sid = this.compilerToScoped.get(compilerNodeId);
    return sid ? this.entries.get(sid) : undefined;
  }

  resolveByRendererInstanceId(rendererInstanceId: RendererInstanceId): NodeEntry | undefined {
    this.lookupCounter += 1;
    const sid = this.rendererToScoped.get(rendererInstanceId);
    return sid ? this.entries.get(sid) : undefined;
  }

  getActiveEvent(eventId: string): IndexedEventBindingRecord | undefined {
    this.lookupCounter += 1;
    return this.activeEvents.get(eventId);
  }

  getRevokedEventTombstone(eventId: string): RevokedEventTombstone | undefined {
    return this.revokedEvents.get(eventId);
  }

  getLastEvaluatedNodeRef(scopedNodeId: ScopedNodeId): EvaluatedUiNode | undefined {
    return this.latestRawRefs.get(scopedNodeId);
  }

  setRootOrder(nextRoots: readonly ScopedNodeId[]): void {
    this.rootOrder = [...nextRoots];
  }

  upsertEntry(
    entry: NodeEntry,
    runtimeRevision: number,
    faultHooks?: ReconcilerFaultInjectionHooks,
  ): void {
    const prev = this.entries.get(entry.scopedNodeId);
    if (prev) {
      if (prev.compilerNodeId !== entry.compilerNodeId) {
        this.compilerToScoped.delete(prev.compilerNodeId);
      }
      if (prev.rendererInstanceId !== entry.rendererInstanceId) {
        this.rendererToScoped.delete(prev.rendererInstanceId);
      }
      if (!faultHooks?.skipOldEventCleanup) {
        for (const oldEv of Object.values(prev.events)) {
          const stillPresent =
            entry.events[oldEv.eventName]?.eventId === oldEv.eventId &&
            entry.rendererInstanceId === prev.rendererInstanceId &&
            entry.mountedGeneration === prev.mountedGeneration;
          if (!stillPresent) {
            this.activeEvents.delete(oldEv.eventId);
            this.revokedEvents.set(
              oldEv.eventId,
              Object.freeze({
                eventId: oldEv.eventId,
                lastScopedNodeId: prev.scopedNodeId,
                lastRendererInstanceId: prev.rendererInstanceId,
                revokedAtGeneration: prev.mountedGeneration,
                revokedAtRevision: runtimeRevision,
              }),
            );
          }
        }
      }
    }

    this.entries.set(entry.scopedNodeId, entry);
    this.latestRawRefs.set(entry.scopedNodeId, entry.lastEvaluatedNodeRef);
    this.compilerToScoped.set(entry.compilerNodeId, entry.scopedNodeId);
    this.rendererToScoped.set(entry.rendererInstanceId, entry.scopedNodeId);

    for (const ev of Object.values(entry.events)) {
      this.revokedEvents.delete(ev.eventId);
      this.activeEvents.set(
        ev.eventId,
        Object.freeze({
          eventId: ev.eventId,
          eventName: ev.eventName,
          scopedNodeId: entry.scopedNodeId,
          rendererInstanceId: entry.rendererInstanceId,
          mountedGeneration: entry.mountedGeneration,
          runtimeRevision,
          deliveryMode: ev.deliveryMode,
          ready: ev.ready,
        }),
      );
    }
  }

  /**
   * Fast O(1) reference update when a retained NodeEntry has zero prop, text, event, child-order,
   * lifecycle, or interaction changes (zero NodeEntry cloning or secondary map writes).
   */
  refreshRetainedUnchangedEntry(
    prevEntry: NodeEntry,
    nextRawNode: EvaluatedUiNode,
  ): NodeEntry {
    this.latestRawRefs.set(prevEntry.scopedNodeId, nextRawNode);
    return prevEntry;
  }

  /**
   * Recursively disposes a subtree rooted at `scopedNodeId`, removing all descendant entries,
   * cleaning secondary maps, moving active event bindings to tombstones, and purging Tier C/D
   * interaction records.
   */
  removeSubtree(
    scopedNodeId: ScopedNodeId,
    runtimeRevision: number,
    arbiter: InteractionStateArbiter,
    faultHooks?: ReconcilerFaultInjectionHooks,
    disposedInstancesOut: RendererInstanceId[] = [],
    revokedEventsOut: string[] = [],
  ): {
    readonly removedNodeCount: number;
    readonly disposedRendererInstanceIds: readonly RendererInstanceId[];
    readonly revokedEventIds: readonly string[];
  } {
    const entry = this.entries.get(scopedNodeId);
    if (!entry) {
      return {
        removedNodeCount: 0,
        disposedRendererInstanceIds: [],
        revokedEventIds: [],
      };
    }

    let removedCount = 0;
    const visitRemove = (sid: ScopedNodeId): void => {
      const cur = this.entries.get(sid);
      if (!cur) return;
      for (const childId of cur.childOrder) {
        visitRemove(childId);
      }
      this.entries.delete(sid);
      this.latestRawRefs.delete(sid);
      if (this.compilerToScoped.get(cur.compilerNodeId) === sid) {
        this.compilerToScoped.delete(cur.compilerNodeId);
      }
      if (this.rendererToScoped.get(cur.rendererInstanceId) === sid) {
        this.rendererToScoped.delete(cur.rendererInstanceId);
      }
      disposedInstancesOut.push(cur.rendererInstanceId);

      if (!faultHooks?.skipOldEventCleanup) {
        for (const ev of Object.values(cur.events)) {
          this.activeEvents.delete(ev.eventId);
          revokedEventsOut.push(ev.eventId);
          this.revokedEvents.set(
            ev.eventId,
            Object.freeze({
              eventId: ev.eventId,
              lastScopedNodeId: cur.scopedNodeId,
              lastRendererInstanceId: cur.rendererInstanceId,
              revokedAtGeneration: cur.mountedGeneration,
              revokedAtRevision: runtimeRevision,
            }),
          );
        }
      }
      arbiter.deleteNodeRecord(sid);
      removedCount += 1;
    };

    visitRemove(scopedNodeId);
    return {
      removedNodeCount: removedCount,
      disposedRendererInstanceIds: disposedInstancesOut,
      revokedEventIds: revokedEventsOut,
    };
  }

  clearAll(faultHooks?: ReconcilerFaultInjectionHooks): void {
    if (faultHooks?.retainNodeIndexAfterDispose) {
      return;
    }
    this.entries.clear();
    this.latestRawRefs.clear();
    this.compilerToScoped.clear();
    this.rendererToScoped.clear();
    this.activeEvents.clear();
    this.revokedEvents.clear();
    this.rootOrder = [];
    this.lookupCounter = 0;
  }
}
