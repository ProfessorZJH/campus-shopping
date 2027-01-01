/**
 * Registry-SSOT Static & Dynamic Component Prop Type Inference Engine.
 *
 * Strictly driven by `component-registry.json` (zero hardcoding for test counterexamples).
 * Distinguishes `STATIC_VALID`, `STATIC_INVALID`, `RUNTIME_VALIDATION_REQUIRED`, and `NOT_APPLICABLE`.
 */

import type { ComponentContract, PropContract } from '../registry/componentRegistry.js';
import type { DiagnosticCode, StaticTypeStatus } from '../types/ast.js';

export interface InferredStaticType {
  readonly kind:
    | 'number'
    | 'string'
    | 'boolean'
    | 'null'
    | 'undefined'
    | 'array'
    | 'object'
    | 'function'
    | 'state_signal'
    | 'resource_handle'
    | 'union'
    | 'unknown';
  readonly literalValue?: string | number | boolean | null;
  readonly stateInitType?: InferredStaticType;
  readonly members?: readonly InferredStaticType[];
}

export interface EstreeLikeNode {
  readonly type: string;
  readonly start: number;
  readonly end: number;
  readonly [key: string]: unknown;
}

export interface SymbolLookupEntry {
  readonly level: 'local' | 'block' | 'document' | 'builtin';
  readonly info: {
    readonly kind: string;
    readonly initStaticType?: InferredStaticType | null;
    readonly fnId?: string;
  };
}

export function getStaticMemberKey(memberNode: EstreeLikeNode): string | null {
  const computed = Boolean(memberNode.computed);
  const prop = memberNode.property as EstreeLikeNode | undefined;
  if (!prop) return null;
  if (!computed && prop.type === 'Identifier' && typeof prop.name === 'string') {
    return prop.name;
  }
  if (computed && prop.type === 'Literal' && typeof prop.value === 'string') {
    return prop.value;
  }
  if (
    computed &&
    prop.type === 'TemplateLiteral' &&
    Array.isArray(prop.expressions) &&
    prop.expressions.length === 0 &&
    Array.isArray(prop.quasis) &&
    prop.quasis.length === 1
  ) {
    const q0 = prop.quasis[0] as { value?: { cooked?: string } };
    return typeof q0.value?.cooked === 'string' ? q0.value.cooked : null;
  }
  return null;
}

export function inferStaticExprType(
  node: EstreeLikeNode | null | undefined,
  lookupFn?: (name: string) => SymbolLookupEntry | null,
): InferredStaticType {
  if (!node) return { kind: 'unknown' };
  switch (node.type) {
    case 'Literal': {
      const val = node.value;
      if (val === null) return { kind: 'null', literalValue: null };
      if (typeof val === 'number') return { kind: 'number', literalValue: val };
      if (typeof val === 'string') return { kind: 'string', literalValue: val };
      if (typeof val === 'boolean') return { kind: 'boolean', literalValue: val };
      return { kind: 'unknown' };
    }
    case 'TemplateLiteral': {
      const exprs = (node.expressions as EstreeLikeNode[] | undefined) ?? [];
      const quasis = (node.quasis as Array<{ value?: { cooked?: string } }> | undefined) ?? [];
      if (exprs.length === 0 && quasis.length === 1 && typeof quasis[0].value?.cooked === 'string') {
        return { kind: 'string', literalValue: quasis[0].value.cooked };
      }
      return { kind: 'string' };
    }
    case 'UnaryExpression': {
      const op = String(node.operator ?? '');
      const arg = node.argument as EstreeLikeNode | undefined;
      if (op === '-' || op === '+' || op === '~') {
        const inner = inferStaticExprType(arg, lookupFn);
        if (inner.kind === 'number' && typeof inner.literalValue === 'number' && op === '-') {
          return { kind: 'number', literalValue: -inner.literalValue };
        }
        return { kind: 'number' };
      }
      if (op === '!') return { kind: 'boolean' };
      if (op === 'typeof') return { kind: 'string' };
      if (op === 'void') return { kind: 'undefined' };
      return { kind: 'unknown' };
    }
    case 'BinaryExpression': {
      const op = String(node.operator ?? '');
      if (['-', '*', '/', '%', '**', '<<', '>>', '>>>', '&', '|', '^'].includes(op)) {
        return { kind: 'number' };
      }
      if (['==', '!=', '===', '!==', '<', '<=', '>', '>=', 'in', 'instanceof'].includes(op)) {
        return { kind: 'boolean' };
      }
      if (op === '+') {
        const l = inferStaticExprType(node.left as EstreeLikeNode, lookupFn);
        const r = inferStaticExprType(node.right as EstreeLikeNode, lookupFn);
        if (l.kind === 'string' || r.kind === 'string') return { kind: 'string' };
        if (l.kind === 'number' && r.kind === 'number') return { kind: 'number' };
        return { kind: 'unknown' };
      }
      return { kind: 'unknown' };
    }
    case 'LogicalExpression': {
      const op = String(node.operator ?? '');
      const l = inferStaticExprType(node.left as EstreeLikeNode, lookupFn);
      const r = inferStaticExprType(node.right as EstreeLikeNode, lookupFn);
      if (l.kind === r.kind && l.kind !== 'unknown') return { kind: l.kind };
      if (op === '??' && (l.kind === 'null' || l.kind === 'undefined')) return r;
      return { kind: 'unknown' };
    }
    case 'ConditionalExpression': {
      const c = inferStaticExprType(node.consequent as EstreeLikeNode, lookupFn);
      const a = inferStaticExprType(node.alternate as EstreeLikeNode, lookupFn);
      return { kind: 'union', members: [c, a] };
    }
    case 'ArrayExpression':
      return { kind: 'array' };
    case 'ObjectExpression':
      return { kind: 'object' };
    case 'ArrowFunctionExpression':
    case 'FunctionExpression':
      return { kind: 'function' };
    case 'Identifier': {
      const nm = String(node.name ?? '');
      if (nm === 'undefined') return { kind: 'undefined' };
      if (nm === 'NaN' || nm === 'Infinity') return { kind: 'number' };
      if (lookupFn) {
        const sym = lookupFn(nm);
        if (sym) {
          if (sym.info.kind === 'state') {
            return {
              kind: 'state_signal',
              stateInitType: sym.info.initStaticType ?? { kind: 'unknown' },
            };
          }
          if (sym.info.kind === 'resource') return { kind: 'resource_handle' };
          if (sym.info.kind === 'function') return { kind: 'function' };
          if (sym.info.kind === 'const' && sym.info.initStaticType) {
            return sym.info.initStaticType;
          }
        }
      }
      return { kind: 'unknown' };
    }
    case 'MemberExpression': {
      const k = getStaticMemberKey(node);
      if (k === 'length') return { kind: 'number' };
      return { kind: 'unknown' };
    }
    case 'CallExpression': {
      const callee = node.callee as EstreeLikeNode | undefined;
      if (!callee) return { kind: 'unknown' };
      if (callee.type === 'Identifier') {
        const cname = String(callee.name ?? '');
        if (['Number', 'parseInt', 'parseFloat'].includes(cname)) return { kind: 'number' };
        if (cname === 'String') return { kind: 'string' };
        if (cname === 'Boolean') return { kind: 'boolean' };
      }
      if (callee.type === 'MemberExpression') {
        const k = getStaticMemberKey(callee);
        const obj = callee.object as EstreeLikeNode | undefined;
        if (obj?.type === 'Identifier') {
          const oname = String(obj.name ?? '');
          if (oname === 'Math') return { kind: 'number' };
          if (oname === 'Array' && k === 'isArray') return { kind: 'boolean' };
          if (oname === 'Array' && (k === 'from' || k === 'of')) return { kind: 'array' };
          if (oname === 'Object' && k && ['keys', 'values', 'entries'].includes(k)) return { kind: 'array' };
          if (oname === 'JSON' && k === 'stringify') return { kind: 'string' };
        }
        if (k && ['toFixed', 'join', 'trim', 'toLowerCase', 'toUpperCase', 'replace', 'replaceAll', 'padStart', 'padEnd'].includes(k)) {
          return { kind: 'string' };
        }
        if (k && ['map', 'filter', 'slice', 'concat', 'flat', 'flatMap', 'split', 'toSorted', 'toReversed'].includes(k)) {
          return { kind: 'array' };
        }
        if (k && ['includes', 'some', 'every', 'startsWith', 'endsWith'].includes(k)) {
          return { kind: 'boolean' };
        }
      }
      return { kind: 'unknown' };
    }
    default:
      return { kind: 'unknown' };
  }
}

export interface PropTypeValidationOutcome {
  readonly status: StaticTypeStatus;
  readonly code: DiagnosticCode | null;
  readonly reason: string | null;
}

export function validatePropStaticType(
  propDef: PropContract | null | undefined,
  compContract: ComponentContract | null | undefined,
  inferred: InferredStaticType | null | undefined,
): PropTypeValidationOutcome {
  if (!propDef || !inferred) return { status: 'NOT_APPLICABLE', code: null, reason: null };

  if (inferred.kind === 'union' && Array.isArray(inferred.members)) {
    const subResults = inferred.members.map((m) => validatePropStaticType(propDef, compContract, m));
    const invalid = subResults.find((r) => r.status === 'STATIC_INVALID');
    if (invalid) return invalid;
    if (subResults.every((r) => r.status === 'STATIC_VALID')) {
      return { status: 'STATIC_VALID', code: null, reason: null };
    }
    return { status: 'RUNTIME_VALIDATION_REQUIRED', code: null, reason: null };
  }

  if (
    Array.isArray(propDef.valueType) ||
    (typeof propDef.valueType === 'string' && propDef.valueType.includes('|'))
  ) {
    const branches: string[] = Array.isArray(propDef.valueType)
      ? [...propDef.valueType]
      : (propDef.valueType as string).split('|').map((s: string) => s.trim());
    const results = branches.map((bt) =>
      validatePropStaticType({ ...propDef, valueType: bt }, compContract, inferred),
    );
    if (results.some((r) => r.status === 'STATIC_VALID')) {
      return { status: 'STATIC_VALID', code: null, reason: null };
    }
    if (results.some((r) => r.status === 'RUNTIME_VALIDATION_REQUIRED')) {
      return { status: 'RUNTIME_VALIDATION_REQUIRED', code: null, reason: null };
    }
    return {
      status: 'STATIC_INVALID',
      code: 'IUI-E204',
      reason: `Prop "${propDef.name}" expects union (${branches.join(' | ')}), found static type "${inferred.kind}"`,
    };
  }

  const expected = propDef.valueType;
  if (expected === 'number' || expected === 'string' || expected === 'boolean' || expected === 'array' || expected === 'object') {
    if (inferred.kind === expected) return { status: 'STATIC_VALID', code: null, reason: null };
    if (inferred.kind === 'unknown') return { status: 'RUNTIME_VALIDATION_REQUIRED', code: null, reason: null };
    return {
      status: 'STATIC_INVALID',
      code: 'IUI-E204',
      reason: `Prop "${propDef.name}" expects ${expected}, found static type "${inferred.kind}"`,
    };
  }

  if (expected === 'enum') {
    if (inferred.kind === 'string') {
      if (typeof inferred.literalValue === 'string' && Array.isArray(propDef.enumValues)) {
        if (propDef.enumValues.includes(inferred.literalValue)) {
          return { status: 'STATIC_VALID', code: null, reason: null };
        }
        return {
          status: 'STATIC_INVALID',
          code: 'IUI-E204',
          reason: `Invalid enum value "${inferred.literalValue}" for prop "${propDef.name}" (allowed: ${propDef.enumValues.join(', ')})`,
        };
      }
      return { status: 'RUNTIME_VALIDATION_REQUIRED', code: null, reason: null };
    }
    if (inferred.kind === 'unknown') return { status: 'RUNTIME_VALIDATION_REQUIRED', code: null, reason: null };
    return {
      status: 'STATIC_INVALID',
      code: 'IUI-E204',
      reason: `Prop "${propDef.name}" expects enum string (${(propDef.enumValues ?? []).join(', ')}), found static type "${inferred.kind}"`,
    };
  }

  if (expected === 'state_signal') {
    if (inferred.kind === 'state_signal') {
      const reqBindType = compContract?.stateBinding.bindValueType;
      const initKind = inferred.stateInitType?.kind;
      if (reqBindType && initKind && initKind !== 'unknown' && initKind !== reqBindType) {
        return {
          status: 'STATIC_INVALID',
          code: 'IUI-E204',
          reason: `Prop "${propDef.name}" expects state_signal<${reqBindType}>, found state_signal<${initKind}>`,
        };
      }
      return { status: 'STATIC_VALID', code: null, reason: null };
    }
    return {
      status: 'STATIC_INVALID',
      code: 'IUI-E304',
      reason: `Prop "${propDef.name}" requires a writable state() signal identifier, found "${inferred.kind}"`,
    };
  }

  if (expected === 'resource_handle') {
    if (inferred.kind === 'resource_handle') return { status: 'STATIC_VALID', code: null, reason: null };
    if (inferred.kind === 'unknown') return { status: 'RUNTIME_VALIDATION_REQUIRED', code: null, reason: null };
    return {
      status: 'STATIC_INVALID',
      code: 'IUI-E406',
      reason: `Prop "${propDef.name}" requires a resource() handle, found static type "${inferred.kind}"`,
    };
  }

  if (expected === 'any_json') {
    if (['number', 'string', 'boolean', 'array', 'object'].includes(inferred.kind)) {
      return { status: 'STATIC_VALID', code: null, reason: null };
    }
    if (inferred.kind === 'unknown') return { status: 'RUNTIME_VALIDATION_REQUIRED', code: null, reason: null };
    return {
      status: 'STATIC_INVALID',
      code: 'IUI-E204',
      reason: `Prop "${propDef.name}" expects JSON-serializable value, found non-JSON static type "${inferred.kind}"`,
    };
  }

  return { status: 'RUNTIME_VALIDATION_REQUIRED', code: null, reason: null };
}
