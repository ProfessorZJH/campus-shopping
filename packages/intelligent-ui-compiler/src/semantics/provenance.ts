/**
 * Unified Reactive Provenance Abstract Domain & `freshDepth` Copy-Depth Algebra.
 *
 * Complete TypeScript production implementation inheriting Phase 01 R2 static semantics:
 * - Tracks `REACTIVE_HANDLE` (multi-hop aliases), `CONTAINER_OF_HANDLE`, `REACTIVE_VALUE_REF(freshDepth)`,
 *   `PARAM_REF(paramIdx, viaValueProp, derefDepth, freshDepth)`, `FRESH_LOCAL_VALUE`, `LOCAL_PRIMITIVE`,
 *   and `UNKNOWN_REF`.
 * - Preserves lexical shadowing (`const x = { value: 1 }; x.value++` is local, never false-flagged).
 * - Distinguishes outer shallow copy mutation (`[...prices.value].sort(...)`, `freshDepth = 1 -> allowed`)
 *   from shared inner object mutation (`const copy = [...rows.value]; copy[0].price++`, `freshDepth 1 -> 0 -> rejected`).
 */

export type ReactiveSignalKind = 'state' | 'derived' | 'resource';

export type ProvenanceAtom =
  | { readonly kind: 'LOCAL_PRIMITIVE' }
  | { readonly kind: 'FRESH_LOCAL_VALUE' }
  | { readonly kind: 'UNKNOWN_REF'; readonly freshDepth: number }
  | {
      readonly kind: 'REACTIVE_HANDLE';
      readonly signalName: string;
      readonly signalKind: ReactiveSignalKind;
    }
  | {
      readonly kind: 'CONTAINER_OF_HANDLE';
      readonly signalName: string;
      readonly signalKind: ReactiveSignalKind;
      readonly freshDepth: number;
    }
  | {
      readonly kind: 'REACTIVE_VALUE_REF';
      readonly signalName: string;
      readonly signalKind: ReactiveSignalKind;
      readonly freshDepth: number;
    }
  | {
      readonly kind: 'PARAM_REF';
      readonly paramIdx: number;
      readonly viaValueProp: boolean;
      readonly derefDepth: number;
      readonly freshDepth: number;
    };

export type Provenance =
  | ProvenanceAtom
  | { readonly kind: 'UNION'; readonly members: readonly ProvenanceAtom[] };

export const PROV_PRIMITIVE: ProvenanceAtom = Object.freeze({ kind: 'LOCAL_PRIMITIVE' });
export const PROV_FRESH_LOCAL: ProvenanceAtom = Object.freeze({ kind: 'FRESH_LOCAL_VALUE' });
export const PROV_UNKNOWN: ProvenanceAtom = Object.freeze({ kind: 'UNKNOWN_REF', freshDepth: 0 });

export function makeReactiveHandle(signalName: string, signalKind: ReactiveSignalKind): ProvenanceAtom {
  return { kind: 'REACTIVE_HANDLE', signalName, signalKind };
}

export function makeContainerOfHandle(
  signalName: string,
  signalKind: ReactiveSignalKind,
  freshDepth = 1,
): ProvenanceAtom {
  return { kind: 'CONTAINER_OF_HANDLE', signalName, signalKind, freshDepth };
}

export function makeReactiveValue(
  signalName: string,
  signalKind: ReactiveSignalKind,
  freshDepth = 0,
): ProvenanceAtom {
  return { kind: 'REACTIVE_VALUE_REF', signalName, signalKind, freshDepth };
}

export function makeParamRef(
  paramIdx: number,
  viaValueProp = false,
  derefDepth = 0,
  freshDepth = 0,
): ProvenanceAtom {
  return { kind: 'PARAM_REF', paramIdx, viaValueProp, derefDepth, freshDepth };
}

export function makeUnknownRef(freshDepth = 0): ProvenanceAtom {
  return freshDepth === 0 ? PROV_UNKNOWN : { kind: 'UNKNOWN_REF', freshDepth };
}

export function atomKey(a: ProvenanceAtom | null | undefined): string {
  if (!a) return 'P';
  switch (a.kind) {
    case 'REACTIVE_HANDLE':
      return `RH:${a.signalName}:${a.signalKind}`;
    case 'CONTAINER_OF_HANDLE':
      return `CH:${a.signalName}:${a.signalKind}:${a.freshDepth}`;
    case 'REACTIVE_VALUE_REF':
      return `RV:${a.signalName}:${a.signalKind}:${a.freshDepth}`;
    case 'PARAM_REF':
      return `PR:${a.paramIdx}:${a.viaValueProp ? 1 : 0}:${a.derefDepth}:${a.freshDepth}`;
    case 'UNKNOWN_REF':
      return `U:${a.freshDepth}`;
    case 'FRESH_LOCAL_VALUE':
      return 'FL';
    case 'LOCAL_PRIMITIVE':
      return 'P';
  }
}

export function flattenProv(p: Provenance | null | undefined): readonly ProvenanceAtom[] {
  if (!p) return [PROV_PRIMITIVE];
  if (p.kind === 'UNION') return p.members;
  return [p];
}

export function joinProvenance(...provs: Array<Provenance | null | undefined>): Provenance {
  const map = new Map<string, ProvenanceAtom>();
  let hasFresh = false;
  for (const p of provs) {
    if (!p) continue;
    for (const a of flattenProv(p)) {
      if (a.kind === 'LOCAL_PRIMITIVE') continue;
      if (a.kind === 'FRESH_LOCAL_VALUE') {
        hasFresh = true;
        continue;
      }
      const k = atomKey(a);
      if (!map.has(k)) map.set(k, a);
    }
  }
  if (map.size === 0) return hasFresh ? PROV_FRESH_LOCAL : PROV_PRIMITIVE;
  if (map.size === 1) {
    const first = map.values().next().value;
    return first ?? PROV_PRIMITIVE;
  }
  return { kind: 'UNION', members: Array.from(map.values()).slice(0, 8) };
}

export function provFingerprint(p: Provenance): string {
  return flattenProv(p).map(atomKey).sort().join('|');
}

export function stepMemberProv(prov: Provenance, memberKey: string | null = null): Provenance {
  if (memberKey === 'length') return PROV_PRIMITIVE;
  const out: Provenance[] = [];
  for (const a of flattenProv(prov)) {
    if (a.kind === 'REACTIVE_HANDLE') {
      if (memberKey === 'value' || a.signalKind === 'resource') {
        out.push(makeReactiveValue(a.signalName, a.signalKind, 0));
      } else {
        out.push(PROV_UNKNOWN);
      }
    } else if (a.kind === 'CONTAINER_OF_HANDLE') {
      if (a.freshDepth <= 1) {
        out.push(makeReactiveHandle(a.signalName, a.signalKind));
      } else {
        out.push(makeContainerOfHandle(a.signalName, a.signalKind, a.freshDepth - 1));
      }
    } else if (a.kind === 'REACTIVE_VALUE_REF') {
      out.push(makeReactiveValue(a.signalName, a.signalKind, Math.max(0, a.freshDepth - 1)));
    } else if (a.kind === 'PARAM_REF') {
      if (memberKey === 'value' && !a.viaValueProp && a.derefDepth === 0 && a.freshDepth === 0) {
        out.push(makeParamRef(a.paramIdx, true, 0, 0));
      } else if (a.freshDepth > 0) {
        out.push(
          makeParamRef(
            a.paramIdx,
            a.viaValueProp,
            Math.min(3, a.derefDepth + 1),
            a.freshDepth - 1,
          ),
        );
      } else {
        out.push(makeParamRef(a.paramIdx, a.viaValueProp, Math.min(3, a.derefDepth + 1), 0));
      }
    } else if (a.kind === 'UNKNOWN_REF') {
      out.push(makeUnknownRef(Math.max(0, a.freshDepth - 1)));
    } else if (a.kind === 'FRESH_LOCAL_VALUE') {
      out.push(PROV_FRESH_LOCAL);
    } else {
      out.push(PROV_PRIMITIVE);
    }
  }
  return joinProvenance(...out);
}

export function wrapShallowCopyProv(prov: Provenance): Provenance {
  const out: Provenance[] = [];
  for (const a of flattenProv(prov)) {
    if (a.kind === 'REACTIVE_HANDLE') {
      out.push(makeContainerOfHandle(a.signalName, a.signalKind, 1));
    } else if (a.kind === 'CONTAINER_OF_HANDLE') {
      out.push(makeContainerOfHandle(a.signalName, a.signalKind, Math.min(2, a.freshDepth + 1)));
    } else if (a.kind === 'REACTIVE_VALUE_REF') {
      out.push(makeReactiveValue(a.signalName, a.signalKind, Math.min(2, a.freshDepth + 1)));
    } else if (a.kind === 'PARAM_REF') {
      out.push(makeParamRef(a.paramIdx, a.viaValueProp, a.derefDepth, Math.min(2, a.freshDepth + 1)));
    } else if (a.kind === 'UNKNOWN_REF') {
      out.push(makeUnknownRef(Math.min(2, a.freshDepth + 1)));
    } else {
      out.push(PROV_FRESH_LOCAL);
    }
  }
  return joinProvenance(...out);
}

export function instantiateReturnProv(
  retProv: Provenance,
  argProvs: readonly Provenance[],
): Provenance {
  const out: Provenance[] = [];
  for (const a of flattenProv(retProv)) {
    if (a.kind !== 'PARAM_REF') {
      out.push(a);
      continue;
    }
    let cur: Provenance = argProvs[a.paramIdx] ?? PROV_PRIMITIVE;
    if (a.viaValueProp) cur = stepMemberProv(cur, 'value');
    for (let d = 0; d < a.derefDepth; d += 1) cur = stepMemberProv(cur, null);
    for (let f = 0; f < a.freshDepth; f += 1) cur = wrapShallowCopyProv(cur);
    out.push(cur);
  }
  return joinProvenance(...out);
}

export interface ReactiveWriteFinding {
  readonly signalName: string;
  readonly signalKind: ReactiveSignalKind;
  readonly detail: string;
}

export interface ParamWriteFinding {
  readonly paramIdx: number;
  readonly effectKind: 'handle_value' | 'depth';
  readonly depth: number;
}

export interface WriteInspectionResult {
  readonly reactiveWrites: readonly ReactiveWriteFinding[];
  readonly paramWrites: readonly ParamWriteFinding[];
  readonly writesUnknown: boolean;
}

export function inspectWriteOnProvenance(
  objProv: Provenance,
  propKey: string | null = null,
): WriteInspectionResult {
  const reactiveWrites: ReactiveWriteFinding[] = [];
  const paramWrites: ParamWriteFinding[] = [];
  let writesUnknown = false;

  for (const a of flattenProv(objProv)) {
    if (a.kind === 'REACTIVE_HANDLE') {
      reactiveWrites.push({
        signalName: a.signalName,
        signalKind: a.signalKind,
        detail: propKey ? `handle "${a.signalName}.${propKey}"` : `handle "${a.signalName}"`,
      });
    } else if (a.kind === 'CONTAINER_OF_HANDLE') {
      if (a.freshDepth === 0) {
        reactiveWrites.push({
          signalName: a.signalName,
          signalKind: a.signalKind,
          detail: `handle "${a.signalName}"`,
        });
      }
    } else if (a.kind === 'REACTIVE_VALUE_REF') {
      if (a.freshDepth === 0) {
        reactiveWrites.push({
          signalName: a.signalName,
          signalKind: a.signalKind,
          detail: propKey ? `"${a.signalName}.value" property "${propKey}"` : `"${a.signalName}.value"`,
        });
      }
    } else if (a.kind === 'PARAM_REF') {
      if (a.viaValueProp) {
        if (a.freshDepth === 0) {
          paramWrites.push({ paramIdx: a.paramIdx, effectKind: 'handle_value', depth: 0 });
        }
      } else if (propKey === 'value' && a.derefDepth === 0 && a.freshDepth === 0) {
        paramWrites.push({ paramIdx: a.paramIdx, effectKind: 'handle_value', depth: 0 });
        paramWrites.push({ paramIdx: a.paramIdx, effectKind: 'depth', depth: 0 });
      } else if (a.freshDepth === 0) {
        paramWrites.push({ paramIdx: a.paramIdx, effectKind: 'depth', depth: a.derefDepth });
      }
    } else if (a.kind === 'UNKNOWN_REF' && a.freshDepth === 0) {
      writesUnknown = true;
    }
  }
  return { reactiveWrites, paramWrites, writesUnknown };
}
