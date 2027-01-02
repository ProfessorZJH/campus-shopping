/**
 * Phase 03 Reactive Dependency Graph & Topological Selective Recompute Planner (`dependencyGraph.ts`).
 *
 * Uses Phase 02 `DerivedDeclarationDescriptor` and `ProgramDependency` edges to:
 * 1. Update ONLY affected `derived` slots in strict topological order (Kahn's algorithm).
 * 2. Detect cyclic derived dependencies (`IUI-RT-DEP-003`).
 * 3. Identify ONLY affected `prop_expression` and `render_expression` fragments when a subset of
 *    `state`, `derived`, or `resource` slots change—preventing unrelated UI blocks from re-evaluating.
 */

import type {
  DerivedDeclarationDescriptor,
  ProgramDependency,
} from '@campus-shopping/intelligent-ui-compiler';

export interface TopologicalDerivedPlan {
  readonly ok: boolean;
  readonly orderedDerivedIds: readonly string[];
  readonly skippedDerivedIds: readonly string[];
  readonly cycleDetected: boolean;
  readonly cycleParticipantIds: readonly string[];
}

export class ReactiveDependencyGraph {
  private readonly derivedDepsById = new Map<string, readonly string[]>();
  private readonly downstreamDerivedBySource = new Map<string, Set<string>>();
  private readonly downstreamConsumersBySource = new Map<string, Set<string>>();

  registerDerived(decl: DerivedDeclarationDescriptor): void {
    const prev = this.derivedDepsById.get(decl.derivedDeclarationId);
    if (prev) {
      for (const up of prev) {
        this.downstreamDerivedBySource.get(up)?.delete(decl.derivedDeclarationId);
      }
    }
    const deps = [...decl.dependencies];
    this.derivedDepsById.set(decl.derivedDeclarationId, deps);
    for (const up of deps) {
      let set = this.downstreamDerivedBySource.get(up);
      if (!set) {
        set = new Set<string>();
        this.downstreamDerivedBySource.set(up, set);
      }
      set.add(decl.derivedDeclarationId);
    }
  }

  addProgramDependency(dep: ProgramDependency): void {
    if (
      dep.kind === 'reads_state' ||
      dep.kind === 'reads_derived' ||
      dep.kind === 'reads_resource' ||
      dep.kind === 'binds_state'
    ) {
      let set = this.downstreamConsumersBySource.get(dep.toId);
      if (!set) {
        set = new Set<string>();
        this.downstreamConsumersBySource.set(dep.toId, set);
      }
      set.add(dep.fromId);
    }
  }

  removeConsumer(consumerId: string): void {
    for (const set of this.downstreamConsumersBySource.values()) {
      set.delete(consumerId);
    }
  }

  get totalDerivedCount(): number {
    return this.derivedDepsById.size;
  }

  /**
   * Computes a topological ordering over ONLY the `derived` nodes transitively reachable from
   * `dirtySourceIds` (or all registered `derived` nodes when `recomputeAll === true`).
   */
  planDerivedRecomputation(
    dirtySourceIds: Iterable<string>,
    recomputeAll = false,
  ): TopologicalDerivedPlan {
    const reachable = new Set<string>();
    if (recomputeAll) {
      for (const did of this.derivedDepsById.keys()) {
        reachable.add(did);
      }
    } else {
      const queue: string[] = Array.from(dirtySourceIds);
      while (queue.length > 0) {
        const src = queue.shift()!;
        const down = this.downstreamDerivedBySource.get(src);
        if (!down) continue;
        for (const did of down) {
          if (!reachable.has(did)) {
            reachable.add(did);
            queue.push(did);
          }
        }
      }
    }

    const skipped: string[] = [];
    for (const did of this.derivedDepsById.keys()) {
      if (!reachable.has(did)) {
        skipped.push(did);
      }
    }

    if (reachable.size === 0) {
      return Object.freeze({
        ok: true,
        orderedDerivedIds: Object.freeze([]),
        skippedDerivedIds: Object.freeze(skipped),
        cycleDetected: false,
        cycleParticipantIds: Object.freeze([]),
      });
    }

    // Kahn's topological sort restricted to `reachable` derived nodes
    const inDegree = new Map<string, number>();
    for (const did of reachable) {
      let deg = 0;
      const ups = this.derivedDepsById.get(did) ?? [];
      for (const up of ups) {
        if (up === did) {
          return Object.freeze({
            ok: false,
            orderedDerivedIds: Object.freeze([]),
            skippedDerivedIds: Object.freeze(skipped),
            cycleDetected: true,
            cycleParticipantIds: Object.freeze([did]),
          });
        }
        if (reachable.has(up)) {
          deg += 1;
        }
      }
      inDegree.set(did, deg);
    }

    const readyQueue: string[] = [];
    for (const [did, deg] of inDegree.entries()) {
      if (deg === 0) {
        readyQueue.push(did);
      }
    }

    const ordered: string[] = [];
    while (readyQueue.length > 0) {
      const cur = readyQueue.shift()!;
      ordered.push(cur);
      const down = this.downstreamDerivedBySource.get(cur);
      if (!down) continue;
      for (const nextId of down) {
        if (!reachable.has(nextId)) continue;
        const nextDeg = (inDegree.get(nextId) ?? 0) - 1;
        inDegree.set(nextId, nextDeg);
        if (nextDeg === 0) {
          readyQueue.push(nextId);
        }
      }
    }

    if (ordered.length !== reachable.size) {
      const cycleIds = Array.from(reachable).filter((id) => !ordered.includes(id));
      return Object.freeze({
        ok: false,
        orderedDerivedIds: Object.freeze(ordered),
        skippedDerivedIds: Object.freeze(skipped),
        cycleDetected: true,
        cycleParticipantIds: Object.freeze(cycleIds),
      });
    }

    return Object.freeze({
      ok: true,
      orderedDerivedIds: Object.freeze(ordered),
      skippedDerivedIds: Object.freeze(skipped),
      cycleDetected: false,
      cycleParticipantIds: Object.freeze([]),
    });
  }

  /**
   * Returns all fragment IDs and component node IDs directly consuming any of `changedReactiveIds`
   * (e.g. `dirtyStateIds` union `recomputedDerivedIds` union `updatedResourceIds`).
   */
  collectAffectedConsumerIds(changedReactiveIds: Iterable<string>): Set<string> {
    const affected = new Set<string>();
    for (const srcId of changedReactiveIds) {
      const consumers = this.downstreamConsumersBySource.get(srcId);
      if (consumers) {
        for (const cid of consumers) {
          affected.add(cid);
        }
      }
    }
    return affected;
  }

  clear(): void {
    this.derivedDepsById.clear();
    this.downstreamDerivedBySource.clear();
    this.downstreamConsumersBySource.clear();
  }
}
