/**
 * Parameter-Sensitive Scoped Function Call-Graph & Bounded Monotonic Fixed-Point Engine.
 *
 * Implements Phase 01 R1 (P01-02) + R2 reactive provenance call-graph summaries for Phase 02:
 * - Tracks direct & transitive state mutations, `batch()` calls, unprovable dynamic calls,
 *   reactive `.value` read dependencies, return provenances, returned closure factories,
 *   and per-parameter mutation summaries (`mutatesHandleValue` + `mutatedDepths ⊆ {0,1,2,3}`).
 * - Guaranteed finite-step termination (`MAX_ITER = 64`) even on mutually recursive cycles
 *   with parameter swapping (`f(a,b) -> g(b,a)`).
 */

import {
  flattenProv,
  instantiateReturnProv,
  joinProvenance,
  PROV_PRIMITIVE,
  provFingerprint,
  type Provenance,
  type ReactiveSignalKind,
} from './provenance.js';

export interface ParamEffectSummary {
  mutatesHandleValue: boolean;
  readonly mutatedDepths: Set<number>;
  readsParam: boolean;
  chainHint: string | null;
}

export interface MutatedSignalRecord {
  readonly signalKind: ReactiveSignalKind;
  readonly chain: readonly string[];
}

export interface ForwardCallEdge {
  readonly calleeFnId: string;
  readonly calleeName: string;
  readonly argProvs: readonly Provenance[];
}

export interface CallReturnEdge {
  readonly calleeFnId: string;
  readonly argProvs: readonly Provenance[];
}

export interface FunctionGraphRecord {
  readonly fnId: string;
  readonly name: string;
  readonly scopeId: string;
  readonly paramCount: number;
  readonly directMutatedSignals: Map<string, MutatedSignalRecord>;
  readonly mutatedSignals: Map<string, MutatedSignalRecord>;
  directMutatesState: boolean;
  directCallsBatch: boolean;
  directUnprovableDynamic: boolean;
  readonly callees: Set<string>;
  readonly forwardCalls: ForwardCallEdge[];
  readonly paramEffects: ParamEffectSummary[];
  readonly directReturnProvs: Provenance[];
  readonly callReturnRefs: CallReturnEdge[];
  returnedFnId: string | null;
  returnProv: Provenance;
  mutatesState: boolean;
  callsBatch: boolean;
  unprovableDynamic: boolean;
  mutationChain: readonly string[] | null;
  readonly reactiveReadDeps: Set<string>;
}

export type ArgEffectViolation =
  | {
      readonly kind: 'reactive_write';
      readonly signalName: string;
      readonly signalKind: ReactiveSignalKind;
      readonly chain: string;
    }
  | {
      readonly kind: 'unknown_write';
      readonly chain: string;
    };

export function addMutatedSignal(
  map: Map<string, MutatedSignalRecord>,
  signalName: string,
  signalKind: ReactiveSignalKind,
  chain: readonly string[],
): boolean {
  if (!map.has(signalName)) {
    map.set(signalName, { signalKind, chain });
    return true;
  }
  return false;
}

export function recordParamEffect(
  fnRec: FunctionGraphRecord,
  paramIdx: number,
  effectKind: 'handle_value' | 'depth',
  depth: number,
  chainHint: string | null,
): boolean {
  if (paramIdx < 0 || paramIdx >= fnRec.paramEffects.length) return false;
  const eff = fnRec.paramEffects[paramIdx];
  let changed = false;
  if (effectKind === 'handle_value') {
    if (!eff.mutatesHandleValue) {
      eff.mutatesHandleValue = true;
      eff.chainHint = chainHint ?? eff.chainHint;
      changed = true;
    }
  } else {
    const clamped = Math.max(0, Math.min(3, depth));
    if (!eff.mutatedDepths.has(clamped)) {
      eff.mutatedDepths.add(clamped);
      eff.chainHint = chainHint ?? eff.chainHint;
      changed = true;
    }
  }
  return changed;
}

export function evaluateArgAgainstParamEffect(
  argProv: Provenance,
  paramEff: ParamEffectSummary | undefined,
  calleeName: string,
  paramIdx: number,
): readonly ArgEffectViolation[] {
  const violations: ArgEffectViolation[] = [];
  if (!paramEff) return violations;
  const hasHandleWrite = paramEff.mutatesHandleValue;
  const depths = Array.from(paramEff.mutatedDepths);
  if (!hasHandleWrite && depths.length === 0) return violations;
  const suffix = paramEff.chainHint
    ? `${calleeName}(param#${paramIdx}) -> ${paramEff.chainHint}`
    : `${calleeName}(param#${paramIdx})`;

  for (const a of flattenProv(argProv)) {
    if (a.kind === 'REACTIVE_HANDLE') {
      violations.push({
        kind: 'reactive_write',
        signalName: a.signalName,
        signalKind: a.signalKind,
        chain: `${suffix} <- handle "${a.signalName}"`,
      });
    } else if (a.kind === 'CONTAINER_OF_HANDLE') {
      if (depths.some((d) => d >= a.freshDepth)) {
        violations.push({
          kind: 'reactive_write',
          signalName: a.signalName,
          signalKind: a.signalKind,
          chain: `${suffix} <- handle container "${a.signalName}"`,
        });
      }
    } else if (a.kind === 'REACTIVE_VALUE_REF') {
      const hitsLiveLayer =
        (a.freshDepth === 0 && hasHandleWrite) || depths.some((d) => d >= a.freshDepth);
      if (hitsLiveLayer) {
        violations.push({
          kind: 'reactive_write',
          signalName: a.signalName,
          signalKind: a.signalKind,
          chain: `${suffix} <- ${
            a.freshDepth === 0
              ? `${a.signalName}.value`
              : `shallowCopy(${a.signalName}.value, freshDepth=${a.freshDepth})`
          }`,
        });
      }
    } else if (a.kind === 'UNKNOWN_REF') {
      const hitsUnknown =
        (a.freshDepth === 0 && hasHandleWrite) || depths.some((d) => d >= a.freshDepth);
      if (hitsUnknown) {
        violations.push({
          kind: 'unknown_write',
          chain: `${suffix} <- unknown reference`,
        });
      }
    }
  }
  return violations;
}

export class ScopedCallGraph {
  private readonly records = new Map<string, FunctionGraphRecord>();
  private fnSeq = 0;

  get size(): number {
    return this.records.size;
  }

  get(fnId: string): FunctionGraphRecord | undefined {
    return this.records.get(fnId);
  }

  createRecord(name: string, scopeId: string, paramCount = 0): FunctionGraphRecord {
    this.fnSeq += 1;
    const fnId = `fn#${this.fnSeq}`;
    const paramEffects: ParamEffectSummary[] = Array.from({ length: paramCount }, () => ({
      mutatesHandleValue: false,
      mutatedDepths: new Set<number>(),
      readsParam: false,
      chainHint: null,
    }));
    const rec: FunctionGraphRecord = {
      fnId,
      name,
      scopeId,
      paramCount,
      directMutatedSignals: new Map(),
      mutatedSignals: new Map(),
      directMutatesState: false,
      directCallsBatch: false,
      directUnprovableDynamic: false,
      callees: new Set(),
      forwardCalls: [],
      paramEffects,
      directReturnProvs: [],
      callReturnRefs: [],
      returnedFnId: null,
      returnProv: PROV_PRIMITIVE,
      mutatesState: false,
      callsBatch: false,
      unprovableDynamic: false,
      mutationChain: null,
      reactiveReadDeps: new Set(),
    };
    this.records.set(fnId, rec);
    return rec;
  }

  /**
   * Runs bounded monotonic fixed-point propagation ONLY over the target subset of newly added
   * or transitively affected function records (avoiding full historical graph walks on unrelated blocks).
   */
  propagateFixedPoint(targetFnIds?: readonly string[]): number {
    const activeRecords: FunctionGraphRecord[] = targetFnIds
      ? targetFnIds
          .map((id) => this.records.get(id))
          .filter((r): r is FunctionGraphRecord => r !== undefined)
      : Array.from(this.records.values());

    if (activeRecords.length === 0) return 0;

    let stepsVisited = 0;
    for (const rec of activeRecords) {
      stepsVisited += 1;
      for (const [sig, info] of rec.directMutatedSignals.entries()) {
        addMutatedSignal(rec.mutatedSignals, sig, info.signalKind, info.chain);
      }
      if (rec.directMutatesState && !rec.mutatesState) {
        rec.mutatesState = true;
        rec.mutationChain = rec.mutationChain ?? [rec.name];
      }
      if (rec.directCallsBatch) rec.callsBatch = true;
      if (rec.directUnprovableDynamic) rec.unprovableDynamic = true;
      if (rec.directReturnProvs.length > 0) {
        rec.returnProv = joinProvenance(rec.returnProv, ...rec.directReturnProvs);
      }
    }

    let changed = true;
    let iter = 0;
    const MAX_ITER = 64;
    while (changed && iter < MAX_ITER) {
      changed = false;
      iter += 1;
      for (const rec of activeRecords) {
        stepsVisited += 1;
        for (const cr of rec.callReturnRefs) {
          const callee = this.records.get(cr.calleeFnId);
          if (!callee) continue;
          const inst = instantiateReturnProv(callee.returnProv, cr.argProvs);
          const before = provFingerprint(rec.returnProv);
          rec.returnProv = joinProvenance(rec.returnProv, inst);
          if (provFingerprint(rec.returnProv) !== before) changed = true;
        }

        for (const calleeId of rec.callees) {
          const callee = this.records.get(calleeId);
          if (!callee) continue;
          for (const [sig, info] of callee.mutatedSignals.entries()) {
            if (addMutatedSignal(rec.mutatedSignals, sig, info.signalKind, [rec.name, ...info.chain])) {
              changed = true;
            }
          }
          if (callee.mutatesState && !rec.mutatesState) {
            rec.mutatesState = true;
            rec.mutationChain = [rec.name, ...(callee.mutationChain ?? [callee.name])];
            changed = true;
          }
          if (callee.callsBatch && !rec.callsBatch) {
            rec.callsBatch = true;
            changed = true;
          }
          if (callee.unprovableDynamic && !rec.unprovableDynamic) {
            rec.unprovableDynamic = true;
            changed = true;
          }
          for (const dep of callee.reactiveReadDeps) {
            if (!rec.reactiveReadDeps.has(dep)) {
              rec.reactiveReadDeps.add(dep);
              changed = true;
            }
          }
        }

        for (const fc of rec.forwardCalls) {
          const callee = this.records.get(fc.calleeFnId);
          if (!callee) continue;
          for (let j = 0; j < fc.argProvs.length; j += 1) {
            const calleeEff = callee.paramEffects[j];
            if (!calleeEff) continue;
            const hasHandleW = calleeEff.mutatesHandleValue;
            const depths = Array.from(calleeEff.mutatedDepths);
            if (!hasHandleW && depths.length === 0) continue;

            const argProv = fc.argProvs[j];
            const viaHint = calleeEff.chainHint
              ? `${callee.name}(param#${j}) -> ${calleeEff.chainHint}`
              : `${callee.name}(param#${j})`;

            const argViolations = evaluateArgAgainstParamEffect(argProv, calleeEff, callee.name, j);
            for (const v of argViolations) {
              if (v.kind === 'reactive_write') {
                if (addMutatedSignal(rec.mutatedSignals, v.signalName, v.signalKind, [rec.name, v.chain])) {
                  changed = true;
                }
                if (!rec.mutatesState) {
                  rec.mutatesState = true;
                  rec.mutationChain = [rec.name, v.chain];
                  changed = true;
                }
              } else if (v.kind === 'unknown_write' && !rec.unprovableDynamic) {
                rec.unprovableDynamic = true;
                changed = true;
              }
            }

            for (const a of flattenProv(argProv)) {
              if (a.kind !== 'PARAM_REF') continue;
              if (a.viaValueProp) {
                const hitsVal =
                  (a.freshDepth === 0 && hasHandleW) || depths.some((d) => d >= a.freshDepth);
                if (hitsVal) {
                  if (recordParamEffect(rec, a.paramIdx, 'handle_value', 0, viaHint)) changed = true;
                }
              } else {
                if (hasHandleW && a.derefDepth === 0 && a.freshDepth === 0) {
                  if (recordParamEffect(rec, a.paramIdx, 'handle_value', 0, viaHint)) changed = true;
                }
                for (const d of depths) {
                  if (d >= a.freshDepth) {
                    if (recordParamEffect(rec, a.paramIdx, 'depth', a.derefDepth + d, viaHint)) {
                      changed = true;
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
    return stepsVisited;
  }

  clear(): void {
    this.records.clear();
    this.fnSeq = 0;
  }
}
