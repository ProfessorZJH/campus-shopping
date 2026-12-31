/**
 * Offline Non-Executing Static Semantic, Scope, Reactivity, Component & Security
 * Analyzer for IUI Language Specification v1.0 (Phase 01).
 *
 * Uses Acorn + acorn-jsx (version-locked) to parse real ESTree ASTs for every
 * closed :::js block and every closed JSX {expression}.
 * NEVER executes model-authored JavaScript (zero eval / Function / VM).
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as acorn from 'acorn';
import jsx from 'acorn-jsx';

import { decodeStreamChunks, parseDocumentStructure } from './lexer_parser.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..');
export const SPEC_DIR = path.join(
  REPO_ROOT,
  'docs',
  'architecture',
  'intelligent-ui-reconstruction',
  'phase-01',
  'spec',
);

const JsJsxParser = acorn.Parser.extend(jsx());

let _cachedRegistry = null;

export function loadComponentRegistry() {
  if (_cachedRegistry) return _cachedRegistry;
  const raw = JSON.parse(
    fs.readFileSync(path.join(SPEC_DIR, 'component-registry.json'), 'utf8'),
  );
  const byName = new Map();
  for (const comp of raw.components) {
    const propsByName = new Map();
    for (const p of comp.props) propsByName.set(p.name, p);
    const eventsByName = new Map();
    for (const e of comp.events) eventsByName.set(e.name, e);
    byName.set(comp.name, { ...comp, propsByName, eventsByName });
  }
  _cachedRegistry = {
    raw,
    byName,
    disallowedUniversalProps: new Set(raw.disallowedUniversalProps),
  };
  return _cachedRegistry;
}

export const SAFE_BUILTINS = new Set([
  'Math',
  'Number',
  'String',
  'Boolean',
  'Array',
  'Object',
  'JSON',
  'Map',
  'Set',
  'Intl',
  'parseInt',
  'parseFloat',
  'isNaN',
  'isFinite',
  'Infinity',
  'NaN',
  'undefined',
  'state',
  'derived',
  'batch',
  'resource',
  'catalog',
]);

export const FORBIDDEN_GLOBALS = new Set([
  'eval',
  'Function',
  'AsyncFunction',
  'GeneratorFunction',
  'window',
  'document',
  'globalThis',
  'self',
  'top',
  'parent',
  'frames',
  'location',
  'history',
  'navigator',
  'fetch',
  'XMLHttpRequest',
  'WebSocket',
  'EventSource',
  'localStorage',
  'sessionStorage',
  'indexedDB',
  'caches',
  'cookieStore',
  'BroadcastChannel',
  'Worker',
  'SharedWorker',
  'ServiceWorker',
  'importScripts',
  'setTimeout',
  'setInterval',
  'setImmediate',
  'queueMicrotask',
  'process',
  'require',
  'module',
  'exports',
  'Buffer',
  'Deno',
  'Bun',
  'WebAssembly',
  'alert',
  'confirm',
  'prompt',
  'open',
  'postMessage',
  'Promise',
]);

export const FORBIDDEN_REFLECTION_GLOBALS = new Set(['Proxy', 'Reflect']);

export const FORBIDDEN_PROTOTYPE_KEYS = new Set([
  '__proto__',
  'prototype',
  'constructor',
  '__defineGetter__',
  '__defineSetter__',
  '__lookupGetter__',
  '__lookupSetter__',
]);

export const FORBIDDEN_OBJECT_METHODS = new Set([
  'setPrototypeOf',
  'defineProperty',
  'defineProperties',
  'getOwnPropertyDescriptor',
  'getOwnPropertyDescriptors',
  'getPrototypeOf',
]);

export const ALLOWED_RESOURCE_KINDS = new Set([
  'catalog.sku',
  'catalog.snapshot',
  'media.product_image',
  'merchant.hours',
]);

const MUTATING_ARRAY_METHODS = new Set([
  'push',
  'pop',
  'shift',
  'unshift',
  'splice',
  'sort',
  'reverse',
  'fill',
  'copyWithin',
]);

const SAFE_STATIC_NAMESPACES = new Set([
  'Math',
  'Number',
  'String',
  'Boolean',
  'Array',
  'Object',
  'JSON',
  'Intl',
]);

const SAFE_PURE_METHODS = new Set([
  'map',
  'filter',
  'reduce',
  'reduceRight',
  'find',
  'findIndex',
  'findLast',
  'findLastIndex',
  'some',
  'every',
  'flat',
  'flatMap',
  'slice',
  'concat',
  'join',
  'includes',
  'indexOf',
  'lastIndexOf',
  'at',
  'toSorted',
  'toReversed',
  'toSpliced',
  'with',
  'forEach',
  'toFixed',
  'toPrecision',
  'toExponential',
  'toString',
  'valueOf',
  'trim',
  'trimStart',
  'trimEnd',
  'toLowerCase',
  'toUpperCase',
  'split',
  'replace',
  'replaceAll',
  'startsWith',
  'endsWith',
  'padStart',
  'padEnd',
  'repeat',
  'substring',
  'substr',
  'charAt',
  'charCodeAt',
  'codePointAt',
  'localeCompare',
  'match',
  'search',
  'keys',
  'values',
  'entries',
  'get',
  'has',
  'format',
  'resolvedOptions',
  'isArray',
  'from',
  'of',
  'parse',
  'stringify',
  'fromEntries',
  'freeze',
  'assign',
  'isFinite',
  'isNaN',
  'isInteger',
  'isSafeInteger',
]);

const LOCAL_CONTAINER_METHODS = new Set(['set', 'add', 'delete', 'clear']);

const IMMUTABLE_BINDING_KINDS = new Set([
  'const',
  'state',
  'derived',
  'resource',
  'function',
  'builtin',
]);

const SVG_COMPONENTS = new Set([
  'Svg',
  'Path',
  'Polyline',
  'Circle',
  'Line',
  'Rect',
  'G',
  'SvgText',
]);

function inferStaticExprType(node, lookupFn) {
  if (!node) return { kind: 'unknown' };
  switch (node.type) {
    case 'Literal': {
      if (node.value === null) return { kind: 'null', literalValue: null };
      if (typeof node.value === 'number') return { kind: 'number', literalValue: node.value };
      if (typeof node.value === 'string') return { kind: 'string', literalValue: node.value };
      if (typeof node.value === 'boolean') return { kind: 'boolean', literalValue: node.value };
      return { kind: 'unknown' };
    }
    case 'TemplateLiteral': {
      if (node.expressions.length === 0 && node.quasis.length === 1) {
        return { kind: 'string', literalValue: node.quasis[0].value.cooked };
      }
      return { kind: 'string' };
    }
    case 'UnaryExpression': {
      if (node.operator === '-' || node.operator === '+' || node.operator === '~') {
        const inner = inferStaticExprType(node.argument, lookupFn);
        if (inner.kind === 'number' && typeof inner.literalValue === 'number' && node.operator === '-') {
          return { kind: 'number', literalValue: -inner.literalValue };
        }
        return { kind: 'number' };
      }
      if (node.operator === '!') return { kind: 'boolean' };
      if (node.operator === 'typeof') return { kind: 'string' };
      if (node.operator === 'void') return { kind: 'undefined' };
      return { kind: 'unknown' };
    }
    case 'BinaryExpression': {
      if (['-', '*', '/', '%', '**', '<<', '>>', '>>>', '&', '|', '^'].includes(node.operator)) {
        return { kind: 'number' };
      }
      if (['==', '!=', '===', '!==', '<', '<=', '>', '>=', 'in', 'instanceof'].includes(node.operator)) {
        return { kind: 'boolean' };
      }
      if (node.operator === '+') {
        const l = inferStaticExprType(node.left, lookupFn);
        const r = inferStaticExprType(node.right, lookupFn);
        if (l.kind === 'string' || r.kind === 'string') return { kind: 'string' };
        if (l.kind === 'number' && r.kind === 'number') return { kind: 'number' };
        return { kind: 'unknown' };
      }
      return { kind: 'unknown' };
    }
    case 'LogicalExpression': {
      const l = inferStaticExprType(node.left, lookupFn);
      const r = inferStaticExprType(node.right, lookupFn);
      if (l.kind === r.kind && l.kind !== 'unknown') return { kind: l.kind };
      if (node.operator === '??' && (l.kind === 'null' || l.kind === 'undefined')) return r;
      return { kind: 'unknown' };
    }
    case 'ConditionalExpression': {
      const c = inferStaticExprType(node.consequent, lookupFn);
      const a = inferStaticExprType(node.alternate, lookupFn);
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
      if (node.name === 'undefined') return { kind: 'undefined' };
      if (node.name === 'NaN' || node.name === 'Infinity') return { kind: 'number' };
      if (lookupFn) {
        const sym = lookupFn(node.name);
        if (sym) {
          if (sym.info.kind === 'state') {
            return { kind: 'state_signal', stateInitType: sym.info.initStaticType || { kind: 'unknown' } };
          }
          if (sym.info.kind === 'resource') return { kind: 'resource_handle' };
          if (sym.info.kind === 'function') return { kind: 'function' };
          if (sym.info.kind === 'const' && sym.info.initStaticType) return sym.info.initStaticType;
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
      if (node.callee.type === 'Identifier') {
        if (['Number', 'parseInt', 'parseFloat'].includes(node.callee.name)) return { kind: 'number' };
        if (node.callee.name === 'String') return { kind: 'string' };
        if (node.callee.name === 'Boolean') return { kind: 'boolean' };
      }
      if (node.callee.type === 'MemberExpression') {
        const k = getStaticMemberKey(node.callee);
        if (node.callee.object.type === 'Identifier') {
          if (node.callee.object.name === 'Math') return { kind: 'number' };
          if (node.callee.object.name === 'Array' && k === 'isArray') return { kind: 'boolean' };
          if (node.callee.object.name === 'Array' && (k === 'from' || k === 'of')) return { kind: 'array' };
          if (node.callee.object.name === 'Object' && ['keys', 'values', 'entries'].includes(k)) return { kind: 'array' };
          if (node.callee.object.name === 'JSON' && k === 'stringify') return { kind: 'string' };
        }
        if (['toFixed', 'join', 'trim', 'toLowerCase', 'toUpperCase', 'replace', 'replaceAll', 'padStart', 'padEnd'].includes(k)) {
          return { kind: 'string' };
        }
        if (['map', 'filter', 'slice', 'concat', 'flat', 'flatMap', 'split', 'toSorted', 'toReversed'].includes(k)) {
          return { kind: 'array' };
        }
        if (['includes', 'some', 'every', 'startsWith', 'endsWith'].includes(k)) {
          return { kind: 'boolean' };
        }
      }
      return { kind: 'unknown' };
    }
    default:
      return { kind: 'unknown' };
  }
}

function validatePropStaticType(propDef, compContract, inferred) {
  if (!propDef || !inferred) return { status: 'NOT_APPLICABLE', code: null, reason: null };

  // Handle union inferred types (e.g., cond ? a : b)
  if (inferred.kind === 'union' && Array.isArray(inferred.members)) {
    const subResults = inferred.members.map((m) => validatePropStaticType(propDef, compContract, m));
    const invalid = subResults.find((r) => r.status === 'STATIC_INVALID');
    if (invalid) return invalid;
    if (subResults.every((r) => r.status === 'STATIC_VALID')) {
      return { status: 'STATIC_VALID', code: null, reason: null };
    }
    return { status: 'RUNTIME_VALIDATION_REQUIRED', code: null, reason: null };
  }

  // Handle union expected types if declared as array or pipe-separated in registry
  if (Array.isArray(propDef.valueType) || (typeof propDef.valueType === 'string' && propDef.valueType.includes('|'))) {
    const branches = Array.isArray(propDef.valueType)
      ? propDef.valueType
      : propDef.valueType.split('|').map((s) => s.trim());
    const results = branches.map((bt) => validatePropStaticType({ ...propDef, valueType: bt }, compContract, inferred));
    if (results.some((r) => r.status === 'STATIC_VALID')) return { status: 'STATIC_VALID', code: null, reason: null };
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
  if (expected === 'number') {
    if (inferred.kind === 'number') return { status: 'STATIC_VALID', code: null, reason: null };
    if (inferred.kind === 'unknown') return { status: 'RUNTIME_VALIDATION_REQUIRED', code: null, reason: null };
    return {
      status: 'STATIC_INVALID',
      code: 'IUI-E204',
      reason: `Prop "${propDef.name}" expects number, found static type "${inferred.kind}"`,
    };
  }
  if (expected === 'string') {
    if (inferred.kind === 'string') return { status: 'STATIC_VALID', code: null, reason: null };
    if (inferred.kind === 'unknown') return { status: 'RUNTIME_VALIDATION_REQUIRED', code: null, reason: null };
    return {
      status: 'STATIC_INVALID',
      code: 'IUI-E204',
      reason: `Prop "${propDef.name}" expects string, found static type "${inferred.kind}"`,
    };
  }
  if (expected === 'boolean') {
    if (inferred.kind === 'boolean') return { status: 'STATIC_VALID', code: null, reason: null };
    if (inferred.kind === 'unknown') return { status: 'RUNTIME_VALIDATION_REQUIRED', code: null, reason: null };
    return {
      status: 'STATIC_INVALID',
      code: 'IUI-E204',
      reason: `Prop "${propDef.name}" expects boolean, found static type "${inferred.kind}"`,
    };
  }
  if (expected === 'enum') {
    if (inferred.kind === 'string') {
      if (inferred.literalValue !== undefined && Array.isArray(propDef.enumValues)) {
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
      reason: `Prop "${propDef.name}" expects enum string (${(propDef.enumValues || []).join(', ')}), found static type "${inferred.kind}"`,
    };
  }
  if (expected === 'array') {
    if (inferred.kind === 'array') return { status: 'STATIC_VALID', code: null, reason: null };
    if (inferred.kind === 'unknown') return { status: 'RUNTIME_VALIDATION_REQUIRED', code: null, reason: null };
    return {
      status: 'STATIC_INVALID',
      code: 'IUI-E204',
      reason: `Prop "${propDef.name}" expects array, found static type "${inferred.kind}"`,
    };
  }
  if (expected === 'object') {
    if (inferred.kind === 'object') return { status: 'STATIC_VALID', code: null, reason: null };
    if (inferred.kind === 'unknown') return { status: 'RUNTIME_VALIDATION_REQUIRED', code: null, reason: null };
    return {
      status: 'STATIC_INVALID',
      code: 'IUI-E204',
      reason: `Prop "${propDef.name}" expects object, found static type "${inferred.kind}"`,
    };
  }
  if (expected === 'state_signal') {
    if (inferred.kind === 'state_signal') {
      const reqBindType = compContract?.stateBinding?.bindValueType;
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

function extractPatternNames(pattern, out = []) {
  if (!pattern) return out;
  switch (pattern.type) {
    case 'Identifier':
      out.push(pattern.name);
      break;
    case 'AssignmentPattern':
      extractPatternNames(pattern.left, out);
      break;
    case 'RestElement':
      extractPatternNames(pattern.argument, out);
      break;
    case 'ArrayPattern':
      for (const el of pattern.elements) {
        if (el) extractPatternNames(el, out);
      }
      break;
    case 'ObjectPattern':
      for (const prop of pattern.properties) {
        if (prop.type === 'RestElement') {
          extractPatternNames(prop.argument, out);
        } else {
          extractPatternNames(prop.value, out);
        }
      }
      break;
    default:
      break;
  }
  return out;
}

function getStaticMemberKey(memberNode) {
  if (!memberNode.computed && memberNode.property.type === 'Identifier') {
    return memberNode.property.name;
  }
  if (memberNode.computed && memberNode.property.type === 'Literal' && typeof memberNode.property.value === 'string') {
    return memberNode.property.value;
  }
  if (
    memberNode.computed &&
    memberNode.property.type === 'TemplateLiteral' &&
    memberNode.property.expressions.length === 0 &&
    memberNode.property.quasis.length === 1
  ) {
    return memberNode.property.quasis[0].value.cooked;
  }
  return null;
}

function evalStaticJsonNode(node) {
  if (!node) return { ok: false, value: null };
  if (node.type === 'Literal') return { ok: true, value: node.value };
  if (node.type === 'UnaryExpression' && node.operator === '-' && node.argument.type === 'Literal' && typeof node.argument.value === 'number') {
    return { ok: true, value: -node.argument.value };
  }
  if (node.type === 'ArrayExpression') {
    const arr = [];
    for (const el of node.elements) {
      const r = evalStaticJsonNode(el);
      if (!r.ok) return { ok: false, value: null };
      arr.push(r.value);
    }
    return { ok: true, value: arr };
  }
  if (node.type === 'ObjectExpression') {
    const obj = {};
    for (const prop of node.properties) {
      if (prop.type !== 'Property' || prop.computed) return { ok: false, value: null };
      const k = prop.key.type === 'Identifier' ? prop.key.name : String(prop.key.value);
      const r = evalStaticJsonNode(prop.value);
      if (!r.ok) return { ok: false, value: null };
      obj[k] = r.value;
    }
    return { ok: true, value: obj };
  }
  return { ok: false, value: null };
}

function hasForbiddenExternalUrl(val) {
  if (typeof val === 'string') {
    return /^(https?:|javascript:|data:|file:|ftp:)/i.test(val.trim());
  }
  if (Array.isArray(val)) return val.some(hasForbiddenExternalUrl);
  if (val && typeof val === 'object') return Object.values(val).some(hasForbiddenExternalUrl);
  return false;
}

function classifyInitializerKind(node) {
  if (!node) return 'expression';
  if (node.type === 'Literal') return 'literal';
  if (node.type === 'UnaryExpression' && node.argument.type === 'Literal') return 'literal';
  if (node.type === 'ArrayExpression') return 'array';
  if (node.type === 'ObjectExpression') return 'object';
  return 'expression';
}

function isSerializableInit(node) {
  if (!node) return false;
  if (node.type === 'ArrowFunctionExpression' || node.type === 'FunctionExpression') return false;
  if (node.type === 'NewExpression') {
    const callee = node.callee.type === 'Identifier' ? node.callee.name : '';
    if (callee === 'Function' || callee === 'RegExp' || callee === 'Promise') return false;
  }
  if (node.type === 'ArrayExpression') {
    return node.elements.every((el) => !el || isSerializableInit(el));
  }
  if (node.type === 'ObjectExpression') {
    return node.properties.every((p) => p.type !== 'Property' || isSerializableInit(p.value));
  }
  return true;
}

function estreeJsxTagName(nameNode) {
  if (!nameNode) return '';
  if (nameNode.type === 'JSXIdentifier') return nameNode.name;
  if (nameNode.type === 'JSXMemberExpression') {
    return `${estreeJsxTagName(nameNode.object)}.${nameNode.property.name}`;
  }
  return '';
}

export function analyzeDocument(chunksOrString, options = {}) {
  const streamTermination = options.streamTermination || 'EOF_NORMAL';
  const chunks =
    typeof chunksOrString === 'string'
      ? [new TextEncoder().encode(chunksOrString)]
      : Array.isArray(chunksOrString)
        ? chunksOrString
        : [chunksOrString];

  const sourceBuffer = decodeStreamChunks(chunks, streamTermination);
  const parsed = parseDocumentStructure(sourceBuffer, options);
  const registry = loadComponentRegistry();
  const isStreaming = streamTermination === 'STREAMING';
  const isTruncated =
    streamTermination === 'EOF_TRUNCATED_TOKEN_LIMIT' ||
    streamTermination === 'EOF_ABORTED_NETWORK';

  const diagnostics = [...parsed.diagnostics];
  const addDiag = (diag) => {
    const idx = diagnostics.length;
    diagnostics.push(diag);
    return idx;
  };

  if (parsed.unrecoverableDocumentErrorIdx >= 0) {
    return {
      type: 'Document',
      specVersion: '1.0.0',
      astSchemaVersion: '1.0.0',
      sourceMeta: {
        totalBytes: sourceBuffer.totalBytes,
        hasBom: sourceBuffer.hasBom,
        lineEndingStyle: sourceBuffer.lineEndingStyle,
        streamTermination,
      },
      sourceSpan: sourceBuffer.spanFromBytes(0, sourceBuffer.totalBytes),
      completionStatus: 'REJECTED',
      executionEligibility: 'BLOCKED_INVALID',
      synthetic: false,
      scope: { scopeKind: 'document', scopeId: 'doc', parentScopeId: null, declaredSymbols: [] },
      identity: {
        nodeId: 'doc',
        blockId: null,
        parentScopePath: '',
        localKey: null,
        componentType: null,
        stateDeclarationId: null,
      },
      commitBoundary: {
        committedByteOffset: 0,
        committedNodeIds: [],
        pendingTailStartByte: 0,
        pendingTailKind: 'NONE',
      },
      children: [],
      diagnostics,
      diagnosticRefs: [parsed.unrecoverableDocumentErrorIdx],
      resourcePrefetchPlan: [],
    };
  }

  // Scope tables & Parameter-Sensitive Scoped Call-Graph (P01-02 + R2 Reactive Provenance)
  const documentSymbols = new Map(); // name -> { kind, blockId, scopeId, fnId?, initStaticType?, provenance? }
  const blockScopes = new Map(); // blockId -> { blockId, symbols: Map, hasEmittedJsx: boolean, derivedDeps: Map }
  const symbolToBlocks = new Map(); // symbolName -> Set<blockId> (for IUI-E303 cross-block detection)
  const fnGraph = new Map(); // fnId -> function summary with captured & parameter-sensitive effects + return provenance
  let fnSeq = 0;
  const resourcePrefetchPlan = [];
  let activeBlockScope = null;
  let blockSeq = 0;

  // ---------- Unified Reactive Provenance Abstract Domain (R2 Sections 3-6) ----------
  const PROV_PRIMITIVE = Object.freeze({ kind: 'LOCAL_PRIMITIVE' });
  const PROV_FRESH_LOCAL = Object.freeze({ kind: 'FRESH_LOCAL_VALUE' });
  const PROV_UNKNOWN = Object.freeze({ kind: 'UNKNOWN_REF', freshDepth: 0 });

  const makeReactiveHandle = (signalName, signalKind) => ({
    kind: 'REACTIVE_HANDLE',
    signalName,
    signalKind,
  });

  const makeContainerOfHandle = (signalName, signalKind, freshDepth = 1) => ({
    kind: 'CONTAINER_OF_HANDLE',
    signalName,
    signalKind,
    freshDepth,
  });

  const makeReactiveValue = (signalName, signalKind, freshDepth = 0) => ({
    kind: 'REACTIVE_VALUE_REF',
    signalName,
    signalKind,
    freshDepth,
  });

  const makeParamRef = (paramIdx, viaValueProp = false, derefDepth = 0, freshDepth = 0) => ({
    kind: 'PARAM_REF',
    paramIdx,
    viaValueProp,
    derefDepth,
    freshDepth,
  });

  const makeUnknownRef = (freshDepth = 0) =>
    freshDepth === 0 ? PROV_UNKNOWN : { kind: 'UNKNOWN_REF', freshDepth };

  const atomKey = (a) => {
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
        return `U:${a.freshDepth || 0}`;
      case 'FRESH_LOCAL_VALUE':
        return 'FL';
      default:
        return 'P';
    }
  };

  const flattenProv = (p) => {
    if (!p) return [PROV_PRIMITIVE];
    if (p.kind === 'UNION') return p.members;
    return [p];
  };

  const joinProvenance = (...provs) => {
    const map = new Map();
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
    if (map.size === 1) return map.values().next().value;
    const members = Array.from(map.values()).slice(0, 8);
    return { kind: 'UNION', members };
  };

  const provFingerprint = (p) =>
    flattenProv(p)
      .map(atomKey)
      .sort()
      .join('|');

  const stepMemberProv = (prov, memberKey = null) => {
    if (memberKey === 'length') return PROV_PRIMITIVE;
    const out = [];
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
          // Stepping into a copied parameter container peels 1 fresh layer AND enters 1 level deeper into the original param!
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
        out.push(makeUnknownRef(Math.max(0, (a.freshDepth || 0) - 1)));
      } else if (a.kind === 'FRESH_LOCAL_VALUE') {
        out.push(PROV_FRESH_LOCAL);
      } else {
        out.push(PROV_PRIMITIVE);
      }
    }
    return joinProvenance(...out);
  };

  // Wraps an existing provenance inside a newly allocated shallow container ([...arr], arr.slice(), { ...obj })
  const wrapShallowCopyProv = (prov) => {
    const out = [];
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
        out.push(makeUnknownRef(Math.min(2, (a.freshDepth || 0) + 1)));
      } else {
        out.push(PROV_FRESH_LOCAL);
      }
    }
    return joinProvenance(...out);
  };

  const instantiateReturnProv = (retProv, argProvs) => {
    const out = [];
    for (const a of flattenProv(retProv)) {
      if (a.kind !== 'PARAM_REF') {
        out.push(a);
        continue;
      }
      let cur = argProvs[a.paramIdx] || PROV_PRIMITIVE;
      if (a.viaValueProp) cur = stepMemberProv(cur, 'value');
      for (let d = 0; d < a.derefDepth; d += 1) cur = stepMemberProv(cur, null);
      for (let f = 0; f < a.freshDepth; f += 1) cur = wrapShallowCopyProv(cur);
      out.push(cur);
    }
    return joinProvenance(...out);
  };

  const createFnRecord = (name, scopeId, paramCount = 0) => {
    fnSeq += 1;
    const fnId = `fn#${fnSeq}`;
    const paramEffects = Array.from({ length: paramCount }, () => ({
      mutatesHandleValue: false,
      mutatedDepths: new Set(),
      readsParam: false,
      chainHint: null,
    }));
    const rec = {
      fnId,
      name,
      scopeId,
      paramCount,
      directMutatedSignals: new Map(), // signalName -> { signalKind, chain }
      mutatedSignals: new Map(), // signalName -> { signalKind, chain }
      directMutatesState: false,
      directCallsBatch: false,
      directUnprovableDynamic: false,
      callees: new Set(),
      forwardCalls: [], // { calleeFnId, calleeName, argProvs }
      paramEffects,
      directReturnProvs: [],
      callReturnRefs: [], // { calleeFnId, argProvs }
      returnedFnId: null,
      returnProv: PROV_PRIMITIVE,
      mutatesState: false,
      callsBatch: false,
      unprovableDynamic: false,
      mutationChain: null,
      reactiveReadDeps: new Set(),
    };
    fnGraph.set(fnId, rec);
    return rec;
  };

  const addMutatedSignal = (map, signalName, signalKind, chain) => {
    if (!map.has(signalName)) {
      map.set(signalName, { signalKind, chain });
      return true;
    }
    return false;
  };

  const recordParamEffect = (fnRec, paramIdx, effectKind, depth, chainHint) => {
    if (paramIdx < 0 || paramIdx >= fnRec.paramEffects.length) return false;
    const eff = fnRec.paramEffects[paramIdx];
    let changed = false;
    if (effectKind === 'handle_value') {
      if (!eff.mutatesHandleValue) {
        eff.mutatesHandleValue = true;
        eff.chainHint = chainHint || eff.chainHint;
        changed = true;
      }
    } else if (effectKind === 'depth') {
      const clamped = Math.max(0, Math.min(3, depth));
      if (!eff.mutatedDepths.has(clamped)) {
        eff.mutatedDepths.add(clamped);
        eff.chainHint = chainHint || eff.chainHint;
        changed = true;
      }
    }
    return changed;
  };

  // Compose a callee's parameter summary against an actual argument provenance at a call site
  const evaluateArgAgainstParamEffect = (argProv, paramEff, calleeName, paramIdx) => {
    const violations = []; // { kind: 'reactive_write' | 'unknown_write', signalName?, signalKind?, chain }
    if (!paramEff) return violations;
    const hasHandleWrite = paramEff.mutatesHandleValue;
    const depths = Array.from(paramEff.mutatedDepths);
    if (!hasHandleWrite && depths.length === 0) return violations;
    const suffix = paramEff.chainHint ? `${calleeName}(param#${paramIdx}) -> ${paramEff.chainHint}` : `${calleeName}(param#${paramIdx})`;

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
            chain: `${suffix} <- ${a.freshDepth === 0 ? `${a.signalName}.value` : `shallowCopy(${a.signalName}.value, freshDepth=${a.freshDepth})`}`,
          });
        }
      } else if (a.kind === 'UNKNOWN_REF') {
        const hitsUnknown =
          ((a.freshDepth || 0) === 0 && hasHandleWrite) || depths.some((d) => d >= (a.freshDepth || 0));
        if (hitsUnknown) {
          violations.push({
            kind: 'unknown_write',
            chain: `${suffix} <- unknown reference`,
          });
        }
      }
    }
    return violations;
  };

  const propagateFnGraphFixedPoint = () => {
    for (const rec of fnGraph.values()) {
      for (const [sig, info] of rec.directMutatedSignals.entries()) {
        addMutatedSignal(rec.mutatedSignals, sig, info.signalKind, info.chain);
      }
      if (rec.directMutatesState && !rec.mutatesState) {
        rec.mutatesState = true;
        rec.mutationChain = rec.mutationChain || [rec.name];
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
      for (const rec of fnGraph.values()) {
        // 1. Propagate return provenance across calls
        for (const cr of rec.callReturnRefs) {
          const callee = fnGraph.get(cr.calleeFnId);
          if (!callee) continue;
          const inst = instantiateReturnProv(callee.returnProv, cr.argProvs);
          const before = provFingerprint(rec.returnProv);
          rec.returnProv = joinProvenance(rec.returnProv, inst);
          if (provFingerprint(rec.returnProv) !== before) changed = true;
        }

        // 2. Propagate captured effects across direct callees
        for (const calleeId of rec.callees) {
          const callee = fnGraph.get(calleeId);
          if (!callee) continue;
          for (const [sig, info] of callee.mutatedSignals.entries()) {
            if (addMutatedSignal(rec.mutatedSignals, sig, info.signalKind, [rec.name, ...info.chain])) {
              changed = true;
            }
          }
          if (callee.mutatesState && !rec.mutatesState) {
            rec.mutatesState = true;
            rec.mutationChain = [rec.name, ...(callee.mutationChain || [callee.name])];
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

        // 3. Propagate parameter-sensitive side effects across forwardCalls (handles param renaming, reordering, aliasing & recursion!)
        for (const fc of rec.forwardCalls) {
          const callee = fnGraph.get(fc.calleeFnId);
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

            // Check reactive/unknown arguments passed by rec to callee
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

            // Propagate PARAM_REF arguments back onto caller's own paramEffects!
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
  };

  const createOrGetBlockScope = (explicitName = null) => {
    if (explicitName) {
      const id = `block:${explicitName}`;
      if (!blockScopes.has(id)) {
        blockScopes.set(id, {
          blockId: id,
          symbols: new Map(),
          hasEmittedJsx: false,
          derivedDeps: new Map(),
          stateCount: 0,
        });
      }
      activeBlockScope = blockScopes.get(id);
      return activeBlockScope;
    }
    blockSeq += 1;
    const id = `block:ui-${blockSeq}`;
    const sc = {
      blockId: id,
      symbols: new Map(),
      hasEmittedJsx: false,
      derivedDeps: new Map(),
      stateCount: 0,
    };
    blockScopes.set(id, sc);
    activeBlockScope = sc;
    return sc;
  };

  const registerSymbol = (targetScopeMap, scopeId, name, kind, span, diagRefs, affectedBlock, extra = {}) => {
    if (targetScopeMap.has(name)) {
      diagRefs.push(
        addDiag({
          code: 'IUI-E302',
          severity: 'error',
          category: 'scope',
          sourceSpan: span,
          message: `Duplicate declaration "${name}" in scope "${scopeId}"`,
          recoveryAction: 'isolate_block',
          affectedBlock,
          recoverable: true,
        }),
      );
      return false;
    }
    if (scopeId !== 'doc' && documentSymbols.has(name)) {
      const docSym = documentSymbols.get(name);
      if (docSym.kind === 'state' || docSym.kind === 'derived' || docSym.kind === 'resource') {
        diagRefs.push(
          addDiag({
            code: 'IUI-E302',
            severity: 'error',
            category: 'scope',
            sourceSpan: span,
            message: `Block declaration "${name}" cannot shadow document-scope ${docSym.kind} "${name}"`,
            recoveryAction: 'isolate_block',
            affectedBlock,
            recoverable: true,
          }),
        );
        return false;
      }
    }
    targetScopeMap.set(name, { kind, scopeId, blockId: affectedBlock, ...extra });
    if (scopeId !== 'doc') {
      if (!symbolToBlocks.has(name)) symbolToBlocks.set(name, new Set());
      symbolToBlocks.get(name).add(scopeId);
    }
    return true;
  };

  const lookupSymbol = (name, localStack, currentBlockScope) => {
    for (let i = localStack.length - 1; i >= 0; i -= 1) {
      if (localStack[i].has(name)) return { level: 'local', info: localStack[i].get(name) };
    }
    if (currentBlockScope && currentBlockScope.symbols.has(name)) {
      return { level: 'block', info: currentBlockScope.symbols.get(name) };
    }
    if (documentSymbols.has(name)) {
      return { level: 'document', info: documentSymbols.get(name) };
    }
    if (SAFE_BUILTINS.has(name)) {
      return { level: 'builtin', info: { kind: 'builtin' } };
    }
    return null;
  };

  // Evaluates the exact reactive/local/parameter provenance of ANY ESTree expression
  const evalExpressionProvenance = (expr, localStack, currentBlockScope) => {
    if (!expr || typeof expr !== 'object') return PROV_PRIMITIVE;
    switch (expr.type) {
      case 'Literal':
      case 'TemplateLiteral':
      case 'UnaryExpression':
      case 'BinaryExpression':
      case 'UpdateExpression':
        return PROV_PRIMITIVE;

      case 'Identifier': {
        const sym = lookupSymbol(expr.name, localStack, currentBlockScope);
        if (!sym) return PROV_PRIMITIVE;
        if (sym.info.provenance) return sym.info.provenance;
        if (sym.level !== 'local' && (sym.info.kind === 'state' || sym.info.kind === 'derived' || sym.info.kind === 'resource')) {
          return makeReactiveHandle(expr.name, sym.info.kind);
        }
        if (sym.level === 'builtin') return PROV_PRIMITIVE;
        return PROV_FRESH_LOCAL;
      }

      case 'MemberExpression': {
        const objProv = evalExpressionProvenance(expr.object, localStack, currentBlockScope);
        const key = getStaticMemberKey(expr);
        return stepMemberProv(objProv, key);
      }

      case 'ArrayExpression': {
        const elemProvs = [];
        for (const el of expr.elements) {
          if (!el) continue;
          if (el.type === 'SpreadElement') {
            elemProvs.push(wrapShallowCopyProv(evalExpressionProvenance(el.argument, localStack, currentBlockScope)));
          } else {
            elemProvs.push(wrapShallowCopyProv(evalExpressionProvenance(el, localStack, currentBlockScope)));
          }
        }
        return elemProvs.length === 0 ? PROV_FRESH_LOCAL : joinProvenance(PROV_FRESH_LOCAL, ...elemProvs);
      }

      case 'ObjectExpression': {
        const propProvs = [];
        for (const prop of expr.properties) {
          if (prop.type === 'SpreadElement') {
            propProvs.push(wrapShallowCopyProv(evalExpressionProvenance(prop.argument, localStack, currentBlockScope)));
          } else if (prop.type === 'Property') {
            propProvs.push(wrapShallowCopyProv(evalExpressionProvenance(prop.value, localStack, currentBlockScope)));
          }
        }
        return propProvs.length === 0 ? PROV_FRESH_LOCAL : joinProvenance(PROV_FRESH_LOCAL, ...propProvs);
      }

      case 'ConditionalExpression': {
        return joinProvenance(
          evalExpressionProvenance(expr.consequent, localStack, currentBlockScope),
          evalExpressionProvenance(expr.alternate, localStack, currentBlockScope),
        );
      }

      case 'LogicalExpression': {
        return joinProvenance(
          evalExpressionProvenance(expr.left, localStack, currentBlockScope),
          evalExpressionProvenance(expr.right, localStack, currentBlockScope),
        );
      }

      case 'SequenceExpression': {
        const last = expr.expressions[expr.expressions.length - 1];
        return evalExpressionProvenance(last, localStack, currentBlockScope);
      }

      case 'AssignmentExpression': {
        return evalExpressionProvenance(expr.right, localStack, currentBlockScope);
      }

      case 'CallExpression': {
        if (expr.callee.type === 'Identifier') {
          const cname = expr.callee.name;
          if (['Number', 'String', 'Boolean', 'parseInt', 'parseFloat', 'isNaN', 'isFinite'].includes(cname)) {
            return PROV_PRIMITIVE;
          }
          const sym = lookupSymbol(cname, localStack, currentBlockScope);
          if (sym?.info?.fnId) {
            const calleeRec = fnGraph.get(sym.info.fnId);
            if (calleeRec) {
              const argProvs = expr.arguments.map((a) =>
                a.type === 'SpreadElement'
                  ? stepMemberProv(evalExpressionProvenance(a.argument, localStack, currentBlockScope), null)
                  : evalExpressionProvenance(a, localStack, currentBlockScope),
              );
              return instantiateReturnProv(calleeRec.returnProv, argProvs);
            }
          }
          return PROV_UNKNOWN;
        }
        if (expr.callee.type === 'MemberExpression') {
          const mKey = getStaticMemberKey(expr.callee);
          const recvProv = evalExpressionProvenance(expr.callee.object, localStack, currentBlockScope);
          if (expr.callee.object.type === 'Identifier') {
            const ns = expr.callee.object.name;
            if (ns === 'Math' || ns === 'Number' || ns === 'String' || ns === 'Boolean') return PROV_PRIMITIVE;
            if (ns === 'JSON' && mKey === 'stringify') return PROV_PRIMITIVE;
            if (ns === 'JSON' && mKey === 'parse') return PROV_FRESH_LOCAL;
            if (ns === 'Array' && mKey === 'isArray') return PROV_PRIMITIVE;
            if (ns === 'Array' && mKey === 'from') {
              const srcP = evalExpressionProvenance(expr.arguments[0], localStack, currentBlockScope);
              return wrapShallowCopyProv(srcP);
            }
            if (ns === 'Object' && (mKey === 'keys' || mKey === 'values' || mKey === 'entries')) {
              return mKey === 'keys'
                ? PROV_FRESH_LOCAL
                : wrapShallowCopyProv(evalExpressionProvenance(expr.arguments[0], localStack, currentBlockScope));
            }
            if (ns === 'Object' && mKey === 'assign') {
              const targetP = evalExpressionProvenance(expr.arguments[0], localStack, currentBlockScope);
              const srcPs = expr.arguments.slice(1).map((a) => wrapShallowCopyProv(evalExpressionProvenance(a, localStack, currentBlockScope)));
              return joinProvenance(targetP, ...srcPs);
            }
          }
          if (['slice', 'concat', 'filter', 'toSorted', 'toReversed', 'toSpliced', 'flat'].includes(mKey)) {
            return wrapShallowCopyProv(recvProv);
          }
          if (mKey === 'map') {
            const cb = expr.arguments[0];
            if (cb && (cb.type === 'ArrowFunctionExpression' || cb.type === 'FunctionExpression')) {
              const elemProv = stepMemberProv(recvProv, null);
              const cbScope = new Map();
              const p0 = cb.params[0];
              if (p0 && p0.type === 'Identifier') {
                cbScope.set(p0.name, { kind: 'param', provenance: elemProv });
              } else if (p0) {
                for (const nm of extractPatternNames(p0)) {
                  cbScope.set(nm, { kind: 'param', provenance: stepMemberProv(elemProv, null) });
                }
              }
              const nextStack = [...localStack, cbScope];
              let retP = PROV_FRESH_LOCAL;
              if (cb.body.type !== 'BlockStatement') {
                retP = evalExpressionProvenance(cb.body, nextStack, currentBlockScope);
              } else {
                const rets = [];
                const collectRets = (n) => {
                  if (!n || typeof n !== 'object') return;
                  if (n.type === 'FunctionDeclaration' || n.type === 'FunctionExpression' || n.type === 'ArrowFunctionExpression') return;
                  if (n.type === 'ReturnStatement' && n.argument) {
                    rets.push(evalExpressionProvenance(n.argument, nextStack, currentBlockScope));
                    return;
                  }
                  for (const [k, v] of Object.entries(n)) {
                    if (k === 'type' || k === 'start' || k === 'end' || k === 'loc' || k === 'range') continue;
                    if (Array.isArray(v)) v.forEach(collectRets);
                    else if (v && typeof v.type === 'string') collectRets(v);
                  }
                };
                collectRets(cb.body);
                if (rets.length > 0) retP = joinProvenance(...rets);
              }
              // Outer .map() allocates a brand-new array container around each callback return value!
              return wrapShallowCopyProv(retP);
            }
            return wrapShallowCopyProv(recvProv);
          }
          if (mKey === 'find' || mKey === 'findLast' || mKey === 'at') {
            return stepMemberProv(recvProv, null);
          }
          if (mKey === 'sort' || mKey === 'reverse' || mKey === 'fill' || mKey === 'copyWithin') {
            return recvProv;
          }
          if (
            [
              'join', 'toFixed', 'toPrecision', 'toString', 'trim', 'trimStart', 'trimEnd',
              'toLowerCase', 'toUpperCase', 'replace', 'replaceAll', 'startsWith', 'endsWith',
              'includes', 'some', 'every', 'indexOf', 'lastIndexOf', 'findIndex', 'localeCompare',
              'format', 'has', 'padStart', 'padEnd', 'repeat', 'substring', 'charAt',
            ].includes(mKey)
          ) {
            return PROV_PRIMITIVE;
          }
          if (mKey === 'split') return PROV_FRESH_LOCAL;
          if (mKey === 'reduce' || mKey === 'reduceRight') {
            const initArg = expr.arguments[1];
            if (initArg && initArg.type === 'Literal') return PROV_PRIMITIVE;
            return PROV_UNKNOWN;
          }
          return PROV_UNKNOWN;
        }
        return PROV_UNKNOWN;
      }

      case 'NewExpression':
        return PROV_FRESH_LOCAL;

      default:
        return PROV_UNKNOWN;
    }
  };

  // Evaluate direct property/element or mutating-method write against an object provenance
  const inspectWriteOnProvenance = (objProv, propKey = null) => {
    const reactiveWrites = []; // { signalName, signalKind, detail }
    const paramWrites = []; // { paramIdx, effectKind: 'handle_value' | 'depth', depth }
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
      } else if (a.kind === 'UNKNOWN_REF' && (a.freshDepth || 0) === 0) {
        writesUnknown = true;
      }
    }
    return { reactiveWrites, paramWrites, writesUnknown };
  };

  // Classify whether a CallExpression in a pure context is statically provable, mutating, or unprovable dynamic
  const inspectCallPurity = (callNode, localStack, currentBlockScope) => {
    const callee = callNode.callee;
    const argProvs = (callNode.arguments || []).map((a) =>
      a.type === 'SpreadElement'
        ? stepMemberProv(evalExpressionProvenance(a.argument, localStack, currentBlockScope), null)
        : evalExpressionProvenance(a, localStack, currentBlockScope),
    );
    if (callee.type === 'Identifier') {
      const cname = callee.name;
      if (cname === 'batch') return { kind: 'calls_batch', name: 'batch', argProvs };
      const sym = lookupSymbol(cname, localStack, currentBlockScope);
      if (!sym) return { kind: 'undeclared', name: cname, argProvs };
      if (sym.info.fnId) {
        return { kind: 'static_fn', fnId: sym.info.fnId, name: cname, argProvs };
      }
      if (sym.level === 'builtin' && SAFE_BUILTINS.has(cname)) {
        return { kind: 'pure_builtin', name: cname, argProvs };
      }
      return { kind: 'unprovable_dynamic', name: cname, argProvs };
    }
    if (callee.type === 'MemberExpression') {
      const mKey = getStaticMemberKey(callee);
      // Object.assign(target, ...) mutates target at container level
      if (callee.object.type === 'Identifier' && callee.object.name === 'Object' && mKey === 'assign') {
        const arg0Prov = argProvs[0] || PROV_PRIMITIVE;
        const w = inspectWriteOnProvenance(arg0Prov, null);
        if (w.reactiveWrites.length > 0 || w.paramWrites.length > 0 || w.writesUnknown) {
          return { kind: 'mutating_method', method: 'Object.assign', writeInfo: w, argProvs };
        }
        return { kind: 'pure_method', name: 'Object.assign', argProvs };
      }
      // Safe static namespace methods (Math.*, Number.*, Object.keys, JSON.parse, Array.from, etc.)
      if (callee.object.type === 'Identifier' && SAFE_STATIC_NAMESPACES.has(callee.object.name) && mKey && !callee.computed) {
        return { kind: 'pure_method', name: `${callee.object.name}.${mKey}`, argProvs };
      }
      // Mutating array/container methods: check receiver provenance (freshDepth === 0 -> mutates; freshDepth >= 1 -> local copy!)
      if (mKey && !callee.computed && (MUTATING_ARRAY_METHODS.has(mKey) || LOCAL_CONTAINER_METHODS.has(mKey))) {
        const recvProv = evalExpressionProvenance(callee.object, localStack, currentBlockScope);
        const w = inspectWriteOnProvenance(recvProv, null);
        const callbackFnIds = [];
        for (const arg of callNode.arguments) {
          if (arg.type === 'Identifier') {
            const argSym = lookupSymbol(arg.name, localStack, currentBlockScope);
            if (argSym && argSym.info.fnId) {
              callbackFnIds.push({ fnId: argSym.info.fnId, name: arg.name, elemProv: stepMemberProv(recvProv, null) });
            }
          }
        }
        if (w.reactiveWrites.length > 0 || w.paramWrites.length > 0 || w.writesUnknown) {
          return { kind: 'mutating_method', method: mKey, writeInfo: w, callbackFnIds, argProvs };
        }
        return { kind: 'pure_local_mutation', method: mKey, callbackFnIds, argProvs };
      }
      // Known pure ES2022 prototype methods (still inspect callback identifier args with element provenance!)
      if (mKey && !callee.computed && SAFE_PURE_METHODS.has(mKey)) {
        const recvProv = evalExpressionProvenance(callee.object, localStack, currentBlockScope);
        const elemProv = stepMemberProv(recvProv, null);
        const callbackFnIds = [];
        for (const arg of callNode.arguments) {
          if (arg.type === 'Identifier') {
            const argSym = lookupSymbol(arg.name, localStack, currentBlockScope);
            if (argSym && argSym.info.fnId) {
              callbackFnIds.push({ fnId: argSym.info.fnId, name: arg.name, elemProv });
            }
          }
        }
        return { kind: 'pure_method', name: mKey, callbackFnIds, argProvs };
      }
      return { kind: 'unprovable_dynamic', name: mKey ? `.${mKey}` : '[computed]', argProvs };
    }
    if (callee.type === 'ConditionalExpression') {
      const leftRes = inspectCallPurity({ ...callNode, callee: callee.consequent }, localStack, currentBlockScope);
      const rightRes = inspectCallPurity({ ...callNode, callee: callee.alternate }, localStack, currentBlockScope);
      return { kind: 'conditional', branches: [leftRes, rightRes], argProvs };
    }
    if (callee.type === 'ArrowFunctionExpression' || callee.type === 'FunctionExpression') {
      return { kind: 'inline_iife', argProvs };
    }
    return { kind: 'unprovable_dynamic', name: callee.type, argProvs };
  };

  // Scope-aware AST pre-analyzer populating fnGraph with reactive provenance, parameter-sensitive effects & return provenance
  const analyzeFunctionBodyForGraph = (fnRec, fnNode, outerLocalStack, currentBlockScope) => {
    const scopeStack = outerLocalStack.map((m) => new Map(m));
    const fnScope = new Map();
    if (fnNode.id && fnNode.type === 'FunctionExpression') {
      fnScope.set(fnNode.id.name, { kind: 'function', fnId: fnRec.fnId });
    }
    (fnNode.params || []).forEach((p, idx) => {
      if (p.type === 'Identifier') {
        fnScope.set(p.name, { kind: 'param', paramIdx: idx, provenance: makeParamRef(idx, false, 0, 0) });
      } else if (p.type === 'AssignmentPattern' && p.left.type === 'Identifier') {
        fnScope.set(p.left.name, { kind: 'param', paramIdx: idx, provenance: makeParamRef(idx, false, 0, 0) });
      } else {
        // Destructured or rest parameter accesses inner members of argument idx
        for (const nm of extractPatternNames(p)) {
          fnScope.set(nm, {
            kind: 'param',
            paramIdx: idx,
            provenance: makeParamRef(idx, false, p.type === 'RestElement' ? 0 : 1, 0),
          });
        }
      }
    });
    scopeStack.push(fnScope);

    const recordWriteInfo = (w, label) => {
      for (const rw of w.reactiveWrites) {
        addMutatedSignal(fnRec.directMutatedSignals, rw.signalName, rw.signalKind, [fnRec.name, rw.detail]);
        fnRec.directMutatesState = true;
      }
      for (const pw of w.paramWrites) {
        recordParamEffect(fnRec, pw.paramIdx, pw.effectKind, pw.depth, label);
      }
      if (w.writesUnknown) {
        fnRec.directUnprovableDynamic = true;
      }
    };

    const recordCallOutcome = (outcome) => {
      if (!outcome) return;
      if (outcome.kind === 'calls_batch') {
        fnRec.directCallsBatch = true;
      } else if (outcome.kind === 'mutating_method') {
        recordWriteInfo(outcome.writeInfo, `.${outcome.method}()`);
        for (const cb of outcome.callbackFnIds || []) {
          fnRec.callees.add(cb.fnId);
          fnRec.forwardCalls.push({ calleeFnId: cb.fnId, calleeName: cb.name, argProvs: [cb.elemProv] });
        }
      } else if (outcome.kind === 'pure_local_mutation') {
        for (const cb of outcome.callbackFnIds || []) {
          fnRec.callees.add(cb.fnId);
          fnRec.forwardCalls.push({ calleeFnId: cb.fnId, calleeName: cb.name, argProvs: [cb.elemProv] });
        }
      } else if (outcome.kind === 'static_fn') {
        fnRec.callees.add(outcome.fnId);
        fnRec.forwardCalls.push({
          calleeFnId: outcome.fnId,
          calleeName: outcome.name,
          argProvs: outcome.argProvs || [],
        });
      } else if (outcome.kind === 'pure_method' && outcome.callbackFnIds) {
        for (const cb of outcome.callbackFnIds) {
          fnRec.callees.add(cb.fnId);
          fnRec.forwardCalls.push({ calleeFnId: cb.fnId, calleeName: cb.name, argProvs: [cb.elemProv] });
        }
      } else if (outcome.kind === 'unprovable_dynamic') {
        fnRec.directUnprovableDynamic = true;
      } else if (outcome.kind === 'conditional') {
        for (const b of outcome.branches) recordCallOutcome(b);
      }
    };

    const recordReturnExpr = (retExpr) => {
      if (!retExpr) return;
      if (retExpr.type === 'CallExpression' && retExpr.callee.type === 'Identifier') {
        const sym = lookupSymbol(retExpr.callee.name, scopeStack, currentBlockScope);
        if (sym?.info?.fnId) {
          const argProvs = retExpr.arguments.map((a) =>
            a.type === 'SpreadElement'
              ? stepMemberProv(evalExpressionProvenance(a.argument, scopeStack, currentBlockScope), null)
              : evalExpressionProvenance(a, scopeStack, currentBlockScope),
          );
          fnRec.callReturnRefs.push({ calleeFnId: sym.info.fnId, argProvs });
          return;
        }
      }
      fnRec.directReturnProvs.push(evalExpressionProvenance(retExpr, scopeStack, currentBlockScope));
    };

    const scan = (n, insideNestedFn = false) => {
      if (!n || typeof n !== 'object') return;
      switch (n.type) {
        case 'BlockStatement': {
          const blk = new Map();
          scopeStack.push(blk);
          const nestedFns = [];
          for (const stmt of n.body) {
            if (stmt.type === 'FunctionDeclaration' && stmt.id) {
              const childRec = createFnRecord(stmt.id.name, `${fnRec.scopeId}/${fnRec.name}`, stmt.params.length);
              blk.set(stmt.id.name, { kind: 'function', fnId: childRec.fnId });
              nestedFns.push({ rec: childRec, node: stmt });
            } else if (stmt.type === 'VariableDeclaration') {
              for (const d of stmt.declarations) {
                if (
                  d.id.type === 'Identifier' &&
                  d.init &&
                  (d.init.type === 'ArrowFunctionExpression' || d.init.type === 'FunctionExpression')
                ) {
                  if (stmt.kind === 'const') {
                    const childRec = createFnRecord(d.id.name, `${fnRec.scopeId}/${fnRec.name}`, d.init.params.length);
                    blk.set(d.id.name, { kind: 'function', fnId: childRec.fnId });
                    nestedFns.push({ rec: childRec, node: d.init });
                  } else {
                    blk.set(d.id.name, { kind: stmt.kind });
                  }
                } else if (d.id.type === 'Identifier' && d.init) {
                  const initProv = evalExpressionProvenance(d.init, scopeStack, currentBlockScope);
                  const targetSym =
                    stmt.kind === 'const' && d.init.type === 'Identifier'
                      ? lookupSymbol(d.init.name, scopeStack, currentBlockScope)
                      : null;
                  blk.set(d.id.name, {
                    kind: stmt.kind,
                    provenance: initProv,
                    ...(targetSym?.info?.fnId ? { fnId: targetSym.info.fnId } : {}),
                  });
                } else {
                  const initProv = d.init
                    ? evalExpressionProvenance(d.init, scopeStack, currentBlockScope)
                    : PROV_PRIMITIVE;
                  const elemP = stepMemberProv(initProv, null);
                  for (const nm of extractPatternNames(d.id)) {
                    blk.set(nm, { kind: stmt.kind, provenance: elemP });
                  }
                }
              }
            }
          }
          for (const nf of nestedFns) {
            analyzeFunctionBodyForGraph(nf.rec, nf.node, scopeStack, currentBlockScope);
          }
          for (const stmt of n.body) {
            if (stmt.type === 'FunctionDeclaration') continue;
            scan(stmt, insideNestedFn);
          }
          scopeStack.pop();
          return;
        }
        case 'FunctionDeclaration':
          return; // handled in BlockStatement
        case 'ArrowFunctionExpression':
        case 'FunctionExpression': {
          const innerScope = new Map();
          if (n.id) innerScope.set(n.id.name, { kind: 'function' });
          for (const p of n.params || []) {
            for (const nm of extractPatternNames(p)) innerScope.set(nm, { kind: 'param', provenance: PROV_FRESH_LOCAL });
          }
          scopeStack.push(innerScope);
          scan(n.body, true);
          scopeStack.pop();
          return;
        }
        case 'VariableDeclaration': {
          for (const d of n.declarations) {
            if (
              d.id.type === 'Identifier' &&
              n.kind === 'const' &&
              d.init &&
              (d.init.type === 'ArrowFunctionExpression' || d.init.type === 'FunctionExpression')
            ) {
              continue;
            }
            if (d.init) scan(d.init, insideNestedFn);
          }
          return;
        }
        case 'ReturnStatement': {
          if (!insideNestedFn && n.argument) {
            if (n.argument.type === 'ArrowFunctionExpression' || n.argument.type === 'FunctionExpression') {
              const retRec = createFnRecord(`${fnRec.name}$returned`, fnRec.scopeId, n.argument.params.length);
              analyzeFunctionBodyForGraph(retRec, n.argument, scopeStack, currentBlockScope);
              fnRec.returnedFnId = retRec.fnId;
              fnRec.directReturnProvs.push(PROV_FRESH_LOCAL);
              return;
            }
            recordReturnExpr(n.argument);
          }
          if (n.argument) scan(n.argument, insideNestedFn);
          return;
        }
        case 'ForStatement': {
          const loopScope = new Map();
          if (n.init && n.init.type === 'VariableDeclaration') {
            for (const d of n.init.declarations) {
              const initP = d.init ? evalExpressionProvenance(d.init, scopeStack, currentBlockScope) : PROV_PRIMITIVE;
              for (const nm of extractPatternNames(d.id)) loopScope.set(nm, { kind: n.init.kind, provenance: initP });
            }
          }
          scopeStack.push(loopScope);
          scan(n.init, insideNestedFn);
          scan(n.test, insideNestedFn);
          scan(n.update, insideNestedFn);
          scan(n.body, insideNestedFn);
          scopeStack.pop();
          return;
        }
        case 'ForOfStatement':
        case 'ForInStatement': {
          scan(n.right, insideNestedFn);
          const rightProv = evalExpressionProvenance(n.right, scopeStack, currentBlockScope);
          const elemProv = n.type === 'ForOfStatement' ? stepMemberProv(rightProv, null) : PROV_PRIMITIVE;
          const loopScope = new Map();
          if (n.left.type === 'VariableDeclaration') {
            for (const d of n.left.declarations) {
              for (const nm of extractPatternNames(d.id)) {
                loopScope.set(nm, { kind: n.left.kind, provenance: elemProv });
              }
            }
          }
          scopeStack.push(loopScope);
          scan(n.body, insideNestedFn);
          scopeStack.pop();
          return;
        }
        case 'AssignmentExpression':
        case 'UpdateExpression': {
          const target = n.type === 'AssignmentExpression' ? n.left : n.argument;
          // Note: reassigning a local parameter/let identifier itself (`a = 10`) does NOT mutate the passed object!
          if (target && target.type === 'MemberExpression') {
            const objProv = evalExpressionProvenance(target.object, scopeStack, currentBlockScope);
            const propKey = getStaticMemberKey(target);
            const w = inspectWriteOnProvenance(objProv, propKey);
            recordWriteInfo(w, propKey ? `.${propKey}` : '[index]');
          } else if (n.type === 'AssignmentExpression' && target && target.type === 'Identifier') {
            // If a local `let` variable is reassigned a reactive/param provenance, join its provenance conservatively
            const sym = lookupSymbol(target.name, scopeStack, currentBlockScope);
            if (sym && sym.level === 'local' && sym.info.kind === 'let') {
              const rhsP = evalExpressionProvenance(n.right, scopeStack, currentBlockScope);
              sym.info.provenance = joinProvenance(sym.info.provenance, rhsP);
            }
          }
          scan(target, insideNestedFn);
          if (n.type === 'AssignmentExpression') scan(n.right, insideNestedFn);
          return;
        }
        case 'UnaryExpression': {
          if (n.operator === 'delete' && n.argument && n.argument.type === 'MemberExpression') {
            const objProv = evalExpressionProvenance(n.argument.object, scopeStack, currentBlockScope);
            const propKey = getStaticMemberKey(n.argument);
            const w = inspectWriteOnProvenance(objProv, propKey);
            recordWriteInfo(w, propKey ? `delete .${propKey}` : 'delete [index]');
          }
          scan(n.argument, insideNestedFn);
          return;
        }
        case 'MemberExpression': {
          const k = getStaticMemberKey(n);
          const objProv = evalExpressionProvenance(n.object, scopeStack, currentBlockScope);
          if (k === 'value') {
            for (const a of flattenProv(objProv)) {
              if (a.kind === 'REACTIVE_HANDLE') fnRec.reactiveReadDeps.add(a.signalName);
              if (a.kind === 'PARAM_REF' && a.paramIdx < fnRec.paramEffects.length) {
                fnRec.paramEffects[a.paramIdx].readsParam = true;
              }
            }
          }
          scan(n.object, insideNestedFn);
          if (n.computed) scan(n.property, insideNestedFn);
          return;
        }
        case 'CallExpression': {
          const outcome = inspectCallPurity(n, scopeStack, currentBlockScope);
          recordCallOutcome(outcome);
          // Bind element provenance when scanning inline array callbacks (e.g. a.forEach(el => { el.x++; }))
          if (
            n.callee.type === 'MemberExpression' &&
            ['map', 'filter', 'forEach', 'find', 'findIndex', 'some', 'every', 'flatMap', 'sort'].includes(
              getStaticMemberKey(n.callee),
            )
          ) {
            const recvProv = evalExpressionProvenance(n.callee.object, scopeStack, currentBlockScope);
            const elemProv = stepMemberProv(recvProv, null);
            scan(n.callee, insideNestedFn);
            for (const arg of n.arguments) {
              if (arg.type === 'ArrowFunctionExpression' || arg.type === 'FunctionExpression') {
                const cbScope = new Map();
                (arg.params || []).forEach((p, pIdx) => {
                  const pProv = pIdx === 0 || getStaticMemberKey(n.callee) === 'sort' ? elemProv : PROV_PRIMITIVE;
                  for (const nm of extractPatternNames(p)) cbScope.set(nm, { kind: 'param', provenance: pProv });
                });
                scopeStack.push(cbScope);
                scan(arg.body, true);
                scopeStack.pop();
              } else {
                scan(arg, insideNestedFn);
              }
            }
            return;
          }
          scan(n.callee, insideNestedFn);
          for (const arg of n.arguments) scan(arg, insideNestedFn);
          return;
        }
        default: {
          for (const [k, v] of Object.entries(n)) {
            if (k === 'type' || k === 'start' || k === 'end' || k === 'loc' || k === 'range') continue;
            if (Array.isArray(v)) {
              for (const item of v) {
                if (item && typeof item.type === 'string') scan(item, insideNestedFn);
              }
            } else if (v && typeof v.type === 'string') {
              scan(v, insideNestedFn);
            }
          }
        }
      }
    };

    if (fnNode.type === 'ArrowFunctionExpression' && fnNode.body.type !== 'BlockStatement') {
      if (fnNode.body.type === 'ArrowFunctionExpression' || fnNode.body.type === 'FunctionExpression') {
        const retRec = createFnRecord(`${fnRec.name}$returned`, fnRec.scopeId, fnNode.body.params.length);
        analyzeFunctionBodyForGraph(retRec, fnNode.body, scopeStack, currentBlockScope);
        fnRec.returnedFnId = retRec.fnId;
        fnRec.directReturnProvs.push(PROV_FRESH_LOCAL);
        return;
      }
      recordReturnExpr(fnNode.body);
    }
    scan(fnNode.body, false);
  };

  const mapEstreeSpan = (node, utf16ToByte, offsetDelta = 0) => {
    const uStart = Math.max(0, Math.min(utf16ToByte.length - 1, node.start + offsetDelta));
    const uEnd = Math.max(uStart, Math.min(utf16ToByte.length - 1, node.end + offsetDelta));
    return sourceBuffer.spanFromBytes(utf16ToByte[uStart], utf16ToByte[uEnd]);
  };

  const isPureContext = (seCtx) =>
    seCtx === 'PURE_DERIVED' || seCtx === 'PURE_RENDER' || seCtx === 'PURE_PROP';

  const emitReactiveMutationDiag = (seCtx, signalName, signalKind, detail, span, ctx) => {
    if (signalKind === 'derived' || signalKind === 'resource') {
      ctx.diagRefs.push(
        addDiag({
          code: 'IUI-E304',
          severity: 'error',
          category: 'state',
          sourceSpan: span,
          message: `Cannot write to read-only ${signalKind} "${signalName}" in context ${seCtx} (${detail})`,
          recoveryAction: 'isolate_block',
          affectedBlock: ctx.affectedBlock,
          recoverable: true,
        }),
      );
      return;
    }
    if (isPureContext(seCtx)) {
      if (seCtx === 'PURE_DERIVED') ctx.derivedHasSideEffect = true;
      ctx.diagRefs.push(
        addDiag({
          code: 'IUI-E305',
          severity: 'error',
          category: 'state',
          sourceSpan: span,
          message: `Illegal reactive state mutation in ${seCtx}: affects state "${signalName}" via ${detail}`,
          recoveryAction: 'isolate_block',
          affectedBlock: ctx.affectedBlock,
          recoverable: true,
        }),
      );
    } else if (seCtx === 'INITIALIZATION') {
      ctx.diagRefs.push(
        addDiag({
          code: 'IUI-E304',
          severity: 'error',
          category: 'state',
          sourceSpan: span,
          message: `Illegal top-level reactive state mutation in INITIALIZATION: affects state "${signalName}" via ${detail}`,
          recoveryAction: 'isolate_block',
          affectedBlock: ctx.affectedBlock,
          recoverable: true,
        }),
      );
    }
  };

  /**
   * Walks an ESTree AST subtree for security, lexical scope, unified reactive provenance
   * & parameter-sensitive purity, and embedded JSX elements. Zero code execution.
   */
  const walkEstree = (node, ctx) => {
    if (!node || typeof node !== 'object') return;
    const spanOf = (n) => mapEstreeSpan(n, ctx.utf16ToByte, ctx.offsetDelta);

    switch (node.type) {
      case 'Program':
      case 'BlockStatement': {
        const pushed = node.type === 'BlockStatement';
        if (pushed) ctx.localStack.push(new Map());
        const nestedLocalFns = [];
        // Pre-scan function & variable declarations in block (with local fnId & full reactive provenance tracking)
        for (const stmt of node.body) {
          if (pushed && stmt.type === 'FunctionDeclaration' && stmt.id) {
            const childRec = createFnRecord(stmt.id.name, `${ctx.scopeId}/local`, stmt.params.length);
            ctx.localStack[ctx.localStack.length - 1].set(stmt.id.name, { kind: 'function', fnId: childRec.fnId });
            nestedLocalFns.push({ rec: childRec, node: stmt });
          }
          if (pushed && stmt.type === 'VariableDeclaration' && (stmt.kind === 'const' || stmt.kind === 'let')) {
            for (const d of stmt.declarations) {
              if (
                d.id.type === 'Identifier' &&
                stmt.kind === 'const' &&
                d.init &&
                (d.init.type === 'ArrowFunctionExpression' || d.init.type === 'FunctionExpression')
              ) {
                const childRec = createFnRecord(d.id.name, `${ctx.scopeId}/local`, d.init.params.length);
                ctx.localStack[ctx.localStack.length - 1].set(d.id.name, { kind: 'function', fnId: childRec.fnId });
                nestedLocalFns.push({ rec: childRec, node: d.init });
              } else if (d.id.type === 'Identifier' && d.init) {
                const initProv = evalExpressionProvenance(d.init, ctx.localStack, ctx.currentBlockScope);
                const targetSym =
                  stmt.kind === 'const' && d.init.type === 'Identifier'
                    ? lookupSymbol(d.init.name, ctx.localStack, ctx.currentBlockScope)
                    : null;
                const initStaticType =
                  stmt.kind === 'const'
                    ? inferStaticExprType(d.init, (nm) => lookupSymbol(nm, ctx.localStack, ctx.currentBlockScope))
                    : null;
                ctx.localStack[ctx.localStack.length - 1].set(d.id.name, {
                  kind: stmt.kind,
                  provenance: initProv,
                  ...(initStaticType ? { initStaticType } : {}),
                  ...(targetSym?.info?.fnId ? { fnId: targetSym.info.fnId } : {}),
                });
              } else {
                const initProv = d.init
                  ? evalExpressionProvenance(d.init, ctx.localStack, ctx.currentBlockScope)
                  : PROV_PRIMITIVE;
                const elemP = stepMemberProv(initProv, null);
                for (const nm of extractPatternNames(d.id)) {
                  ctx.localStack[ctx.localStack.length - 1].set(nm, { kind: stmt.kind, provenance: elemP });
                }
              }
            }
          }
        }
        if (nestedLocalFns.length > 0) {
          for (const nf of nestedLocalFns) {
            analyzeFunctionBodyForGraph(nf.rec, nf.node, ctx.localStack, ctx.currentBlockScope);
          }
          propagateFnGraphFixedPoint();
          // Re-evaluate local variable provenances that called newly analyzed nested functions
          for (const stmt of node.body) {
            if (pushed && stmt.type === 'VariableDeclaration' && (stmt.kind === 'const' || stmt.kind === 'let')) {
              for (const d of stmt.declarations) {
                if (d.id.type === 'Identifier' && d.init && d.init.type !== 'ArrowFunctionExpression' && d.init.type !== 'FunctionExpression') {
                  const slot = ctx.localStack[ctx.localStack.length - 1].get(d.id.name);
                  if (slot) slot.provenance = evalExpressionProvenance(d.init, ctx.localStack, ctx.currentBlockScope);
                }
              }
            }
          }
        }
        for (const stmt of node.body) {
          walkEstree(stmt, { ...ctx, isTopLevelStmt: node.type === 'Program' });
        }
        if (pushed) ctx.localStack.pop();
        return;
      }

      case 'ImportDeclaration':
      case 'ImportExpression':
      case 'ExportNamedDeclaration':
      case 'ExportDefaultDeclaration':
      case 'ExportAllDeclaration':
      case 'WithStatement':
      case 'DebuggerStatement':
      case 'ClassDeclaration':
      case 'ClassExpression':
      case 'AwaitExpression':
      case 'YieldExpression': {
        ctx.diagRefs.push(
          addDiag({
            code: 'IUI-E401',
            severity: 'error',
            category: 'security',
            sourceSpan: spanOf(node),
            message: `Disallowed JavaScript syntax "${node.type}" in IUI Language v1.0 safe subset`,
            recoveryAction: 'isolate_block',
            affectedBlock: ctx.affectedBlock,
            recoverable: true,
          }),
        );
        return;
      }

      case 'VariableDeclaration': {
        if (node.kind === 'var') {
          ctx.diagRefs.push(
            addDiag({
              code: 'IUI-E401',
              severity: 'error',
              category: 'syntax',
              sourceSpan: spanOf(node),
              message: '"var" declaration is forbidden in IUI Language v1.0; use "const" or "let"',
              recoveryAction: 'isolate_block',
              affectedBlock: ctx.affectedBlock,
              recoverable: true,
            }),
          );
        }
        for (const decl of node.declarations) {
          if (decl.init) {
            walkEstree(decl.init, { ...ctx, isTopLevelStmt: false });
          }
        }
        return;
      }

      case 'FunctionDeclaration':
      case 'FunctionExpression':
      case 'ArrowFunctionExpression': {
        if (node.async || node.generator) {
          ctx.diagRefs.push(
            addDiag({
              code: 'IUI-E401',
              severity: 'error',
              category: 'security',
              sourceSpan: spanOf(node),
              message: 'async/generator functions are disallowed in IUI Language v1.0 (use declarative resource() for async data)',
              recoveryAction: 'isolate_block',
              affectedBlock: ctx.affectedBlock,
              recoverable: true,
            }),
          );
          return;
        }
        const fnScope = new Map();
        if (node.id && node.type === 'FunctionExpression') {
          fnScope.set(node.id.name, { kind: 'function' });
        }
        const boundParamProvs = ctx.boundParamProvs || null;
        node.params.forEach((p, idx) => {
          if (p.type === 'AssignmentPattern') {
            walkEstree(p.right, { ...ctx, isTopLevelStmt: false, boundParamProvs: null });
          }
          const paramProv = boundParamProvs && boundParamProvs[idx] ? boundParamProvs[idx] : PROV_FRESH_LOCAL;
          for (const nm of extractPatternNames(p)) {
            fnScope.set(nm, { kind: 'param', provenance: paramProv });
          }
        });
        ctx.localStack.push(fnScope);
        const nextSideEffectCtx =
          ctx.sideEffectContext === 'PURE_DERIVED'
            ? 'PURE_DERIVED'
            : ctx.sideEffectContext === 'PURE_RENDER'
              ? 'PURE_RENDER'
              : ctx.sideEffectContext === 'PURE_PROP'
                ? 'PURE_PROP'
                : ctx.sideEffectContext === 'EVENT_HANDLER'
                  ? 'EVENT_HANDLER'
                  : 'FUNCTION_BODY';
        walkEstree(node.body, {
          ...ctx,
          isTopLevelStmt: false,
          insideFunctionDepth: ctx.insideFunctionDepth + 1,
          sideEffectContext: nextSideEffectCtx,
          boundParamProvs: null,
        });
        ctx.localStack.pop();
        return;
      }

      case 'ForStatement': {
        ctx.localStack.push(new Map());
        if (node.init && node.init.type === 'VariableDeclaration') {
          for (const d of node.init.declarations) {
            const initP = d.init ? evalExpressionProvenance(d.init, ctx.localStack, ctx.currentBlockScope) : PROV_PRIMITIVE;
            for (const nm of extractPatternNames(d.id)) {
              ctx.localStack[ctx.localStack.length - 1].set(nm, { kind: node.init.kind, provenance: initP });
            }
          }
        }
        walkEstree(node.init, { ...ctx, isTopLevelStmt: false });
        walkEstree(node.test, { ...ctx, isTopLevelStmt: false });
        walkEstree(node.update, { ...ctx, isTopLevelStmt: false });
        walkEstree(node.body, { ...ctx, isTopLevelStmt: false });
        ctx.localStack.pop();
        return;
      }

      case 'ForOfStatement':
      case 'ForInStatement': {
        walkEstree(node.right, { ...ctx, isTopLevelStmt: false });
        const rightProv = evalExpressionProvenance(node.right, ctx.localStack, ctx.currentBlockScope);
        const elemProv = node.type === 'ForOfStatement' ? stepMemberProv(rightProv, null) : PROV_PRIMITIVE;
        ctx.localStack.push(new Map());
        if (node.left.type === 'VariableDeclaration') {
          if (node.left.kind === 'var') {
            ctx.diagRefs.push(
              addDiag({
                code: 'IUI-E401',
                severity: 'error',
                category: 'syntax',
                sourceSpan: spanOf(node.left),
                message: '"var" is forbidden in loops; use "const" or "let"',
                recoveryAction: 'isolate_block',
                affectedBlock: ctx.affectedBlock,
                recoverable: true,
              }),
            );
          }
          for (const d of node.left.declarations) {
            for (const nm of extractPatternNames(d.id)) {
              ctx.localStack[ctx.localStack.length - 1].set(nm, { kind: node.left.kind, provenance: elemProv });
            }
          }
        }
        walkEstree(node.body, { ...ctx, isTopLevelStmt: false });
        ctx.localStack.pop();
        return;
      }

      case 'SwitchCase': {
        ctx.localStack.push(new Map());
        walkEstree(node.test, { ...ctx, isTopLevelStmt: false });
        for (const stmt of node.consequent || []) {
          if (stmt.type === 'VariableDeclaration' && (stmt.kind === 'const' || stmt.kind === 'let')) {
            for (const d of stmt.declarations) {
              for (const nm of extractPatternNames(d.id)) {
                ctx.localStack[ctx.localStack.length - 1].set(nm, { kind: stmt.kind });
              }
            }
          }
          walkEstree(stmt, { ...ctx, isTopLevelStmt: false });
        }
        ctx.localStack.pop();
        return;
      }

      case 'TryStatement': {
        walkEstree(node.block, { ...ctx, isTopLevelStmt: false });
        if (node.handler) {
          ctx.localStack.push(new Map());
          if (node.handler.param) {
            for (const nm of extractPatternNames(node.handler.param)) {
              ctx.localStack[ctx.localStack.length - 1].set(nm, { kind: 'catch_param' });
            }
          }
          walkEstree(node.handler.body, { ...ctx, isTopLevelStmt: false });
          ctx.localStack.pop();
        }
        if (node.finalizer) walkEstree(node.finalizer, { ...ctx, isTopLevelStmt: false });
        return;
      }

      case 'Identifier': {
        const name = node.name;
        ctx.referencedIdentifiers.add(name);
        if (FORBIDDEN_GLOBALS.has(name)) {
          ctx.diagRefs.push(
            addDiag({
              code: 'IUI-E402',
              severity: 'error',
              category: 'security',
              sourceSpan: spanOf(node),
              message: `Forbidden runtime global or dynamic code primitive "${name}"`,
              recoveryAction: 'isolate_block',
              affectedBlock: ctx.affectedBlock,
              recoverable: true,
            }),
          );
          return;
        }
        if (FORBIDDEN_REFLECTION_GLOBALS.has(name)) {
          ctx.diagRefs.push(
            addDiag({
              code: 'IUI-E403',
              severity: 'error',
              category: 'security',
              sourceSpan: spanOf(node),
              message: `Forbidden reflection primitive "${name}"`,
              recoveryAction: 'isolate_block',
              affectedBlock: ctx.affectedBlock,
              recoverable: true,
            }),
          );
          return;
        }
        if (name === 'host' || name === 'java') {
          ctx.diagRefs.push(
            addDiag({
              code: 'IUI-E404',
              severity: 'error',
              category: 'security',
              sourceSpan: spanOf(node),
              message: `Direct host/Java capability access via "${name}" is unauthorized in model code`,
              recoveryAction: 'isolate_block',
              affectedBlock: ctx.affectedBlock,
              recoverable: true,
            }),
          );
          return;
        }
        const resolved = lookupSymbol(name, ctx.localStack, ctx.currentBlockScope);
        if (!resolved) {
          // Check if declared in another sibling block scope -> IUI-E303!
          const otherBlocks = symbolToBlocks.get(name);
          if (otherBlocks && otherBlocks.size > 0) {
            ctx.diagRefs.push(
              addDiag({
                code: 'IUI-E303',
                severity: 'error',
                category: 'scope',
                sourceSpan: spanOf(node),
                message: `Illegal cross-block reference to "${name}" declared privately in sibling scope (${Array.from(otherBlocks).join(', ')}); use :::js scope="document" for explicit sharing`,
                recoveryAction: 'isolate_block',
                affectedBlock: ctx.affectedBlock,
                recoverable: true,
              }),
            );
          } else {
            ctx.diagRefs.push(
              addDiag({
                code: 'IUI-E301',
                severity: 'error',
                category: 'scope',
                sourceSpan: spanOf(node),
                message: `Undeclared identifier "${name}"`,
                recoveryAction: 'isolate_block',
                affectedBlock: ctx.affectedBlock,
                recoverable: true,
              }),
            );
          }
        }
        return;
      }

      case 'MemberExpression': {
        const key = getStaticMemberKey(node);
        if (key && FORBIDDEN_PROTOTYPE_KEYS.has(key)) {
          ctx.diagRefs.push(
            addDiag({
              code: 'IUI-E403',
              severity: 'error',
              category: 'security',
              sourceSpan: spanOf(node),
              message: `Forbidden prototype/constructor property access "${key}"`,
              recoveryAction: 'isolate_block',
              affectedBlock: ctx.affectedBlock,
              recoverable: true,
            }),
          );
        }
        if (node.object.type === 'Identifier' && node.object.name === 'Object' && key && FORBIDDEN_OBJECT_METHODS.has(key)) {
          ctx.diagRefs.push(
            addDiag({
              code: 'IUI-E403',
              severity: 'error',
              category: 'security',
              sourceSpan: spanOf(node),
              message: `Forbidden reflection/prototype method "Object.${key}"`,
              recoveryAction: 'isolate_block',
              affectedBlock: ctx.affectedBlock,
              recoverable: true,
            }),
          );
        }
        // Track derived reactive dependency reads: <sig>.value (including via handle aliases!)
        if (ctx.insideDerived && key === 'value') {
          const objProv = evalExpressionProvenance(node.object, ctx.localStack, ctx.currentBlockScope);
          for (const a of flattenProv(objProv)) {
            if (a.kind === 'REACTIVE_HANDLE') {
              ctx.derivedDependencies.add(a.signalName);
            }
          }
        }
        walkEstree(node.object, { ...ctx, isTopLevelStmt: false });
        if (node.computed) {
          walkEstree(node.property, { ...ctx, isTopLevelStmt: false });
        }
        return;
      }

      case 'AssignmentExpression':
      case 'UpdateExpression': {
        const target = node.type === 'AssignmentExpression' ? node.left : node.argument;
        const seCtx = ctx.sideEffectContext || (ctx.insideDerived ? 'PURE_DERIVED' : 'FUNCTION_BODY');

        // P01-05: Enforce const / immutable binding reassignment prohibition (IUI-E401)
        const assignedDirectNames = [];
        if (target && target.type === 'Identifier') {
          assignedDirectNames.push(target.name);
        } else if (target && (target.type === 'ArrayPattern' || target.type === 'ObjectPattern')) {
          extractPatternNames(target, assignedDirectNames);
        }
        for (const nm of assignedDirectNames) {
          const sym = lookupSymbol(nm, ctx.localStack, ctx.currentBlockScope);
          if (sym && IMMUTABLE_BINDING_KINDS.has(sym.info.kind)) {
            ctx.diagRefs.push(
              addDiag({
                code: 'IUI-E401',
                severity: 'error',
                category: 'syntax',
                sourceSpan: spanOf(node),
                message: `Cannot reassign immutable "${sym.info.kind}" binding "${nm}"`,
                recoveryAction: 'isolate_block',
                affectedBlock: ctx.affectedBlock,
                recoverable: true,
              }),
            );
          } else if (node.type === 'AssignmentExpression' && sym && sym.level === 'local' && sym.info.kind === 'let') {
            const rhsP = evalExpressionProvenance(node.right, ctx.localStack, ctx.currentBlockScope);
            sym.info.provenance = joinProvenance(sym.info.provenance, rhsP);
          }
        }

        // R2 Unified Reactive Provenance Write Check (handles direct state, handle aliases, shallow copies & nested objects!)
        if (target && target.type === 'MemberExpression') {
          const objProv = evalExpressionProvenance(target.object, ctx.localStack, ctx.currentBlockScope);
          const propKey = getStaticMemberKey(target);
          const w = inspectWriteOnProvenance(objProv, propKey);
          for (const rw of w.reactiveWrites) {
            emitReactiveMutationDiag(seCtx, rw.signalName, rw.signalKind, `direct write to ${rw.detail}`, spanOf(node), ctx);
          }
          if (w.writesUnknown && isPureContext(seCtx)) {
            if (seCtx === 'PURE_DERIVED') ctx.derivedHasSideEffect = true;
            ctx.diagRefs.push(
              addDiag({
                code: 'IUI-E305',
                severity: 'error',
                category: 'state',
                sourceSpan: spanOf(node),
                message: `Conservative purity rejection in ${seCtx}: property write on statically unprovable reference`,
                recoveryAction: 'isolate_block',
                affectedBlock: ctx.affectedBlock,
                recoverable: true,
              }),
            );
          }
        }

        walkEstree(target, { ...ctx, isTopLevelStmt: false });
        if (node.type === 'AssignmentExpression') {
          walkEstree(node.right, { ...ctx, isTopLevelStmt: false });
        }
        return;
      }

      case 'UnaryExpression': {
        const seCtx = ctx.sideEffectContext || (ctx.insideDerived ? 'PURE_DERIVED' : 'FUNCTION_BODY');
        if (node.operator === 'delete' && node.argument && node.argument.type === 'MemberExpression') {
          const objProv = evalExpressionProvenance(node.argument.object, ctx.localStack, ctx.currentBlockScope);
          const propKey = getStaticMemberKey(node.argument);
          const w = inspectWriteOnProvenance(objProv, propKey);
          for (const rw of w.reactiveWrites) {
            emitReactiveMutationDiag(seCtx, rw.signalName, rw.signalKind, `delete on ${rw.detail}`, spanOf(node), ctx);
          }
          if (w.writesUnknown && isPureContext(seCtx)) {
            if (seCtx === 'PURE_DERIVED') ctx.derivedHasSideEffect = true;
            ctx.diagRefs.push(
              addDiag({
                code: 'IUI-E305',
                severity: 'error',
                category: 'state',
                sourceSpan: spanOf(node),
                message: `Conservative purity rejection in ${seCtx}: delete on statically unprovable reference`,
                recoveryAction: 'isolate_block',
                affectedBlock: ctx.affectedBlock,
                recoverable: true,
              }),
            );
          }
        }
        walkEstree(node.argument, { ...ctx, isTopLevelStmt: false });
        return;
      }

      case 'CallExpression':
      case 'NewExpression': {
        const seCtx = ctx.sideEffectContext || (ctx.insideDerived ? 'PURE_DERIVED' : 'FUNCTION_BODY');
        if (node.callee.type === 'Identifier') {
          const cname = node.callee.name;
          if ((cname === 'state' || cname === 'derived' || cname === 'resource') && !ctx.allowReactiveTopLevelDecl) {
            ctx.diagRefs.push(
              addDiag({
                code: 'IUI-E304',
                severity: 'error',
                category: 'state',
                sourceSpan: spanOf(node),
                message: `"${cname}()" must only be called as a top-level const initializer in a :::js block`,
                recoveryAction: 'isolate_block',
                affectedBlock: ctx.affectedBlock,
                recoverable: true,
              }),
            );
          }
          if (cname === 'batch' && node.type === 'CallExpression') {
            const bArg = node.arguments[0];
            const validBatchFn =
              node.arguments.length === 1 &&
              bArg &&
              (bArg.type === 'ArrowFunctionExpression' || bArg.type === 'FunctionExpression') &&
              bArg.params.length === 0;
            if (!validBatchFn) {
              ctx.diagRefs.push(
                addDiag({
                  code: 'IUI-E304',
                  severity: 'error',
                  category: 'state',
                  sourceSpan: spanOf(node),
                  message: `batch() requires exactly 1 zero-argument function argument (found ${node.arguments.length} arg(s))`,
                  recoveryAction: 'isolate_block',
                  affectedBlock: ctx.affectedBlock,
                  recoverable: true,
                }),
              );
            }
            if (isPureContext(seCtx)) {
              if (seCtx === 'PURE_DERIVED') ctx.derivedHasSideEffect = true;
              ctx.diagRefs.push(
                addDiag({
                  code: 'IUI-E305',
                  severity: 'error',
                  category: 'state',
                  sourceSpan: spanOf(node),
                  message: `Illegal batch() transaction inside ${seCtx}`,
                  recoveryAction: 'isolate_block',
                  affectedBlock: ctx.affectedBlock,
                  recoverable: true,
                }),
              );
            } else if (seCtx === 'INITIALIZATION') {
              ctx.diagRefs.push(
                addDiag({
                  code: 'IUI-E304',
                  severity: 'error',
                  category: 'state',
                  sourceSpan: spanOf(node),
                  message: 'batch() is disallowed in INITIALIZATION; call batch() inside EVENT_HANDLER callbacks',
                  recoveryAction: 'isolate_block',
                  affectedBlock: ctx.affectedBlock,
                  recoverable: true,
                }),
              );
            }
          }
          if (node.type === 'NewExpression' && !['Map', 'Set', 'Date'].includes(cname)) {
            if (FORBIDDEN_GLOBALS.has(cname)) {
              ctx.diagRefs.push(
                addDiag({
                  code: 'IUI-E402',
                  severity: 'error',
                  category: 'security',
                  sourceSpan: spanOf(node),
                  message: `Forbidden constructor "new ${cname}()"`,
                  recoveryAction: 'isolate_block',
                  affectedBlock: ctx.affectedBlock,
                  recoverable: true,
                }),
              );
              return;
            }
            if (FORBIDDEN_REFLECTION_GLOBALS.has(cname)) {
              ctx.diagRefs.push(
                addDiag({
                  code: 'IUI-E403',
                  severity: 'error',
                  category: 'security',
                  sourceSpan: spanOf(node),
                  message: `Forbidden reflection constructor "new ${cname}()"`,
                  recoveryAction: 'isolate_block',
                  affectedBlock: ctx.affectedBlock,
                  recoverable: true,
                }),
              );
              return;
            }
          }
        }

        // R2 Unified Call-Site Reactive Provenance & Parameter-Sensitive Side-Effect Check
        // Runs in ALL contexts so read-only derived/resource writes are caught even inside EVENT_HANDLER!
        if (node.type === 'CallExpression') {
          const checkOutcome = (outcome) => {
            if (!outcome) return;
            if (outcome.kind === 'mutating_method') {
              for (const rw of outcome.writeInfo.reactiveWrites) {
                emitReactiveMutationDiag(seCtx, rw.signalName, rw.signalKind, `mutating method .${outcome.method}() on ${rw.detail}`, spanOf(node), ctx);
              }
              if (outcome.writeInfo.writesUnknown && isPureContext(seCtx)) {
                if (seCtx === 'PURE_DERIVED') ctx.derivedHasSideEffect = true;
                ctx.diagRefs.push(
                  addDiag({
                    code: 'IUI-E305',
                    severity: 'error',
                    category: 'state',
                    sourceSpan: spanOf(node),
                    message: `Conservative purity rejection in ${seCtx}: mutating method ".${outcome.method}()" on statically unprovable reference`,
                    recoveryAction: 'isolate_block',
                    affectedBlock: ctx.affectedBlock,
                    recoverable: true,
                  }),
                );
              }
            } else if (outcome.kind === 'static_fn') {
              const rec = fnGraph.get(outcome.fnId);
              if (rec) {
                if (seCtx === 'PURE_DERIVED') {
                  for (const dep of rec.reactiveReadDeps) ctx.derivedDependencies.add(dep);
                }
                // 1. Captured reactive signal mutations inside callee
                if (rec.mutatedSignals.size > 0) {
                  for (const [sig, info] of rec.mutatedSignals.entries()) {
                    emitReactiveMutationDiag(seCtx, sig, info.signalKind, `call chain (${info.chain.join(' -> ')})`, spanOf(node), ctx);
                  }
                } else if ((rec.mutatesState || rec.callsBatch) && isPureContext(seCtx)) {
                  if (seCtx === 'PURE_DERIVED') ctx.derivedHasSideEffect = true;
                  const chainStr = rec.mutationChain ? rec.mutationChain.join(' -> ') : outcome.name;
                  ctx.diagRefs.push(
                    addDiag({
                      code: 'IUI-E305',
                      severity: 'error',
                      category: 'state',
                      sourceSpan: spanOf(node),
                      message: `Illegal indirect side effect in ${seCtx}: calling "${outcome.name}()" via (${chainStr})`,
                      recoveryAction: 'isolate_block',
                      affectedBlock: ctx.affectedBlock,
                      recoverable: true,
                    }),
                  );
                } else if (rec.callsBatch && seCtx === 'INITIALIZATION') {
                  ctx.diagRefs.push(
                    addDiag({
                      code: 'IUI-E304',
                      severity: 'error',
                      category: 'state',
                      sourceSpan: spanOf(node),
                      message: `Illegal batch() call via "${outcome.name}()" in INITIALIZATION`,
                      recoveryAction: 'isolate_block',
                      affectedBlock: ctx.affectedBlock,
                      recoverable: true,
                    }),
                  );
                }
                if (rec.unprovableDynamic && isPureContext(seCtx)) {
                  if (seCtx === 'PURE_DERIVED') ctx.derivedHasSideEffect = true;
                  ctx.diagRefs.push(
                    addDiag({
                      code: 'IUI-E305',
                      severity: 'error',
                      category: 'state',
                      sourceSpan: spanOf(node),
                      message: `Conservative purity rejection in ${seCtx}: "${outcome.name}()" invokes a statically unprovable dynamic call`,
                      recoveryAction: 'isolate_block',
                      affectedBlock: ctx.affectedBlock,
                      recoverable: true,
                    }),
                  );
                }
                // 2. Parameter-sensitive side effects composed with actual argument provenances!
                const argProvs = outcome.argProvs || [];
                for (let j = 0; j < argProvs.length; j += 1) {
                  const pEff = rec.paramEffects[j];
                  if (!pEff) continue;
                  const argViolations = evaluateArgAgainstParamEffect(argProvs[j], pEff, outcome.name, j);
                  for (const v of argViolations) {
                    if (v.kind === 'reactive_write') {
                      emitReactiveMutationDiag(seCtx, v.signalName, v.signalKind, v.chain, spanOf(node), ctx);
                    } else if (v.kind === 'unknown_write' && isPureContext(seCtx)) {
                      if (seCtx === 'PURE_DERIVED') ctx.derivedHasSideEffect = true;
                      ctx.diagRefs.push(
                        addDiag({
                          code: 'IUI-E305',
                          severity: 'error',
                          category: 'state',
                          sourceSpan: spanOf(node),
                          message: `Conservative purity rejection in ${seCtx}: "${v.chain}" mutates statically unprovable reference`,
                          recoveryAction: 'isolate_block',
                          affectedBlock: ctx.affectedBlock,
                          recoverable: true,
                        }),
                      );
                    }
                  }
                }
              }
            } else if ((outcome.kind === 'pure_method' || outcome.kind === 'pure_local_mutation') && outcome.callbackFnIds) {
              for (const cb of outcome.callbackFnIds) {
                const rec = fnGraph.get(cb.fnId);
                if (!rec) continue;
                for (const [sig, info] of rec.mutatedSignals.entries()) {
                  emitReactiveMutationDiag(seCtx, sig, info.signalKind, `callback "${cb.name}" in .${outcome.name || outcome.method}() (${info.chain.join(' -> ')})`, spanOf(node), ctx);
                }
                if (rec.paramEffects[0]) {
                  const cbViolations = evaluateArgAgainstParamEffect(cb.elemProv, rec.paramEffects[0], cb.name, 0);
                  for (const v of cbViolations) {
                    if (v.kind === 'reactive_write') {
                      emitReactiveMutationDiag(seCtx, v.signalName, v.signalKind, `callback in .${outcome.name || outcome.method}(): ${v.chain}`, spanOf(node), ctx);
                    }
                  }
                }
                if (rec.unprovableDynamic && isPureContext(seCtx)) {
                  if (seCtx === 'PURE_DERIVED') ctx.derivedHasSideEffect = true;
                  ctx.diagRefs.push(
                    addDiag({
                      code: 'IUI-E305',
                      severity: 'error',
                      category: 'state',
                      sourceSpan: spanOf(node),
                      message: `Conservative purity rejection in ${seCtx}: callback "${cb.name}" in ".${outcome.name || outcome.method}()" is unprovably pure`,
                      recoveryAction: 'isolate_block',
                      affectedBlock: ctx.affectedBlock,
                      recoverable: true,
                    }),
                  );
                }
              }
            } else if (outcome.kind === 'unprovable_dynamic' && isPureContext(seCtx)) {
              if (seCtx === 'PURE_DERIVED') ctx.derivedHasSideEffect = true;
              ctx.diagRefs.push(
                addDiag({
                  code: 'IUI-E305',
                  severity: 'error',
                  category: 'state',
                  sourceSpan: spanOf(node),
                  message: `Conservative purity rejection in ${seCtx}: dynamic call "${outcome.name}" cannot be statically proven pure`,
                  recoveryAction: 'isolate_block',
                  affectedBlock: ctx.affectedBlock,
                  recoverable: true,
                }),
              );
            } else if (outcome.kind === 'conditional') {
              for (const br of outcome.branches) checkOutcome(br);
            }
          };
          checkOutcome(inspectCallPurity(node, ctx.localStack, ctx.currentBlockScope));
        }

        // Bind element provenance when walking inline array method callbacks (e.g. rows.value.map(item => ...))
        if (
          node.type === 'CallExpression' &&
          node.callee.type === 'MemberExpression' &&
          ['map', 'filter', 'forEach', 'find', 'findIndex', 'findLast', 'some', 'every', 'flatMap', 'sort'].includes(
            getStaticMemberKey(node.callee),
          )
        ) {
          const recvProv = evalExpressionProvenance(node.callee.object, ctx.localStack, ctx.currentBlockScope);
          const elemProv = stepMemberProv(recvProv, null);
          const mName = getStaticMemberKey(node.callee);
          walkEstree(node.callee, { ...ctx, isTopLevelStmt: false, allowReactiveTopLevelDecl: false });
          for (const arg of node.arguments) {
            if (arg.type === 'ArrowFunctionExpression' || arg.type === 'FunctionExpression') {
              const bound = mName === 'sort' ? [elemProv, elemProv] : [elemProv];
              walkEstree(arg, { ...ctx, isTopLevelStmt: false, allowReactiveTopLevelDecl: false, boundParamProvs: bound });
            } else {
              walkEstree(arg, { ...ctx, isTopLevelStmt: false, allowReactiveTopLevelDecl: false });
            }
          }
          return;
        }

        walkEstree(node.callee, { ...ctx, isTopLevelStmt: false, allowReactiveTopLevelDecl: false });
        for (const arg of node.arguments) {
          walkEstree(arg, { ...ctx, isTopLevelStmt: false, allowReactiveTopLevelDecl: false });
        }
        return;
      }

      case 'ObjectExpression': {
        for (const prop of node.properties) {
          if (prop.type === 'SpreadElement') {
            walkEstree(prop.argument, { ...ctx, isTopLevelStmt: false });
          } else if (prop.type === 'Property') {
            const k =
              !prop.computed && prop.key.type === 'Identifier'
                ? prop.key.name
                : prop.key.type === 'Literal'
                  ? String(prop.key.value)
                  : null;
            if (k === '__proto__') {
              ctx.diagRefs.push(
                addDiag({
                  code: 'IUI-E403',
                  severity: 'error',
                  category: 'security',
                  sourceSpan: spanOf(prop),
                  message: 'Object literal key "__proto__" is forbidden',
                  recoveryAction: 'isolate_block',
                  affectedBlock: ctx.affectedBlock,
                  recoverable: true,
                }),
              );
            }
            if (prop.computed) {
              walkEstree(prop.key, { ...ctx, isTopLevelStmt: false });
            }
            walkEstree(prop.value, { ...ctx, isTopLevelStmt: false });
          }
        }
        return;
      }

      case 'JSXElement': {
        ctx.containsJsx = true;
        const converted = analyzeEmbeddedEstreeJsx(node, ctx);
        if (converted) ctx.nestedJsxElements.push(converted);
        return;
      }

      case 'JSXFragment': {
        ctx.containsJsx = true;
        for (const ch of node.children || []) {
          walkEstree(ch, ctx);
        }
        return;
      }

      case 'JSXExpressionContainer': {
        if (node.expression && node.expression.type !== 'JSXEmptyExpression') {
          walkEstree(node.expression, { ...ctx, isTopLevelStmt: false });
        }
        return;
      }

      case 'JSXText':
      case 'Literal':
      case 'EmptyStatement':
      case 'BreakStatement':
      case 'ContinueStatement':
      case 'ThisExpression':
        return;

      default: {
        // Generic child walk for standard ESTree nodes
        for (const [k, v] of Object.entries(node)) {
          if (k === 'type' || k === 'start' || k === 'end' || k === 'loc' || k === 'range') continue;
          if (Array.isArray(v)) {
            for (const item of v) {
              if (item && typeof item.type === 'string') {
                walkEstree(item, { ...ctx, isTopLevelStmt: false });
              }
            }
          } else if (v && typeof v.type === 'string') {
            walkEstree(v, { ...ctx, isTopLevelStmt: false });
          }
        }
      }
    }
  };

  // Validate an embedded Acorn-JSX element (e.g. inside items.map(item => <Row key={item.id}>...</Row>))
  const analyzeEmbeddedEstreeJsx = (jsxEl, ctx) => {
    const spanOf = (n) => mapEstreeSpan(n, ctx.utf16ToByte, ctx.offsetDelta);
    const compName = estreeJsxTagName(jsxEl.openingElement.name);
    const span = spanOf(jsxEl);
    const elDiagRefs = [];
    const contract = registry.byName.get(compName);

    if (!contract) {
      elDiagRefs.push(
        addDiag({
          code: 'IUI-E203',
          severity: 'error',
          category: 'component',
          sourceSpan: span,
          message: `Unknown component <${compName}> inside JSX expression`,
          recoveryAction: 'isolate_node',
          affectedBlock: ctx.affectedBlock,
          recoverable: true,
        }),
      );
    } else if (!contract.enabledInV1) {
      elDiagRefs.push(
        addDiag({
          code: 'IUI-E404',
          severity: 'error',
          category: 'security',
          sourceSpan: span,
          message: `Component <${compName}> requires unauthorized capability (${contract.capabilityRequirements.join(', ')}) disabled in v1.0`,
          recoveryAction: 'isolate_block',
          affectedBlock: ctx.affectedBlock,
          recoverable: true,
        }),
      );
    }

    const attributes = [];
    const events = [];
    const seenProps = new Set();
    let localKey = null;

    for (const attr of jsxEl.openingElement.attributes || []) {
      if (attr.type === 'JSXSpreadAttribute') {
        elDiagRefs.push(
          addDiag({
            code: 'IUI-E204',
            severity: 'error',
            category: 'component',
            sourceSpan: spanOf(attr),
            message: 'JSX spread attributes are forbidden in v1.0',
            recoveryAction: 'drop_prop',
            affectedBlock: ctx.affectedBlock,
            recoverable: true,
          }),
        );
        continue;
      }
      const pName = attr.name.name;
      const aSpan = spanOf(attr);
      if (seenProps.has(pName)) {
        elDiagRefs.push(
          addDiag({
            code: 'IUI-E205',
            severity: 'error',
            category: 'component',
            sourceSpan: aSpan,
            message: `Duplicate attribute "${pName}" on <${compName}>`,
            recoveryAction: 'drop_prop',
            affectedBlock: ctx.affectedBlock,
            recoverable: true,
          }),
        );
      }
      seenProps.add(pName);

      if (pName === 'key') {
        if (attr.value && attr.value.type === 'Literal') {
          localKey = String(attr.value.value);
        } else if (attr.value && attr.value.type === 'JSXExpressionContainer') {
          walkEstree(attr.value.expression, { ...ctx, isTopLevelStmt: false });
          localKey = `expr:${ctx.sliceRaw.slice(attr.value.expression.start + ctx.offsetDelta, attr.value.expression.end + ctx.offsetDelta)}`;
        }
        attributes.push({
          type: 'Attribute',
          name: 'key',
          valueKind: attr.value && attr.value.type === 'Literal' ? 'string' : 'expression',
          ...(attr.value && attr.value.type === 'Literal' ? { literalValue: String(attr.value.value) } : {}),
          sourceSpan: aSpan,
          completionStatus: 'COMMITTED',
          executionEligibility: 'NOT_APPLICABLE',
          synthetic: false,
          scope: { scopeKind: 'jsx_local', scopeId: ctx.scopeId, parentScopeId: ctx.parentScopeId },
          identity: {
            nodeId: `${ctx.parentScopePath}/${compName}:attr:key`,
            blockId: ctx.affectedBlock,
            parentScopePath: ctx.parentScopePath,
            localKey: null,
            componentType: compName,
            stateDeclarationId: null,
          },
          diagnosticRefs: [],
        });
        continue;
      }

      if (registry.disallowedUniversalProps.has(pName)) {
        elDiagRefs.push(
          addDiag({
            code: 'IUI-E204',
            severity: 'error',
            category: 'security',
            sourceSpan: aSpan,
            message: `Disallowed prop "${pName}" on <${compName}>`,
            recoveryAction: 'drop_prop',
            affectedBlock: ctx.affectedBlock,
            recoverable: true,
          }),
        );
        continue;
      }

      if (/^on[A-Z]/.test(pName)) {
        const evDef = contract ? contract.eventsByName.get(pName) : null;
        let handlerKind = 'invalid';
        let execElig = 'BLOCKED_INVALID';
        const evExprNode =
          attr.value && attr.value.type === 'JSXExpressionContainer' ? attr.value.expression : null;
        const innerRefs = new Set();
        const innerNestedJsx = [];
        const innerDiags = [];

        if (!evDef) {
          innerDiags.push(
            addDiag({
              code: 'IUI-E206',
              severity: 'error',
              category: 'component',
              sourceSpan: aSpan,
              message: `Event "${pName}" is not supported on <${compName}>`,
              recoveryAction: 'disable_event',
              affectedBlock: ctx.affectedBlock,
              recoverable: true,
            }),
          );
        } else if (!evExprNode) {
          innerDiags.push(
            addDiag({
              code: 'IUI-E206',
              severity: 'error',
              category: 'component',
              sourceSpan: aSpan,
              message: `Event "${pName}" must be bound to a function expression or function identifier`,
              recoveryAction: 'disable_event',
              affectedBlock: ctx.affectedBlock,
              recoverable: true,
            }),
          );
        } else {
          if (evExprNode.type === 'ArrowFunctionExpression' || evExprNode.type === 'FunctionExpression') {
            handlerKind = 'arrow_function';
          } else if (evExprNode.type === 'Identifier') {
            const sym = lookupSymbol(evExprNode.name, ctx.localStack, ctx.currentBlockScope);
            if (sym && sym.info.kind === 'function') {
              handlerKind = 'function_reference';
            }
          }
          if (handlerKind === 'invalid') {
            innerDiags.push(
              addDiag({
                code: 'IUI-E206',
                severity: 'error',
                category: 'component',
                sourceSpan: aSpan,
                message: `Event "${pName}" expression must be a function, not "${evExprNode.type}"`,
                recoveryAction: 'disable_event',
                affectedBlock: ctx.affectedBlock,
                recoverable: true,
              }),
            );
          }
          walkEstree(evExprNode, {
            ...ctx,
            diagRefs: innerDiags,
            referencedIdentifiers: innerRefs,
            nestedJsxElements: innerNestedJsx,
            isTopLevelStmt: false,
            sideEffectContext: 'EVENT_HANDLER',
          });
          if (innerDiags.length === 0) execElig = 'ELIGIBLE';
        }
        elDiagRefs.push(...innerDiags);
        events.push({
          type: 'EventBinding',
          eventName: pName,
          handlerKind,
          expression: {
            type: 'Expression',
            raw: evExprNode ? ctx.sliceRaw.slice(evExprNode.start + ctx.offsetDelta, evExprNode.end + ctx.offsetDelta) : '',
            estreeKind: evExprNode ? evExprNode.type : 'Invalid',
            referencedIdentifiers: Array.from(innerRefs),
            containsJsx: innerNestedJsx.length > 0,
            sourceSpan: evExprNode ? spanOf(evExprNode) : aSpan,
            completionStatus: innerDiags.length === 0 ? 'COMMITTED' : 'REJECTED',
            executionEligibility: execElig,
            synthetic: false,
            scope: { scopeKind: 'jsx_local', scopeId: ctx.scopeId, parentScopeId: ctx.parentScopeId },
            identity: {
              nodeId: `${ctx.parentScopePath}/${compName}:evt:${pName}`,
              blockId: ctx.affectedBlock,
              parentScopePath: ctx.parentScopePath,
              localKey: null,
              componentType: compName,
              stateDeclarationId: null,
            },
            diagnosticRefs: innerDiags,
          },
          sourceSpan: aSpan,
          completionStatus: innerDiags.length === 0 ? 'COMMITTED' : 'REJECTED',
          executionEligibility: execElig,
          synthetic: false,
          scope: { scopeKind: 'jsx_local', scopeId: ctx.scopeId, parentScopeId: ctx.parentScopeId },
          identity: {
            nodeId: `${ctx.parentScopePath}/${compName}:event:${pName}`,
            blockId: ctx.affectedBlock,
            parentScopePath: ctx.parentScopePath,
            localKey: null,
            componentType: compName,
            stateDeclarationId: null,
          },
          diagnosticRefs: innerDiags,
        });
        continue;
      }

      const propDef = contract ? contract.propsByName.get(pName) : null;
      const attrDiags = [];
      if (contract && !propDef) {
        attrDiags.push(
          addDiag({
            code: 'IUI-E204',
            severity: 'error',
            category: 'component',
            sourceSpan: aSpan,
            message: `Unknown prop "${pName}" on <${compName}>`,
            recoveryAction: 'drop_prop',
            affectedBlock: ctx.affectedBlock,
            recoverable: true,
          }),
        );
      }

      if (attr.value && attr.value.type === 'JSXExpressionContainer') {
        walkEstree(attr.value.expression, {
          ...ctx,
          diagRefs: attrDiags,
          isTopLevelStmt: false,
          sideEffectContext: 'PURE_PROP',
        });
      }

      let staticTypeStatus = 'NOT_APPLICABLE';
      if (propDef) {
        let inferred = null;
        if (!attr.value) {
          inferred = { kind: 'boolean', literalValue: true };
        } else if (attr.value.type === 'Literal') {
          inferred = { kind: 'string', literalValue: String(attr.value.value) };
        } else if (attr.value.type === 'JSXExpressionContainer') {
          inferred = inferStaticExprType(attr.value.expression, (nm) =>
            lookupSymbol(nm, ctx.localStack, ctx.currentBlockScope),
          );
        }
        const typeRes = validatePropStaticType(propDef, contract, inferred);
        staticTypeStatus = typeRes.status;
        if (typeRes.status === 'STATIC_INVALID') {
          attrDiags.push(
            addDiag({
              code: typeRes.code || 'IUI-E204',
              severity: 'error',
              category: typeRes.code === 'IUI-E304' ? 'state' : typeRes.code === 'IUI-E406' ? 'resource' : 'component',
              sourceSpan: aSpan,
              message: `${typeRes.reason} on <${compName}>`,
              recoveryAction: 'drop_prop',
              affectedBlock: ctx.affectedBlock,
              recoverable: true,
            }),
          );
        }
      }

      const attrHasErr = attrDiags.some((i) => diagnostics[i].severity === 'error');
      elDiagRefs.push(...attrDiags);
      attributes.push({
        type: 'Attribute',
        name: pName,
        valueKind:
          !attr.value
            ? 'boolean_shorthand'
            : attr.value.type === 'Literal'
              ? 'string'
              : 'expression',
        ...(attr.value && attr.value.type === 'Literal' ? { literalValue: String(attr.value.value) } : {}),
        ...(!attr.value ? { literalValue: true } : {}),
        staticTypeStatus,
        sourceSpan: aSpan,
        completionStatus: attrHasErr ? 'REJECTED' : 'COMMITTED',
        executionEligibility: attrHasErr
          ? 'BLOCKED_INVALID'
          : attr.value && attr.value.type === 'JSXExpressionContainer'
            ? 'ELIGIBLE'
            : 'NOT_APPLICABLE',
        synthetic: false,
        scope: { scopeKind: 'jsx_local', scopeId: ctx.scopeId, parentScopeId: ctx.parentScopeId },
        identity: {
          nodeId: `${ctx.parentScopePath}/${compName}:attr:${pName}`,
          blockId: ctx.affectedBlock,
          parentScopePath: ctx.parentScopePath,
          localKey: null,
          componentType: compName,
          stateDeclarationId: null,
        },
        diagnosticRefs: attrDiags,
      });
    }

    if (contract) {
      for (const reqProp of contract.requiredProps) {
        if (!seenProps.has(reqProp)) {
          elDiagRefs.push(
            addDiag({
              code: 'IUI-E204',
              severity: 'error',
              category: 'component',
              sourceSpan: span,
              message: `Missing required prop "${reqProp}" on <${compName}>`,
              recoveryAction: 'isolate_node',
              affectedBlock: ctx.affectedBlock,
              recoverable: true,
            }),
          );
        }
      }
    }

    const childNodes = [];
    for (const ch of jsxEl.children || []) {
      if (ch.type === 'JSXElement') {
        const sub = analyzeEmbeddedEstreeJsx(ch, {
          ...ctx,
          parentScopePath: `${ctx.parentScopePath}/${compName}:${localKey || '0'}`,
        });
        if (sub) childNodes.push(sub);
      } else if (ch.type === 'JSXExpressionContainer' && ch.expression.type !== 'JSXEmptyExpression') {
        walkEstree(ch.expression, { ...ctx, isTopLevelStmt: false });
      }
    }

    ctx.diagRefs.push(...elDiagRefs);
    return {
      type: 'JSXElement',
      componentName: compName,
      selfClosing: jsxEl.openingElement.selfClosing,
      syntheticAutoClosed: false,
      sourceSpan: span,
      completionStatus: elDiagRefs.length === 0 ? 'COMMITTED' : 'REJECTED',
      executionEligibility: elDiagRefs.length === 0 ? 'ELIGIBLE' : 'BLOCKED_INVALID',
      synthetic: false,
      scope: { scopeKind: 'jsx_local', scopeId: ctx.scopeId, parentScopeId: ctx.parentScopeId },
      identity: {
        nodeId: `${ctx.parentScopePath}/${compName}:${localKey || '0'}`,
        blockId: ctx.affectedBlock,
        parentScopePath: ctx.parentScopePath,
        localKey,
        componentType: compName,
        stateDeclarationId: null,
      },
      diagnosticRefs: elDiagRefs,
      attributes,
      events,
      children: childNodes,
    };
  };

  // Detect circular derived dependencies inside a scope
  const checkDerivedCycles = (derivedDepsMap, scopeId, affectedBlock, blockSpan, diagRefs) => {
    const visited = new Set();
    const visiting = new Set();

    const dfs = (sym) => {
      if (visiting.has(sym)) return true;
      if (visited.has(sym)) return false;
      visiting.add(sym);
      const deps = derivedDepsMap.get(sym) || [];
      for (const dep of deps) {
        if (derivedDepsMap.has(dep) && dfs(dep)) return true;
      }
      visiting.delete(sym);
      visited.add(sym);
      return false;
    };

    for (const sym of derivedDepsMap.keys()) {
      if (dfs(sym)) {
        diagRefs.push(
          addDiag({
            code: 'IUI-E306',
            severity: 'error',
            category: 'state',
            sourceSpan: blockSpan,
            message: `Circular derived() dependency cycle involving "${sym}" in scope "${scopeId}"`,
            recoveryAction: 'isolate_block',
            affectedBlock,
            recoverable: true,
          }),
        );
        return;
      }
    }
  };

  const docDerivedDeps = new Map();

  // Analyze a top-level JavaScriptBlock
  const analyzeJsBlock = (rawJs, topIndex) => {
    const diagRefs = [...rawJs.diagnosticRefs];
    const isDocScope = rawJs.blockScopeMode === 'document';
    let targetBlock = null;
    if (isDocScope) {
      if (activeBlockScope && activeBlockScope.hasEmittedJsx) activeBlockScope = null;
    } else if (rawJs.explicitBlockName) {
      targetBlock = createOrGetBlockScope(rawJs.explicitBlockName);
    } else if (!activeBlockScope || activeBlockScope.hasEmittedJsx) {
      targetBlock = createOrGetBlockScope(null);
    } else {
      targetBlock = activeBlockScope;
    }

    const scopeId = isDocScope ? 'doc' : targetBlock.blockId;
    const parentScopeId = isDocScope ? null : 'doc';
    const affectedBlock = scopeId;
    const nodeId = `${scopeId}/js:${topIndex}`;
    const targetMap = isDocScope ? documentSymbols : targetBlock.symbols;
    const derivedDepsMap = isDocScope ? docDerivedDeps : targetBlock.derivedDeps;

    // Attach affectedBlock to any lexer diagnostics on this block
    for (const dIdx of diagRefs) {
      if (diagnostics[dIdx].affectedBlock === null) {
        diagnostics[dIdx].affectedBlock = affectedBlock;
      }
    }

    const declarations = [];
    const stateDeclarations = [];
    const derivedDeclarations = [];
    const resourceReferences = [];
    const helperFunctions = [];

    if (!rawJs.closed) {
      // HARD INVARIANT: Incomplete JS MUST NEVER be ELIGIBLE for execution!
      return {
        type: 'JavaScriptBlock',
        sourceSpan: rawJs.sourceSpan,
        completionStatus: isStreaming ? 'PENDING' : 'REJECTED',
        executionEligibility: isStreaming ? 'DEFERRED_INCOMPLETE' : 'BLOCKED_INVALID',
        synthetic: false,
        scope: {
          scopeKind: isDocScope ? 'document' : 'block',
          scopeId,
          parentScopeId,
          declaredSymbols: [],
        },
        identity: {
          nodeId,
          blockId: affectedBlock,
          parentScopePath: scopeId,
          localKey: null,
          componentType: null,
          stateDeclarationId: null,
        },
        diagnosticRefs: diagRefs,
        blockScopeMode: rawJs.blockScopeMode,
        explicitBlockName: rawJs.explicitBlockName,
        closed: false,
        rawCode: rawJs.rawCode,
        declarations,
        stateDeclarations,
        derivedDeclarations,
        resourceReferences,
        helperFunctions,
      };
    }

    const utf16ToByte = sourceBuffer.buildUtf16ToByteMap(rawJs.bodyStartIdx, rawJs.bodyEndIdx);
    let estree = null;
    try {
      estree = JsJsxParser.parse(rawJs.rawCode, {
        ecmaVersion: 2022,
        sourceType: 'script',
        ranges: true,
      });
    } catch (err) {
      const errPos = typeof err.pos === 'number' ? Math.min(err.pos, utf16ToByte.length - 1) : 0;
      const errByte = utf16ToByte[errPos] ?? rawJs.sourceSpan.startByte;
      const isDupDecl = /Identifier ['"][^'"]+['"] has already been declared/i.test(err.message || '');
      diagRefs.push(
        addDiag({
          code: isDupDecl ? 'IUI-E302' : 'IUI-E401',
          severity: 'error',
          category: isDupDecl ? 'scope' : 'syntax',
          sourceSpan: sourceBuffer.spanFromBytes(errByte, Math.min(rawJs.sourceSpan.endByte, errByte + 1)),
          message: isDupDecl ? `Duplicate declaration: ${err.message}` : `JavaScript syntax error: ${err.message}`,
          recoveryAction: 'isolate_block',
          affectedBlock,
          recoverable: true,
        }),
      );
    }

    if (estree) {
      // Pass 1: register top-level declarations (functions, state, derived, resource, const/let)
      const pendingDerivedChecks = [];
      const topLevelFnNodes = [];
      const pendingConstAliases = [];
      const pendingTopVarInits = [];
      for (const stmt of estree.body) {
        if (stmt.type === 'FunctionDeclaration' && stmt.id) {
          const span = mapEstreeSpan(stmt, utf16ToByte, 0);
          const fnRec = createFnRecord(stmt.id.name, scopeId, stmt.params.length);
          registerSymbol(targetMap, scopeId, stmt.id.name, 'function', span, diagRefs, affectedBlock, {
            fnId: fnRec.fnId,
          });
          declarations.push(stmt.id.name);
          helperFunctions.push(stmt.id.name);
          topLevelFnNodes.push({ rec: fnRec, node: stmt });
        } else if (stmt.type === 'VariableDeclaration') {
          if (stmt.kind === 'var') {
            diagRefs.push(
              addDiag({
                code: 'IUI-E401',
                severity: 'error',
                category: 'syntax',
                sourceSpan: mapEstreeSpan(stmt, utf16ToByte, 0),
                message: '"var" declaration is forbidden; use "const" or "let"',
                recoveryAction: 'isolate_block',
                affectedBlock,
                recoverable: true,
              }),
            );
          }
          for (const decl of stmt.declarations) {
            const dSpan = mapEstreeSpan(decl, utf16ToByte, 0);
            const init = decl.init;
            const calleeName =
              init && init.type === 'CallExpression' && init.callee.type === 'Identifier'
                ? init.callee.name
                : null;

            if (decl.id.type === 'Identifier' && calleeName === 'state') {
              const name = decl.id.name;
              const stateDeclId = `state::${scopeId}::${name}`;
              const arg0 = init.arguments[0];
              const initStaticType = arg0
                ? inferStaticExprType(arg0, (nm) => lookupSymbol(nm, [], targetBlock))
                : { kind: 'unknown' };
              registerSymbol(targetMap, scopeId, name, 'state', dSpan, diagRefs, affectedBlock, {
                initStaticType,
              });
              declarations.push(name);
              if (targetBlock) {
                targetBlock.stateCount += 1;
                if (targetBlock.stateCount > parsed.limits.maxStateDeclarationsPerBlock) {
                  diagRefs.push(
                    addDiag({
                      code: 'IUI-E503',
                      severity: 'error',
                      category: 'limits',
                      sourceSpan: dSpan,
                      message: `State declaration count exceeded maxStateDeclarationsPerBlock (${parsed.limits.maxStateDeclarationsPerBlock})`,
                      recoveryAction: 'isolate_block',
                      affectedBlock,
                      recoverable: true,
                    }),
                  );
                }
              }
              const sDiags = [];
              if (stmt.kind !== 'const') {
                sDiags.push(
                  addDiag({
                    code: 'IUI-E304',
                    severity: 'error',
                    category: 'state',
                    sourceSpan: dSpan,
                    message: `state() handle "${name}" must be declared with "const", not "${stmt.kind}"`,
                    recoveryAction: 'isolate_block',
                    affectedBlock,
                    recoverable: true,
                  }),
                );
              }
              // P01-05: Strict state(init) exact arity === 1 (no spread, no extra args)
              const hasSpreadArg = init.arguments.some((a) => a.type === 'SpreadElement');
              if (init.arguments.length !== 1 || hasSpreadArg) {
                sDiags.push(
                  addDiag({
                    code: 'IUI-E304',
                    severity: 'error',
                    category: 'state',
                    sourceSpan: dSpan,
                    message: `state("${name}") expects exactly 1 initializer argument (found ${init.arguments.length}${hasSpreadArg ? ' with spread' : ''})`,
                    recoveryAction: 'isolate_block',
                    affectedBlock,
                    recoverable: true,
                  }),
                );
              }
              const serializable = Boolean(arg0 && !hasSpreadArg && isSerializableInit(arg0));
              if (init.arguments.length === 1 && !hasSpreadArg && !serializable) {
                sDiags.push(
                  addDiag({
                    code: 'IUI-E304',
                    severity: 'error',
                    category: 'state',
                    sourceSpan: dSpan,
                    message: `state("${name}") initializer must be a JSON-serializable value (not a function/closure)`,
                    recoveryAction: 'isolate_block',
                    affectedBlock,
                    recoverable: true,
                  }),
                );
              }
              diagRefs.push(...sDiags);
              stateDeclarations.push({
                type: 'StateDeclaration',
                name,
                sourceSpan: dSpan,
                completionStatus: sDiags.length === 0 ? 'COMMITTED' : 'REJECTED',
                executionEligibility: sDiags.length === 0 ? 'ELIGIBLE' : 'BLOCKED_INVALID',
                synthetic: false,
                scope: { scopeKind: isDocScope ? 'document' : 'block', scopeId, parentScopeId },
                identity: {
                  nodeId: `${scopeId}/state:${name}`,
                  blockId: affectedBlock,
                  parentScopePath: scopeId,
                  localKey: name,
                  componentType: null,
                  stateDeclarationId: stateDeclId,
                },
                diagnosticRefs: sDiags,
                initializerRaw: arg0 ? rawJs.rawCode.slice(arg0.start, arg0.end) : '',
                initializerKind: classifyInitializerKind(arg0),
                serializable,
              });
            } else if (decl.id.type === 'Identifier' && calleeName === 'derived') {
              const name = decl.id.name;
              registerSymbol(targetMap, scopeId, name, 'derived', dSpan, diagRefs, affectedBlock);
              declarations.push(name);
              pendingDerivedChecks.push({ name, stmt, decl, init, dSpan });
            } else if (decl.id.type === 'Identifier' && calleeName === 'resource') {
              const name = decl.id.name;
              registerSymbol(targetMap, scopeId, name, 'resource', dSpan, diagRefs, affectedBlock);
              declarations.push(name);
              const rDiags = [];
              if (stmt.kind !== 'const') {
                rDiags.push(
                  addDiag({
                    code: 'IUI-E406',
                    severity: 'error',
                    category: 'resource',
                    sourceSpan: dSpan,
                    message: `resource("${name}") handle must be declared with "const", not "${stmt.kind}"`,
                    recoveryAction: 'isolate_block',
                    affectedBlock,
                    recoverable: true,
                  }),
                );
              }
              const hasSpread = init.arguments.some((a) => a.type === 'SpreadElement');
              if (init.arguments.length < 1 || init.arguments.length > 2 || hasSpread) {
                rDiags.push(
                  addDiag({
                    code: 'IUI-E406',
                    severity: 'error',
                    category: 'resource',
                    sourceSpan: dSpan,
                    message: `resource("${name}") expects 1 or 2 arguments (found ${init.arguments.length})`,
                    recoveryAction: 'isolate_block',
                    affectedBlock,
                    recoverable: true,
                  }),
                );
              }
              const arg0 = init.arguments[0];
              const arg1 = init.arguments[1];
              const kindStr = arg0 && arg0.type === 'Literal' && typeof arg0.value === 'string' ? arg0.value : null;
              if (!kindStr || !ALLOWED_RESOURCE_KINDS.has(kindStr)) {
                rDiags.push(
                  addDiag({
                    code: 'IUI-E406',
                    severity: 'error',
                    category: 'resource',
                    sourceSpan: dSpan,
                    message: `Invalid resource kind "${kindStr ?? 'non-literal'}" (allowed: ${Array.from(ALLOWED_RESOURCE_KINDS).join(', ')})`,
                    recoveryAction: 'isolate_block',
                    affectedBlock,
                    recoverable: true,
                  }),
                );
              }
              let paramsObj = {};
              if (arg1) {
                const evalRes = evalStaticJsonNode(arg1);
                if (!evalRes.ok || typeof evalRes.value !== 'object' || Array.isArray(evalRes.value) || evalRes.value === null) {
                  rDiags.push(
                    addDiag({
                      code: 'IUI-E406',
                      severity: 'error',
                      category: 'resource',
                      sourceSpan: dSpan,
                      message: `resource("${name}") params must be a static object literal`,
                      recoveryAction: 'isolate_block',
                      affectedBlock,
                      recoverable: true,
                    }),
                  );
                } else if (hasForbiddenExternalUrl(evalRes.value)) {
                  rDiags.push(
                    addDiag({
                      code: 'IUI-E406',
                      severity: 'error',
                      category: 'security',
                      sourceSpan: dSpan,
                      message: `resource("${name}") forbids arbitrary external URLs; use authoritative SKU/snapshot identifiers only`,
                      recoveryAction: 'isolate_block',
                      affectedBlock,
                      recoverable: true,
                    }),
                  );
                } else {
                  paramsObj = evalRes.value;
                }
              }
              diagRefs.push(...rDiags);
              const validKind = kindStr && ALLOWED_RESOURCE_KINDS.has(kindStr) ? kindStr : 'catalog.sku';
              const resNode = {
                type: 'ResourceReference',
                name,
                resourceKind: validKind,
                params: paramsObj,
                readOnly: true,
                authoritative: validKind.startsWith('catalog.') || validKind === 'merchant.hours',
                sourceSpan: dSpan,
                completionStatus: rDiags.length === 0 ? 'COMMITTED' : 'REJECTED',
                executionEligibility: rDiags.length === 0 ? 'ELIGIBLE' : 'BLOCKED_INVALID',
                synthetic: false,
                scope: { scopeKind: isDocScope ? 'document' : 'block', scopeId, parentScopeId },
                identity: {
                  nodeId: `${scopeId}/resource:${name}`,
                  blockId: affectedBlock,
                  parentScopePath: scopeId,
                  localKey: name,
                  componentType: null,
                  stateDeclarationId: `resource::${scopeId}::${name}`,
                },
                diagnosticRefs: rDiags,
              };
              resourceReferences.push(resNode);
              if (rDiags.length === 0) {
                resourcePrefetchPlan.push({
                  declarationId: resNode.identity.stateDeclarationId,
                  resourceKind: validKind,
                  params: paramsObj,
                  blockId: affectedBlock,
                  readyForPrefetch: true,
                });
              }
            } else if (
              decl.id.type === 'Identifier' &&
              init &&
              (init.type === 'ArrowFunctionExpression' || init.type === 'FunctionExpression')
            ) {
              if (stmt.kind === 'const') {
                const fnRec = createFnRecord(decl.id.name, scopeId, init.params.length);
                registerSymbol(targetMap, scopeId, decl.id.name, 'function', dSpan, diagRefs, affectedBlock, {
                  fnId: fnRec.fnId,
                });
                declarations.push(decl.id.name);
                helperFunctions.push(decl.id.name);
                topLevelFnNodes.push({ rec: fnRec, node: init });
              } else {
                // let fn = () => ... is mutable, so do NOT grant static const fnId (treated as dynamic if called in derived)
                registerSymbol(targetMap, scopeId, decl.id.name, stmt.kind, dSpan, diagRefs, affectedBlock);
                declarations.push(decl.id.name);
              }
            } else {
              const initStaticType =
                decl.id.type === 'Identifier' && stmt.kind === 'const' && init
                  ? inferStaticExprType(init, (nm) => lookupSymbol(nm, [], targetBlock))
                  : null;
              const initProv =
                decl.id.type === 'Identifier' && init
                  ? evalExpressionProvenance(init, [], targetBlock)
                  : PROV_PRIMITIVE;
              for (const nm of extractPatternNames(decl.id)) {
                registerSymbol(
                  targetMap,
                  scopeId,
                  nm,
                  stmt.kind,
                  dSpan,
                  diagRefs,
                  affectedBlock,
                  decl.id.type === 'Identifier'
                    ? { ...(initStaticType ? { initStaticType } : {}), provenance: initProv }
                    : { provenance: stepMemberProv(initProv, null) },
                );
                declarations.push(nm);
              }
              if (decl.id.type === 'Identifier' && init) {
                pendingTopVarInits.push({ name: decl.id.name, init });
              }
              if (decl.id.type === 'Identifier' && stmt.kind === 'const' && init && init.type === 'Identifier') {
                pendingConstAliases.push({ aliasName: decl.id.name, targetName: init.name });
              }
            }
          }
        }
      }

      // Resolve top-level const function & reactive handle/value aliases (e.g., const g = f; const alias = x;)
      for (const al of pendingConstAliases) {
        const tgt = lookupSymbol(al.targetName, [], targetBlock);
        const cur = targetMap.get(al.aliasName);
        if (cur && tgt?.info?.fnId) {
          cur.fnId = tgt.info.fnId;
        }
        if (cur && tgt) {
          cur.provenance = evalExpressionProvenance({ type: 'Identifier', name: al.targetName }, [], targetBlock);
        }
      }

      // R2: Two-round parameter-sensitive call-graph & return-provenance fixed-point analysis
      // Round 1 discovers direct effects, parameter forwarding & return provenances;
      // Round 2 resolves variables initialized from helper return values (e.g. const a = getItems(); a.push(1);)
      for (const fnItem of topLevelFnNodes) {
        analyzeFunctionBodyForGraph(fnItem.rec, fnItem.node, [], targetBlock);
      }
      propagateFnGraphFixedPoint();
      for (const tv of pendingTopVarInits) {
        const cur = targetMap.get(tv.name);
        if (cur) {
          cur.provenance = evalExpressionProvenance(tv.init, [], targetBlock);
          if (tv.init.type === 'CallExpression' && tv.init.callee.type === 'Identifier') {
            const calleeSym = lookupSymbol(tv.init.callee.name, [], targetBlock);
            const calleeRec = calleeSym?.info?.fnId ? fnGraph.get(calleeSym.info.fnId) : null;
            if (calleeRec?.returnedFnId) {
              cur.fnId = calleeRec.returnedFnId;
            }
          }
        }
      }
      if (topLevelFnNodes.some((f) => f.rec.returnProv.kind !== 'LOCAL_PRIMITIVE' && f.rec.returnProv.kind !== 'FRESH_LOCAL_VALUE')) {
        for (const fnItem of topLevelFnNodes) {
          analyzeFunctionBodyForGraph(fnItem.rec, fnItem.node, [], targetBlock);
        }
        propagateFnGraphFixedPoint();
      }

      // Pass 2: validate derived declarations specifically (arity, zero-arg, purity & transitive dependency tracking)
      for (const item of pendingDerivedChecks) {
        const { name, stmt, init, dSpan } = item;
        const fnArg = init.arguments[0];
        const dDiags = [];
        const deps = new Set();
        let pure = true;
        if (stmt.kind !== 'const') {
          pure = false;
          dDiags.push(
            addDiag({
              code: 'IUI-E304',
              severity: 'error',
              category: 'state',
              sourceSpan: dSpan,
              message: `derived("${name}") must be declared with "const", not "${stmt.kind}"`,
              recoveryAction: 'isolate_block',
              affectedBlock,
              recoverable: true,
            }),
          );
        }
        const hasSpread = init.arguments.some((a) => a.type === 'SpreadElement');
        if (init.arguments.length !== 1 || hasSpread) {
          pure = false;
          dDiags.push(
            addDiag({
              code: 'IUI-E304',
              severity: 'error',
              category: 'state',
              sourceSpan: dSpan,
              message: `derived("${name}") expects exactly 1 zero-argument function (found ${init.arguments.length} argument(s))`,
              recoveryAction: 'isolate_block',
              affectedBlock,
              recoverable: true,
            }),
          );
        } else if (!fnArg || (fnArg.type !== 'ArrowFunctionExpression' && fnArg.type !== 'FunctionExpression')) {
          pure = false;
          dDiags.push(
            addDiag({
              code: 'IUI-E304',
              severity: 'error',
              category: 'state',
              sourceSpan: dSpan,
              message: `derived("${name}") requires a zero-argument pure function`,
              recoveryAction: 'isolate_block',
              affectedBlock,
              recoverable: true,
            }),
          );
        } else if (fnArg.params.length !== 0) {
          pure = false;
          dDiags.push(
            addDiag({
              code: 'IUI-E304',
              severity: 'error',
              category: 'state',
              sourceSpan: dSpan,
              message: `derived("${name}") callback must accept 0 parameters per EBNF ArrowOrFnZeroArg (found ${fnArg.params.length} parameter(s))`,
              recoveryAction: 'isolate_block',
              affectedBlock,
              recoverable: true,
            }),
          );
        } else {
          const walkCtx = {
            utf16ToByte,
            offsetDelta: 0,
            sliceRaw: rawJs.rawCode,
            localStack: [],
            currentBlockScope: targetBlock,
            scopeId,
            parentScopeId,
            parentScopePath: scopeId,
            affectedBlock,
            diagRefs: dDiags,
            referencedIdentifiers: new Set(),
            nestedJsxElements: [],
            insideDerived: true,
            sideEffectContext: 'PURE_DERIVED',
            derivedDependencies: deps,
            derivedHasSideEffect: false,
            insideFunctionDepth: 0,
            allowReactiveTopLevelDecl: false,
          };
          walkEstree(fnArg, walkCtx);
          if (walkCtx.derivedHasSideEffect) pure = false;
        }
        derivedDepsMap.set(name, Array.from(deps));
        diagRefs.push(...dDiags);
        derivedDeclarations.push({
          type: 'DerivedDeclaration',
          name,
          sourceSpan: dSpan,
          completionStatus: dDiags.length === 0 ? 'COMMITTED' : 'REJECTED',
          executionEligibility: dDiags.length === 0 ? 'ELIGIBLE' : 'BLOCKED_INVALID',
          synthetic: false,
          scope: { scopeKind: isDocScope ? 'document' : 'block', scopeId, parentScopeId },
          identity: {
            nodeId: `${scopeId}/derived:${name}`,
            blockId: affectedBlock,
            parentScopePath: scopeId,
            localKey: name,
            componentType: null,
            stateDeclarationId: `derived::${scopeId}::${name}`,
          },
          diagnosticRefs: dDiags,
          expressionRaw: fnArg ? rawJs.rawCode.slice(fnArg.start, fnArg.end) : '',
          dependencies: Array.from(deps),
          pure,
        });
      }

      // Check circular dependencies across derived signals
      if (pendingDerivedChecks.length > 0) {
        checkDerivedCycles(derivedDepsMap, scopeId, affectedBlock, rawJs.sourceSpan, diagRefs);
      }

      // Pass 3: full ESTree security & scope walk over all non-derived statements
      for (const stmt of estree.body) {
        if (stmt.type === 'VariableDeclaration') {
          for (const decl of stmt.declarations) {
            const init = decl.init;
            const calleeName =
              init && init.type === 'CallExpression' && init.callee.type === 'Identifier'
                ? init.callee.name
                : null;
            if (decl.id.type === 'Identifier' && calleeName === 'derived') {
              continue; // already walked in Pass 2
            }
            if (decl.id.type === 'Identifier' && calleeName === 'resource') {
              continue; // validated statically in Pass 1
            }
            if (decl.id.type === 'Identifier' && calleeName === 'state') {
              if (init.arguments[0]) {
                walkEstree(init.arguments[0], {
                  utf16ToByte,
                  offsetDelta: 0,
                  sliceRaw: rawJs.rawCode,
                  localStack: [],
                  currentBlockScope: targetBlock,
                  scopeId,
                  parentScopeId,
                  parentScopePath: scopeId,
                  affectedBlock,
                  diagRefs,
                  referencedIdentifiers: new Set(),
                  nestedJsxElements: [],
                  insideDerived: false,
                  sideEffectContext: 'INITIALIZATION',
                  derivedDependencies: new Set(),
                  derivedHasSideEffect: false,
                  insideFunctionDepth: 0,
                  allowReactiveTopLevelDecl: false,
                });
              }
              continue;
            }
            if (init) {
              const isFnInit = init.type === 'ArrowFunctionExpression' || init.type === 'FunctionExpression';
              walkEstree(init, {
                utf16ToByte,
                offsetDelta: 0,
                sliceRaw: rawJs.rawCode,
                localStack: [],
                currentBlockScope: targetBlock,
                scopeId,
                parentScopeId,
                parentScopePath: scopeId,
                affectedBlock,
                diagRefs,
                referencedIdentifiers: new Set(),
                nestedJsxElements: [],
                insideDerived: false,
                sideEffectContext: isFnInit ? 'FUNCTION_BODY' : 'INITIALIZATION',
                derivedDependencies: new Set(),
                derivedHasSideEffect: false,
                insideFunctionDepth: 0,
                allowReactiveTopLevelDecl: false,
              });
            }
          }
          continue;
        }
        const stmtCtx = stmt.type === 'FunctionDeclaration' ? 'FUNCTION_BODY' : 'INITIALIZATION';
        walkEstree(stmt, {
          utf16ToByte,
          offsetDelta: 0,
          sliceRaw: rawJs.rawCode,
          localStack: [],
          currentBlockScope: targetBlock,
          scopeId,
          parentScopeId,
          parentScopePath: scopeId,
          affectedBlock,
          diagRefs,
          referencedIdentifiers: new Set(),
          nestedJsxElements: [],
          insideDerived: false,
          sideEffectContext: stmtCtx,
          derivedDependencies: new Set(),
          derivedHasSideEffect: false,
          insideFunctionDepth: 0,
          allowReactiveTopLevelDecl: false,
        });
      }
    }

    const hasErrors = diagRefs.some((idx) => diagnostics[idx].severity === 'error');
    return {
      type: 'JavaScriptBlock',
      sourceSpan: rawJs.sourceSpan,
      completionStatus: hasErrors ? 'REJECTED' : 'COMMITTED',
      executionEligibility: hasErrors ? 'BLOCKED_INVALID' : 'ELIGIBLE',
      synthetic: false,
      scope: {
        scopeKind: isDocScope ? 'document' : 'block',
        scopeId,
        parentScopeId,
        declaredSymbols: declarations,
      },
      identity: {
        nodeId,
        blockId: affectedBlock,
        parentScopePath: scopeId,
        localKey: null,
        componentType: null,
        stateDeclarationId: null,
      },
      diagnosticRefs: diagRefs,
      blockScopeMode: rawJs.blockScopeMode,
      explicitBlockName: rawJs.explicitBlockName,
      closed: true,
      rawCode: rawJs.rawCode,
      declarations,
      stateDeclarations,
      derivedDeclarations,
      resourceReferences,
      helperFunctions,
    };
  };

  // Parse and analyze a closed JSX {expression}
  const analyzeJsxExpression = (rawExpr, exprStartIdx, exprEndIdx, exprSpan, blockScope, parentScopePath, nodeId, exprContext = 'PURE_RENDER') => {
    const isEventContext = exprContext === 'EVENT_HANDLER';
    const diagRefs = [];
    const referencedIdentifiers = new Set();
    const nestedJsxElements = [];
    const scopeId = blockScope.blockId;
    const wrapped = `(${rawExpr})`;
    const utf16ToByte = sourceBuffer.buildUtf16ToByteMap(exprStartIdx, exprEndIdx);
    let estree = null;
    try {
      const prog = JsJsxParser.parse(wrapped, {
        ecmaVersion: 2022,
        sourceType: 'script',
        ranges: true,
      });
      estree = prog.body[0]?.expression || null;
    } catch (err) {
      const pos = typeof err.pos === 'number' ? Math.max(0, Math.min(utf16ToByte.length - 1, err.pos - 1)) : 0;
      const errByte = utf16ToByte[pos] ?? exprSpan.startByte;
      diagRefs.push(
        addDiag({
          code: 'IUI-E401',
          severity: 'error',
          category: 'syntax',
          sourceSpan: sourceBuffer.spanFromBytes(errByte, Math.min(exprSpan.endByte, errByte + 1)),
          message: `Invalid JavaScript expression inside JSX: ${err.message}`,
          recoveryAction: isEventContext ? 'disable_event' : 'isolate_node',
          affectedBlock: scopeId,
          recoverable: true,
        }),
      );
    }

    let estreeKind = 'Invalid';
    if (estree) {
      estreeKind = estree.type;
      walkEstree(estree, {
        utf16ToByte,
        offsetDelta: -1,
        sliceRaw: rawExpr,
        localStack: [],
        currentBlockScope: blockScope,
        scopeId,
        parentScopeId: 'doc',
        parentScopePath,
        affectedBlock: scopeId,
        diagRefs,
        referencedIdentifiers,
        nestedJsxElements,
        insideDerived: false,
        sideEffectContext: exprContext,
        derivedDependencies: new Set(),
        derivedHasSideEffect: false,
        insideFunctionDepth: 0,
        allowReactiveTopLevelDecl: false,
      });
    }

    const hasErr = diagRefs.some((idx) => diagnostics[idx].severity === 'error');
    const exprNode = {
      type: 'Expression',
      raw: rawExpr,
      estreeKind,
      referencedIdentifiers: Array.from(referencedIdentifiers),
      containsJsx: nestedJsxElements.length > 0,
      ...(nestedJsxElements.length > 0 ? { nestedJsxElements } : {}),
      sourceSpan: exprSpan,
      completionStatus: hasErr ? 'REJECTED' : 'COMMITTED',
      executionEligibility: hasErr ? 'BLOCKED_INVALID' : 'ELIGIBLE',
      synthetic: false,
      scope: { scopeKind: 'jsx_local', scopeId, parentScopeId: 'doc' },
      identity: {
        nodeId,
        blockId: scopeId,
        parentScopePath,
        localKey: null,
        componentType: null,
        stateDeclarationId: null,
      },
      diagnosticRefs: diagRefs,
    };

    return { exprNode, estree, diagRefs };
  };

  // Analyze JSXElement / JSXFragment recursively
  const analyzeJsxNode = (rawNode, blockScope, parentScopePath, ordinalIdx, parentContract = null) => {
    const scopeId = blockScope.blockId;

    if (rawNode.kind === 'ErrorNode') {
      for (const idx of rawNode.diagnosticRefs) {
        if (diagnostics[idx].affectedBlock === null) diagnostics[idx].affectedBlock = scopeId;
      }
      return {
        type: 'ErrorNode',
        errorCode: rawNode.errorCode,
        recoveryAction: rawNode.recoveryAction,
        rawSnippetRedacted: `[redacted:${rawNode.sourceSpan.endByte - rawNode.sourceSpan.startByte}B]`,
        sourceSpan: rawNode.sourceSpan,
        completionStatus: 'RECOVERABLE',
        executionEligibility: 'BLOCKED_INVALID',
        synthetic: false,
        scope: { scopeKind: 'jsx_local', scopeId, parentScopeId: 'doc' },
        identity: {
          nodeId: `${parentScopePath}/Error:${ordinalIdx}`,
          blockId: scopeId,
          parentScopePath,
          localKey: null,
          componentType: null,
          stateDeclarationId: null,
        },
        diagnosticRefs: rawNode.diagnosticRefs,
      };
    }

    if (rawNode.kind === 'PendingNode') {
      for (const idx of rawNode.diagnosticRefs) {
        if (diagnostics[idx].affectedBlock === null) diagnostics[idx].affectedBlock = scopeId;
      }
      return {
        type: 'PendingNode',
        pendingKind: rawNode.pendingKind,
        ...(rawNode.lexicalBoundaryState ? { lexicalBoundaryState: rawNode.lexicalBoundaryState } : {}),
        sourceSpan: rawNode.sourceSpan,
        completionStatus: 'PENDING',
        executionEligibility: 'DEFERRED_INCOMPLETE',
        synthetic: true,
        scope: { scopeKind: 'jsx_local', scopeId, parentScopeId: 'doc' },
        identity: {
          nodeId: `${parentScopePath}/Pending:${ordinalIdx}`,
          blockId: scopeId,
          parentScopePath,
          localKey: null,
          componentType: null,
          stateDeclarationId: null,
        },
        diagnosticRefs: rawNode.diagnosticRefs,
      };
    }

    if (rawNode.kind === 'Text') {
      return {
        type: 'Text',
        value: rawNode.value,
        sourceSpan: rawNode.sourceSpan,
        completionStatus: 'COMMITTED',
        executionEligibility: 'NOT_APPLICABLE',
        synthetic: false,
        scope: { scopeKind: 'jsx_local', scopeId, parentScopeId: 'doc' },
        identity: {
          nodeId: `${parentScopePath}/Text:${ordinalIdx}`,
          blockId: scopeId,
          parentScopePath,
          localKey: null,
          componentType: null,
          stateDeclarationId: null,
        },
        diagnosticRefs: [],
      };
    }

    if (rawNode.kind === 'Expression') {
      const { exprNode } = analyzeJsxExpression(
        rawNode.raw,
        rawNode.exprStartIdx,
        rawNode.exprEndIdx,
        rawNode.sourceSpan,
        blockScope,
        parentScopePath,
        `${parentScopePath}/Expr:${ordinalIdx}`,
        'PURE_RENDER',
      );
      return exprNode;
    }

    if (rawNode.kind === 'JSXFragment') {
      const diagRefs = [...rawNode.diagnosticRefs];
      for (const idx of diagRefs) {
        if (diagnostics[idx].affectedBlock === null) diagnostics[idx].affectedBlock = scopeId;
      }
      const fragNodeId = `${parentScopePath}/Fragment:${ordinalIdx}`;
      const children = [];
      const siblingKeys = new Set();
      rawNode.children.forEach((ch, cIdx) => {
        const analyzed = analyzeJsxNode(ch, blockScope, fragNodeId, cIdx, parentContract);
        if (analyzed.identity?.localKey && analyzed.type === 'JSXElement') {
          if (siblingKeys.has(analyzed.identity.localKey)) {
            const dIdx = addDiag({
              code: 'IUI-E207',
              severity: 'error',
              category: 'component',
              sourceSpan: analyzed.sourceSpan,
              message: `Duplicate sibling key "${analyzed.identity.localKey}" inside JSXFragment`,
              recoveryAction: 'isolate_node',
              affectedBlock: scopeId,
              recoverable: true,
            });
            analyzed.diagnosticRefs.push(dIdx);
            diagRefs.push(dIdx);
          } else {
            siblingKeys.add(analyzed.identity.localKey);
          }
        }
        children.push(analyzed);
      });

      const hasErr =
        diagRefs.some((idx) => diagnostics[idx].severity === 'error') ||
        children.some((c) => c.completionStatus === 'REJECTED' || c.type === 'ErrorNode');
      const status = hasErr
        ? isStreaming
          ? 'RECOVERABLE'
          : 'REJECTED'
        : rawNode.syntheticAutoClosed
          ? 'PREVIEWABLE'
          : children.some((c) => c.completionStatus === 'PREVIEWABLE' || c.completionStatus === 'PENDING')
            ? 'PREVIEWABLE'
            : 'COMMITTED';

      return {
        type: 'JSXFragment',
        syntheticAutoClosed: rawNode.syntheticAutoClosed,
        sourceSpan: rawNode.sourceSpan,
        completionStatus: status,
        executionEligibility: hasErr ? 'BLOCKED_INVALID' : status === 'COMMITTED' ? 'ELIGIBLE' : 'DEFERRED_INCOMPLETE',
        synthetic: false,
        scope: { scopeKind: 'jsx_local', scopeId, parentScopeId: 'doc' },
        identity: {
          nodeId: fragNodeId,
          blockId: scopeId,
          parentScopePath,
          localKey: null,
          componentType: 'Fragment',
          stateDeclarationId: null,
        },
        diagnosticRefs: diagRefs,
        children,
      };
    }

    // JSXElement
    const compName = rawNode.componentName;
    const diagRefs = [...rawNode.diagnosticRefs];
    for (const idx of diagRefs) {
      if (diagnostics[idx].affectedBlock === null) diagnostics[idx].affectedBlock = scopeId;
    }

    const contract = registry.byName.get(compName) || null;
    if (!contract) {
      diagRefs.push(
        addDiag({
          code: 'IUI-E203',
          severity: 'error',
          category: 'component',
          sourceSpan: rawNode.sourceSpan,
          message: `Unknown component <${compName}> not registered in IUI Component Contract v1.0`,
          recoveryAction: 'isolate_node',
          affectedBlock: scopeId,
          recoverable: true,
        }),
      );
    } else if (!contract.enabledInV1) {
      diagRefs.push(
        addDiag({
          code: 'IUI-E404',
          severity: 'error',
          category: 'security',
          sourceSpan: rawNode.sourceSpan,
          message: `Component <${compName}> requires capability "${contract.capabilityRequirements.join(', ')}" disabled in Phase 01 / v1.0`,
          recoveryAction: 'isolate_block',
          affectedBlock: scopeId,
          recoverable: true,
        }),
      );
    }

    // Check parent SVG children constraint
    if (parentContract && parentContract.childrenPolicy === 'svg_children_only' && !SVG_COMPONENTS.has(compName)) {
      diagRefs.push(
        addDiag({
          code: 'IUI-E203',
          severity: 'error',
          category: 'component',
          sourceSpan: rawNode.sourceSpan,
          message: `<${compName}> is not allowed as a child of SVG container <${parentContract.name}>`,
          recoveryAction: 'isolate_node',
          affectedBlock: scopeId,
          recoverable: true,
        }),
      );
    }

    // Extract explicit literal key first for stable nodeId (preserved across PREVIEWABLE -> COMMITTED!)
    let localKey = null;
    for (const a of rawNode.attrs) {
      if (a.name === 'key' && !a.incomplete) {
        if (a.valueKind === 'string') localKey = String(a.literalValue);
        else if (a.valueKind === 'expression') localKey = `expr:${a.exprRaw.trim()}`;
      }
    }

    const nodeId = `${parentScopePath}/${compName}:${localKey !== null ? localKey : ordinalIdx}`;
    const attributes = [];
    const events = [];
    const presentPropNames = new Set();

    for (const a of rawNode.attrs) {
      const aDiags = [...a.diagnosticRefs];
      for (const idx of aDiags) {
        if (diagnostics[idx].affectedBlock === null) diagnostics[idx].affectedBlock = scopeId;
      }

      if (a.name === 'key') {
        let exprNode = null;
        if (a.valueKind === 'expression' && !a.incomplete) {
          const r = analyzeJsxExpression(
            a.exprRaw,
            a.exprStartIdx,
            a.exprEndIdx,
            a.sourceSpan,
            blockScope,
            nodeId,
            `${nodeId}:attr:key`,
            'PURE_PROP',
          );
          exprNode = r.exprNode;
          aDiags.push(...r.diagRefs);
        }
        attributes.push({
          type: 'Attribute',
          name: 'key',
          valueKind: a.valueKind,
          ...(a.valueKind === 'string' ? { literalValue: a.literalValue } : {}),
          ...(exprNode ? { expression: exprNode } : {}),
          sourceSpan: a.sourceSpan,
          completionStatus: a.incomplete ? 'PENDING' : aDiags.some((i) => diagnostics[i].severity === 'error') ? 'REJECTED' : 'COMMITTED',
          executionEligibility: a.incomplete ? 'DEFERRED_INCOMPLETE' : exprNode ? exprNode.executionEligibility : 'NOT_APPLICABLE',
          synthetic: false,
          scope: { scopeKind: 'jsx_local', scopeId, parentScopeId: 'doc' },
          identity: {
            nodeId: `${nodeId}:attr:key`,
            blockId: scopeId,
            parentScopePath: nodeId,
            localKey: null,
            componentType: compName,
            stateDeclarationId: null,
          },
          diagnosticRefs: aDiags,
        });
        diagRefs.push(...aDiags);
        continue;
      }

      presentPropNames.add(a.name);

      // Universal disallowed props check
      if (registry.disallowedUniversalProps.has(a.name)) {
        aDiags.push(
          addDiag({
            code: 'IUI-E204',
            severity: 'error',
            category: 'security',
            sourceSpan: a.sourceSpan,
            message: `Disallowed universal prop "${a.name}" on <${compName}>`,
            recoveryAction: 'drop_prop',
            affectedBlock: scopeId,
            recoverable: true,
          }),
        );
      }

      // Event binding (on[A-Z]*)
      if (/^on[A-Z]/.test(a.name)) {
        const evDef = contract ? contract.eventsByName.get(a.name) : null;
        if (!evDef && !registry.disallowedUniversalProps.has(a.name)) {
          aDiags.push(
            addDiag({
              code: 'IUI-E206',
              severity: 'error',
              category: 'component',
              sourceSpan: a.sourceSpan,
              message: `Event "${a.name}" is not declared on <${compName}>`,
              recoveryAction: 'disable_event',
              affectedBlock: scopeId,
              recoverable: true,
            }),
          );
        }

        if (a.incomplete) {
          // NEVER grant execution eligibility to an incomplete event binding!
          const pendingExpr = {
            type: 'Expression',
            raw: a.exprRaw || '',
            estreeKind: 'Pending',
            referencedIdentifiers: [],
            containsJsx: false,
            sourceSpan: a.sourceSpan,
            completionStatus: 'PENDING',
            executionEligibility: 'DEFERRED_INCOMPLETE',
            synthetic: false,
            scope: { scopeKind: 'jsx_local', scopeId, parentScopeId: 'doc' },
            identity: {
              nodeId: `${nodeId}:eventExpr:${a.name}`,
              blockId: scopeId,
              parentScopePath: nodeId,
              localKey: null,
              componentType: compName,
              stateDeclarationId: null,
            },
            diagnosticRefs: aDiags,
          };
          events.push({
            type: 'EventBinding',
            eventName: a.name,
            handlerKind: 'pending',
            expression: pendingExpr,
            sourceSpan: a.sourceSpan,
            completionStatus: 'PENDING',
            executionEligibility: 'DEFERRED_INCOMPLETE',
            synthetic: false,
            scope: { scopeKind: 'jsx_local', scopeId, parentScopeId: 'doc' },
            identity: {
              nodeId: `${nodeId}:event:${a.name}`,
              blockId: scopeId,
              parentScopePath: nodeId,
              localKey: null,
              componentType: compName,
              stateDeclarationId: null,
            },
            diagnosticRefs: aDiags,
          });
          diagRefs.push(...aDiags);
          continue;
        }

        if (a.valueKind !== 'expression') {
          aDiags.push(
            addDiag({
              code: 'IUI-E206',
              severity: 'error',
              category: 'component',
              sourceSpan: a.sourceSpan,
              message: `Event "${a.name}" on <${compName}> must use a {function} expression, not a literal`,
              recoveryAction: 'disable_event',
              affectedBlock: scopeId,
              recoverable: true,
            }),
          );
          events.push({
            type: 'EventBinding',
            eventName: a.name,
            handlerKind: 'invalid',
            expression: {
              type: 'Expression',
              raw: String(a.literalValue ?? ''),
              estreeKind: 'Literal',
              referencedIdentifiers: [],
              containsJsx: false,
              sourceSpan: a.sourceSpan,
              completionStatus: 'REJECTED',
              executionEligibility: 'BLOCKED_INVALID',
              synthetic: false,
              scope: { scopeKind: 'jsx_local', scopeId, parentScopeId: 'doc' },
              identity: {
                nodeId: `${nodeId}:eventExpr:${a.name}`,
                blockId: scopeId,
                parentScopePath: nodeId,
                localKey: null,
                componentType: compName,
                stateDeclarationId: null,
              },
              diagnosticRefs: aDiags,
            },
            sourceSpan: a.sourceSpan,
            completionStatus: 'REJECTED',
            executionEligibility: 'BLOCKED_INVALID',
            synthetic: false,
            scope: { scopeKind: 'jsx_local', scopeId, parentScopeId: 'doc' },
            identity: {
              nodeId: `${nodeId}:event:${a.name}`,
              blockId: scopeId,
              parentScopePath: nodeId,
              localKey: null,
              componentType: compName,
              stateDeclarationId: null,
            },
            diagnosticRefs: aDiags,
          });
          diagRefs.push(...aDiags);
          continue;
        }

        const r = analyzeJsxExpression(
          a.exprRaw,
          a.exprStartIdx,
          a.exprEndIdx,
          a.sourceSpan,
          blockScope,
          nodeId,
          `${nodeId}:eventExpr:${a.name}`,
          'EVENT_HANDLER',
        );
        aDiags.push(...r.diagRefs);
        let handlerKind = 'invalid';
        if (r.estree) {
          if (r.estree.type === 'ArrowFunctionExpression' || r.estree.type === 'FunctionExpression') {
            handlerKind = 'arrow_function';
          } else if (r.estree.type === 'Identifier') {
            const sym = lookupSymbol(r.estree.name, [], blockScope);
            if (sym && sym.info.kind === 'function') handlerKind = 'function_reference';
          }
        }
        if (handlerKind === 'invalid' && r.estree) {
          aDiags.push(
            addDiag({
              code: 'IUI-E206',
              severity: 'error',
              category: 'component',
              sourceSpan: a.sourceSpan,
              message: `Event "${a.name}" must be an arrow function, function expression, or declared function identifier (found "${r.estree.type}")`,
              recoveryAction: 'disable_event',
              affectedBlock: scopeId,
              recoverable: true,
            }),
          );
        }
        const evHasErr = aDiags.some((idx) => diagnostics[idx].severity === 'error');
        events.push({
          type: 'EventBinding',
          eventName: a.name,
          handlerKind,
          expression: r.exprNode,
          sourceSpan: a.sourceSpan,
          completionStatus: evHasErr ? 'REJECTED' : 'COMMITTED',
          executionEligibility: evHasErr ? 'BLOCKED_INVALID' : 'ELIGIBLE',
          synthetic: false,
          scope: { scopeKind: 'jsx_local', scopeId, parentScopeId: 'doc' },
          identity: {
            nodeId: `${nodeId}:event:${a.name}`,
            blockId: scopeId,
            parentScopePath: nodeId,
            localKey: null,
            componentType: compName,
            stateDeclarationId: null,
          },
          diagnosticRefs: aDiags,
        });
        diagRefs.push(...aDiags);
        continue;
      }

      // Regular prop validation against ComponentContract (P01-04 SSOT registry-driven typing)
      const propDef = contract ? contract.propsByName.get(a.name) : null;
      if (contract && !propDef && !registry.disallowedUniversalProps.has(a.name)) {
        aDiags.push(
          addDiag({
            code: 'IUI-E204',
            severity: 'error',
            category: 'component',
            sourceSpan: a.sourceSpan,
            message: `Unknown prop "${a.name}" on <${compName}>`,
            recoveryAction: 'drop_prop',
            affectedBlock: scopeId,
            recoverable: true,
          }),
        );
      }

      let exprNode = null;
      let exprEstree = null;
      if (a.valueKind === 'expression' && !a.incomplete) {
        const r = analyzeJsxExpression(
          a.exprRaw,
          a.exprStartIdx,
          a.exprEndIdx,
          a.sourceSpan,
          blockScope,
          nodeId,
          `${nodeId}:attrExpr:${a.name}`,
          'PURE_PROP',
        );
        exprNode = r.exprNode;
        exprEstree = r.estree;
        aDiags.push(...r.diagRefs);
      }

      let staticTypeStatus = 'NOT_APPLICABLE';
      if (propDef && !a.incomplete) {
        let inferred = null;
        if (a.valueKind === 'string') {
          inferred = { kind: 'string', literalValue: a.literalValue };
        } else if (a.valueKind === 'boolean_shorthand') {
          inferred = { kind: 'boolean', literalValue: true };
        } else if (a.valueKind === 'expression' && exprEstree) {
          inferred = inferStaticExprType(exprEstree, (nm) => lookupSymbol(nm, [], blockScope));
        }

        if (inferred) {
          const typeRes = validatePropStaticType(propDef, contract, inferred);
          staticTypeStatus = typeRes.status;
          if (typeRes.status === 'STATIC_INVALID') {
            const diagCode = typeRes.code || 'IUI-E204';
            const isUrlViolation =
              propDef.valueType === 'resource_handle' &&
              inferred.kind === 'string' &&
              hasForbiddenExternalUrl(inferred.literalValue || '');
            aDiags.push(
              addDiag({
                code: diagCode,
                severity: 'error',
                category: diagCode === 'IUI-E304' ? 'state' : diagCode === 'IUI-E406' ? 'resource' : 'component',
                sourceSpan: a.sourceSpan,
                message: isUrlViolation
                  ? `Prop "${a.name}" on <${compName}> forbids external URL "${inferred.literalValue}"; bind a resource() handle`
                  : `${typeRes.reason} on <${compName}>`,
                recoveryAction: diagCode === 'IUI-E304' || diagCode === 'IUI-E406' ? 'isolate_node' : 'drop_prop',
                affectedBlock: scopeId,
                recoverable: true,
              }),
            );
          }
        }
      }

      const attrHasErr = aDiags.some((idx) => diagnostics[idx].severity === 'error');
      attributes.push({
        type: 'Attribute',
        name: a.name,
        valueKind: a.valueKind,
        ...(a.valueKind === 'string' || a.valueKind === 'boolean_shorthand' ? { literalValue: a.literalValue } : {}),
        ...(exprNode ? { expression: exprNode } : {}),
        staticTypeStatus,
        sourceSpan: a.sourceSpan,
        completionStatus: a.incomplete ? 'PENDING' : attrHasErr ? 'REJECTED' : 'COMMITTED',
        executionEligibility: a.incomplete
          ? 'DEFERRED_INCOMPLETE'
          : attrHasErr
            ? 'BLOCKED_INVALID'
            : exprNode
              ? exprNode.executionEligibility
              : 'NOT_APPLICABLE',
        synthetic: false,
        scope: { scopeKind: 'jsx_local', scopeId, parentScopeId: 'doc' },
        identity: {
          nodeId: `${nodeId}:attr:${a.name}`,
          blockId: scopeId,
          parentScopePath: nodeId,
          localKey: null,
          componentType: compName,
          stateDeclarationId: null,
        },
        diagnosticRefs: aDiags,
      });
      diagRefs.push(...aDiags);
    }

    // Check required props ONLY once opening tag is closed (never fabricate or prematurely reject during streaming open tag!)
    if (contract && rawNode.openTagClosed) {
      for (const reqProp of contract.requiredProps) {
        if (!presentPropNames.has(reqProp)) {
          diagRefs.push(
            addDiag({
              code: 'IUI-E204',
              severity: 'error',
              category: 'component',
              sourceSpan: rawNode.sourceSpan,
              message: `Missing required prop "${reqProp}" on <${compName}>`,
              recoveryAction: 'isolate_node',
              affectedBlock: scopeId,
              recoverable: true,
            }),
          );
        }
      }
    }

    // Analyze children and enforce sibling duplicate literal key rule (IUI-E207)
    const children = [];
    const seenLiteralSiblingKeys = new Set();
    rawNode.children.forEach((ch, cIdx) => {
      const analyzed = analyzeJsxNode(ch, blockScope, nodeId, cIdx, contract);
      if (analyzed.type === 'JSXElement' && analyzed.identity.localKey && !analyzed.identity.localKey.startsWith('expr:')) {
        if (seenLiteralSiblingKeys.has(analyzed.identity.localKey)) {
          const dIdx = addDiag({
            code: 'IUI-E207',
            severity: 'error',
            category: 'component',
            sourceSpan: analyzed.sourceSpan,
            message: `Duplicate sibling key "${analyzed.identity.localKey}" inside <${compName}>`,
            recoveryAction: 'isolate_node',
            affectedBlock: scopeId,
            recoverable: true,
          });
          analyzed.diagnosticRefs.push(dIdx);
          diagRefs.push(dIdx);
        } else {
          seenLiteralSiblingKeys.add(analyzed.identity.localKey);
        }
      }
      children.push(analyzed);
    });

    const hasErr =
      diagRefs.some((idx) => diagnostics[idx].severity === 'error') ||
      children.some((c) => c.completionStatus === 'REJECTED' || c.type === 'ErrorNode');

    const hasPendingOrPreview =
      rawNode.syntheticAutoClosed ||
      !rawNode.openTagClosed ||
      attributes.some((a) => a.completionStatus === 'PENDING') ||
      events.some((e) => e.completionStatus === 'PENDING') ||
      children.some((c) => c.completionStatus === 'PENDING' || c.completionStatus === 'PREVIEWABLE');

    const completionStatus = hasErr
      ? isStreaming
        ? 'RECOVERABLE'
        : 'REJECTED'
      : hasPendingOrPreview
        ? 'PREVIEWABLE'
        : 'COMMITTED';

    const hasDeferredExpr =
      attributes.some((a) => a.executionEligibility === 'DEFERRED_INCOMPLETE') ||
      events.some((e) => e.executionEligibility === 'DEFERRED_INCOMPLETE') ||
      children.some((c) => c.executionEligibility === 'DEFERRED_INCOMPLETE');

    const executionEligibility = hasErr
      ? 'BLOCKED_INVALID'
      : hasDeferredExpr
        ? 'DEFERRED_INCOMPLETE'
        : 'ELIGIBLE';

    return {
      type: 'JSXElement',
      componentName: compName,
      selfClosing: rawNode.selfClosing,
      syntheticAutoClosed: rawNode.syntheticAutoClosed,
      sourceSpan: rawNode.sourceSpan,
      completionStatus,
      executionEligibility,
      synthetic: false,
      scope: { scopeKind: 'jsx_local', scopeId, parentScopeId: 'doc' },
      identity: {
        nodeId,
        blockId: scopeId,
        parentScopePath,
        localKey,
        componentType: compName,
        stateDeclarationId: null,
        stateIdentityTemplate: {
          instanceId: scopeId,
          stateNamespaceSuffix: nodeId,
        },
      },
      diagnosticRefs: diagRefs,
      attributes,
      events,
      children,
    };
  };

  // Process all top-level raw items in strict left-to-right order
  const topChildren = [];
  parsed.rawItems.forEach((rawItem, idx) => {
    if (rawItem.kind === 'Markdown') {
      if (rawItem.raw.trim().length > 0) {
        activeBlockScope = null; // Non-whitespace prose closes current UI block scope!
      }
      topChildren.push({
        type: 'Markdown',
        sourceSpan: rawItem.sourceSpan,
        completionStatus: rawItem.completionStatus,
        executionEligibility: 'NOT_APPLICABLE',
        synthetic: false,
        ...(rawItem.syntheticAutoClosed ? { syntheticAutoClosed: true } : {}),
        scope: { scopeKind: 'document', scopeId: 'doc', parentScopeId: null },
        identity: {
          nodeId: `doc/md:${idx}`,
          blockId: null,
          parentScopePath: 'doc',
          localKey: null,
          componentType: null,
          stateDeclarationId: null,
        },
        diagnosticRefs: rawItem.diagnosticRefs,
        raw: rawItem.raw,
        containsFencedCode: rawItem.containsFencedCode,
        containsInlineCode: rawItem.containsInlineCode,
        escapedRawHtmlCount: rawItem.escapedRawHtmlCount,
      });
      return;
    }

    if (rawItem.kind === 'JavaScriptBlock') {
      topChildren.push(analyzeJsBlock(rawItem, idx));
      return;
    }

    if (rawItem.kind === 'JSXElement' || rawItem.kind === 'JSXFragment') {
      const bScope = activeBlockScope || createOrGetBlockScope(null);
      bScope.hasEmittedJsx = true;
      topChildren.push(analyzeJsxNode(rawItem, bScope, bScope.blockId, idx, null));
      return;
    }

    if (rawItem.kind === 'ErrorNode') {
      activeBlockScope = null;
      topChildren.push({
        type: 'ErrorNode',
        errorCode: rawItem.errorCode,
        recoveryAction: rawItem.recoveryAction,
        rawSnippetRedacted: `[redacted:${rawItem.sourceSpan.endByte - rawItem.sourceSpan.startByte}B]`,
        sourceSpan: rawItem.sourceSpan,
        completionStatus: 'RECOVERABLE',
        executionEligibility: 'BLOCKED_INVALID',
        synthetic: false,
        scope: { scopeKind: 'document', scopeId: 'doc', parentScopeId: null },
        identity: {
          nodeId: `doc/error:${idx}`,
          blockId: `error:${idx}`,
          parentScopePath: 'doc',
          localKey: null,
          componentType: null,
          stateDeclarationId: null,
        },
        diagnosticRefs: rawItem.diagnosticRefs,
      });
      return;
    }

    if (rawItem.kind === 'PendingNode') {
      topChildren.push({
        type: 'PendingNode',
        pendingKind: rawItem.pendingKind,
        ...(rawItem.lexicalBoundaryState ? { lexicalBoundaryState: rawItem.lexicalBoundaryState } : {}),
        sourceSpan: rawItem.sourceSpan,
        completionStatus: 'PENDING',
        executionEligibility: 'DEFERRED_INCOMPLETE',
        synthetic: true,
        scope: { scopeKind: 'document', scopeId: 'doc', parentScopeId: null },
        identity: {
          nodeId: `doc/pending:${idx}`,
          blockId: null,
          parentScopePath: 'doc',
          localKey: null,
          componentType: null,
          stateDeclarationId: null,
        },
        diagnosticRefs: rawItem.diagnosticRefs,
      });
    }
  });

  // Compute commitBoundary
  const committedNodeIds = [];
  let committedByteOffset = 0;
  let contiguousOpen = true;
  for (const ch of topChildren) {
    if (ch.completionStatus === 'COMMITTED') {
      committedNodeIds.push(ch.identity.nodeId);
      if (contiguousOpen) {
        committedByteOffset = ch.sourceSpan.endByte;
      }
    } else {
      contiguousOpen = false;
    }
  }

  // Determine overall document completionStatus & executionEligibility
  const hasAnyErrorDiag = diagnostics.some((d) => d.severity === 'error');
  const hasUnclosedFenceWarn = diagnostics.some((d) => d.code === 'IUI-W102');
  const hasAnyValidCommittedOrPreview = topChildren.some(
    (c) =>
      (c.completionStatus === 'COMMITTED' || c.completionStatus === 'PREVIEWABLE') &&
      c.type !== 'ErrorNode' &&
      c.type !== 'PendingNode',
  );
  const hasAnyPending =
    parsed.pendingTailKind !== 'NONE' ||
    topChildren.some((c) => c.completionStatus === 'PENDING' || c.completionStatus === 'PREVIEWABLE');

  let docStatus = 'COMMITTED';
  if (topChildren.length === 0) {
    docStatus = isStreaming ? 'PENDING' : hasAnyErrorDiag ? 'REJECTED' : 'COMMITTED';
  } else if (hasAnyErrorDiag) {
    if (hasAnyValidCommittedOrPreview) {
      docStatus = 'RECOVERABLE';
    } else {
      docStatus = 'REJECTED';
    }
  } else if (isStreaming) {
    if (hasAnyPending) {
      docStatus = hasAnyValidCommittedOrPreview ? 'PREVIEWABLE' : 'PENDING';
    } else {
      docStatus = 'COMMITTED';
    }
  } else if (hasUnclosedFenceWarn) {
    docStatus = 'RECOVERABLE';
  } else {
    docStatus = 'COMMITTED';
  }

  // Overall executionEligibility
  const jsOrUiNodes = topChildren.filter(
    (c) => c.type === 'JavaScriptBlock' || c.type === 'JSXElement' || c.type === 'JSXFragment',
  );
  let docExecElig = 'NOT_APPLICABLE';
  if (jsOrUiNodes.length > 0) {
    if (jsOrUiNodes.some((n) => n.executionEligibility === 'BLOCKED_INVALID')) {
      docExecElig = 'BLOCKED_INVALID';
    } else if (jsOrUiNodes.some((n) => n.executionEligibility === 'DEFERRED_INCOMPLETE')) {
      docExecElig = 'DEFERRED_INCOMPLETE';
    } else {
      docExecElig = 'ELIGIBLE';
    }
  }

  return {
    type: 'Document',
    specVersion: '1.0.0',
    astSchemaVersion: '1.0.0',
    sourceMeta: {
      totalBytes: sourceBuffer.totalBytes,
      hasBom: sourceBuffer.hasBom,
      lineEndingStyle: sourceBuffer.lineEndingStyle,
      streamTermination,
    },
    sourceSpan: sourceBuffer.spanFromBytes(0, sourceBuffer.totalBytes),
    completionStatus: docStatus,
    executionEligibility: docExecElig,
    synthetic: false,
    scope: {
      scopeKind: 'document',
      scopeId: 'doc',
      parentScopeId: null,
      declaredSymbols: Array.from(documentSymbols.keys()),
    },
    identity: {
      nodeId: 'doc',
      blockId: null,
      parentScopePath: '',
      localKey: null,
      componentType: null,
      stateDeclarationId: null,
    },
    commitBoundary: {
      committedByteOffset,
      committedNodeIds,
      pendingTailStartByte:
        parsed.pendingTailKind === 'NONE' ? sourceBuffer.totalBytes : parsed.pendingTailStartByte,
      pendingTailKind: parsed.pendingTailKind,
    },
    children: topChildren,
    diagnostics,
    diagnosticRefs: diagnostics.map((_, i) => i),
    resourcePrefetchPlan,
  };
}
