/**
 * Phase 03 Runtime Dynamic Prop, Range, Depth & Output Safety Validator (`runtimePropValidator.ts`).
 *
 * Consumes Phase 02 `RuntimePropValidationRequirement[]` (`runtimeValidations`) plus component
 * invariants:
 * - Dynamic prop types (`number`, `string`, `boolean`, `enum`, `array`, `object`, `any_json`, unions)
 * - Dynamic enum membership
 * - Finite numbers (rejects `NaN`, `Infinity`, `-Infinity`)
 * - Component range invariants (`min <= max`, `step > 0` on numeric range controls)
 * - Array length, string size, dynamic subtree node count, and max UI tree depth (`<= 18`)
 * - Rejects forbidden HTML injection props (`innerHTML`, `dangerouslySetInnerHTML`, `v-html`) and
 *   executable `javascript:` / `vbscript:` / `data:text/html` URI schemes.
 */

import type {
  RuntimePropValidationRequirement,
  SourceSpan,
} from '@campus-shopping/intelligent-ui-compiler';

import {
  DEFAULT_BOUNDARY_LIMITS,
  validateStructuredBoundaryValue,
  type RuntimeBoundaryLimits,
} from '../limits/quotasAndLimits.js';
import type { EvaluatedUiNode, JsonValue } from '../protocol/runtimeProtocol.js';

const FORBIDDEN_RAW_HTML_PROP_NAMES = new Set([
  'innerHTML',
  'outerHTML',
  'dangerouslySetInnerHTML',
  'v-html',
  'srcdoc',
]);

const URL_LIKE_PROP_NAMES = new Set(['src', 'href', 'url', 'imageUrl', 'action', 'formAction']);

export interface PropValidationFailure {
  readonly nodeId: string;
  readonly componentType: string | null;
  readonly propName?: string;
  readonly fragmentId?: string;
  readonly sourceSpan?: SourceSpan;
  readonly reason: string;
}

function matchesSingleExpectedType(
  val: JsonValue,
  expectedType: string,
  enumValues: readonly string[] | undefined,
  limits: RuntimeBoundaryLimits,
): { readonly ok: boolean; readonly reason?: string } {
  switch (expectedType) {
    case 'number': {
      if (typeof val !== 'number' || !Number.isFinite(val)) {
        return {
          ok: false,
          reason: `Expected finite number, got ${typeof val === 'number' ? String(val) : typeof val}`,
        };
      }
      return { ok: true };
    }
    case 'string': {
      if (typeof val !== 'string') {
        return { ok: false, reason: `Expected string, got ${typeof val}` };
      }
      if (val.length > limits.maxStringLength) {
        return {
          ok: false,
          reason: `String length ${val.length} exceeds maxStringLength ${limits.maxStringLength}`,
        };
      }
      return { ok: true };
    }
    case 'boolean': {
      if (typeof val !== 'boolean') {
        return { ok: false, reason: `Expected boolean, got ${typeof val}` };
      }
      return { ok: true };
    }
    case 'enum': {
      if (typeof val !== 'string') {
        return { ok: false, reason: `Expected enum string, got ${typeof val}` };
      }
      if (enumValues && enumValues.length > 0 && !enumValues.includes(val)) {
        return {
          ok: false,
          reason: `Invalid enum value "${val}" (allowed: ${enumValues.join(', ')})`,
        };
      }
      return { ok: true };
    }
    case 'array': {
      if (!Array.isArray(val)) {
        return { ok: false, reason: `Expected array, got ${typeof val}` };
      }
      if (val.length > limits.maxArrayLength) {
        return {
          ok: false,
          reason: `Array length ${val.length} exceeds maxArrayLength ${limits.maxArrayLength}`,
        };
      }
      const structCheck = validateStructuredBoundaryValue(val, limits);
      return structCheck.valid ? { ok: true } : { ok: false, reason: structCheck.reason };
    }
    case 'object': {
      if (val === null || typeof val !== 'object' || Array.isArray(val)) {
        return {
          ok: false,
          reason: `Expected plain object, got ${val === null ? 'null' : Array.isArray(val) ? 'array' : typeof val}`,
        };
      }
      const structCheck = validateStructuredBoundaryValue(val, limits);
      return structCheck.valid ? { ok: true } : { ok: false, reason: structCheck.reason };
    }
    case 'resource_handle': {
      if (
        val === null ||
        typeof val !== 'object' ||
        Array.isArray(val) ||
        (val as { __iuiResourceRef?: unknown }).__iuiResourceRef !== true
      ) {
        return { ok: false, reason: 'Expected bound ReadonlyResourceHandle view' };
      }
      return { ok: true };
    }
    case 'any_json': {
      const structCheck = validateStructuredBoundaryValue(val, limits);
      return structCheck.valid ? { ok: true } : { ok: false, reason: structCheck.reason };
    }
    default: {
      const structCheck = validateStructuredBoundaryValue(val, limits);
      return structCheck.valid ? { ok: true } : { ok: false, reason: structCheck.reason };
    }
  }
}

export function validateDynamicPropRequirement(
  value: JsonValue,
  req: RuntimePropValidationRequirement,
  limits: RuntimeBoundaryLimits = DEFAULT_BOUNDARY_LIMITS,
): PropValidationFailure | null {
  const expectedList = Array.isArray(req.expectedValueType)
    ? req.expectedValueType
    : [req.expectedValueType as string];

  let lastReason = 'Dynamic prop type mismatch';
  for (const expected of expectedList) {
    const res = matchesSingleExpectedType(value, expected, req.enumValues, limits);
    if (res.ok) {
      return null;
    }
    if (res.reason) {
      lastReason = res.reason;
    }
  }

  return {
    nodeId: req.nodeId,
    componentType: req.componentType,
    propName: req.propName,
    fragmentId: req.fragmentId,
    sourceSpan: req.sourceSpan,
    reason: `<${req.componentType}> prop "${req.propName}" failed runtime validation: ${lastReason}`,
  };
}

/**
 * Validates component-level cross-prop range invariants (`min <= max`, `step > 0`),
 * URL scheme safety, forbidden raw HTML injection props, and structural JSON bounds.
 */
export function validateComponentEvaluatedProps(
  nodeId: string,
  componentType: string | null,
  props: Readonly<Record<string, JsonValue>>,
  limits: RuntimeBoundaryLimits = DEFAULT_BOUNDARY_LIMITS,
  sourceSpan?: SourceSpan,
): PropValidationFailure | null {
  for (const [propName, propVal] of Object.entries(props)) {
    if (FORBIDDEN_RAW_HTML_PROP_NAMES.has(propName)) {
      return {
        nodeId,
        componentType,
        propName,
        sourceSpan,
        reason: `Raw HTML injection prop "${propName}" is forbidden`,
      };
    }
    if (URL_LIKE_PROP_NAMES.has(propName) && typeof propVal === 'string') {
      const normalizedUrl = propVal.trim().toLowerCase();
      if (
        normalizedUrl.startsWith('javascript:') ||
        normalizedUrl.startsWith('vbscript:') ||
        normalizedUrl.startsWith('data:text/html')
      ) {
        return {
          nodeId,
          componentType,
          propName,
          sourceSpan,
          reason: `Executable URI scheme in prop "${propName}" is forbidden`,
        };
      }
    }
    const boundaryCheck = validateStructuredBoundaryValue(propVal, limits, {
      label: `${nodeId}.props.${propName}`,
    });
    if (!boundaryCheck.valid) {
      return {
        nodeId,
        componentType,
        propName,
        sourceSpan,
        reason: boundaryCheck.reason ?? `Invalid prop "${propName}"`,
      };
    }
  }

  // Range invariants (`min <= max` and `step > 0`) on numeric range controls
  const minVal = props.min;
  const maxVal = props.max;
  if (minVal !== undefined && minVal !== null) {
    if (typeof minVal !== 'number' || !Number.isFinite(minVal)) {
      return {
        nodeId,
        componentType,
        propName: 'min',
        sourceSpan,
        reason: `<${componentType ?? 'Element'}> prop "min" must be a finite number`,
      };
    }
  }
  if (maxVal !== undefined && maxVal !== null) {
    if (typeof maxVal !== 'number' || !Number.isFinite(maxVal)) {
      return {
        nodeId,
        componentType,
        propName: 'max',
        sourceSpan,
        reason: `<${componentType ?? 'Element'}> prop "max" must be a finite number`,
      };
    }
  }
  if (typeof minVal === 'number' && typeof maxVal === 'number' && minVal > maxVal) {
    return {
      nodeId,
      componentType,
      propName: 'min',
      sourceSpan,
      reason: `<${componentType ?? 'Element'}> range invalid: min (${minVal}) > max (${maxVal})`,
    };
  }
  const stepVal = props.step;
  if (stepVal !== undefined && stepVal !== null) {
    if (typeof stepVal !== 'number' || !Number.isFinite(stepVal) || stepVal <= 0) {
      return {
        nodeId,
        componentType,
        propName: 'step',
        sourceSpan,
        reason: `<${componentType ?? 'Element'}> prop "step" must be a finite number > 0 (got ${String(stepVal)})`,
      };
    }
  }

  return null;
}

/**
 * Verifies full evaluated UI tree depth (`<= maxUiDepth`, default 18) and recursively checks
 * dynamically lowered JSX elements inside the tree.
 */
export function validateEvaluatedSubtree(
  nodes: readonly EvaluatedUiNode[],
  limits: RuntimeBoundaryLimits = DEFAULT_BOUNDARY_LIMITS,
  startingDepth = 1,
): PropValidationFailure | null {
  const walk = (node: EvaluatedUiNode, depth: number): PropValidationFailure | null => {
    const effectiveDepth = node.nodeKind === 'fragment' ? depth : depth;
    if (effectiveDepth > limits.maxUiDepth) {
      return {
        nodeId: node.nodeId,
        componentType: node.componentType,
        sourceSpan: node.sourceSpan,
        reason: `UI tree nesting depth ${effectiveDepth} exceeds maximum allowed depth ${limits.maxUiDepth}`,
      };
    }
    if (node.nodeKind === 'element') {
      const propErr = validateComponentEvaluatedProps(
        node.nodeId,
        node.componentType,
        node.props,
        limits,
        node.sourceSpan,
      );
      if (propErr) return propErr;
    }
    const nextDepth = node.nodeKind === 'fragment' ? depth : depth + 1;
    for (const child of node.children) {
      const childErr = walk(child, nextDepth);
      if (childErr) return childErr;
    }
    return null;
  };

  for (const root of nodes) {
    const err = walk(root, startingDepth);
    if (err) return err;
  }
  return null;
}
