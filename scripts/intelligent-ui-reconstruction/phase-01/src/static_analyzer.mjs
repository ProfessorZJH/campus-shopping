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

  // Scope tables
  const documentSymbols = new Map(); // name -> { kind, blockId, scopeId }
  const blockScopes = new Map(); // blockId -> { blockId, symbols: Map, hasEmittedJsx: boolean, derivedDeps: Map }
  const symbolToBlocks = new Map(); // symbolName -> Set<blockId> (for IUI-E303 cross-block detection)
  const resourcePrefetchPlan = [];
  let activeBlockScope = null;
  let blockSeq = 0;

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

  const registerSymbol = (targetScopeMap, scopeId, name, kind, span, diagRefs, affectedBlock) => {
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
    targetScopeMap.set(name, { kind, scopeId, blockId: affectedBlock });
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

  const mapEstreeSpan = (node, utf16ToByte, offsetDelta = 0) => {
    const uStart = Math.max(0, Math.min(utf16ToByte.length - 1, node.start + offsetDelta));
    const uEnd = Math.max(uStart, Math.min(utf16ToByte.length - 1, node.end + offsetDelta));
    return sourceBuffer.spanFromBytes(utf16ToByte[uStart], utf16ToByte[uEnd]);
  };

  /**
   * Walks an ESTree AST subtree for security, lexical scope, reactivity purity,
   * and embedded JSX elements. Zero code execution.
   */
  const walkEstree = (node, ctx) => {
    if (!node || typeof node !== 'object') return;
    const spanOf = (n) => mapEstreeSpan(n, ctx.utf16ToByte, ctx.offsetDelta);

    switch (node.type) {
      case 'Program':
      case 'BlockStatement': {
        const pushed = node.type === 'BlockStatement';
        if (pushed) ctx.localStack.push(new Map());
        // Pre-scan function & var declarations in block
        for (const stmt of node.body) {
          if (pushed && stmt.type === 'FunctionDeclaration' && stmt.id) {
            ctx.localStack[ctx.localStack.length - 1].set(stmt.id.name, { kind: 'function' });
          }
          if (pushed && stmt.type === 'VariableDeclaration' && (stmt.kind === 'const' || stmt.kind === 'let')) {
            for (const d of stmt.declarations) {
              for (const nm of extractPatternNames(d.id)) {
                ctx.localStack[ctx.localStack.length - 1].set(nm, { kind: stmt.kind });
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
        for (const p of node.params) {
          if (p.type === 'AssignmentPattern') {
            walkEstree(p.right, { ...ctx, isTopLevelStmt: false });
          }
          for (const nm of extractPatternNames(p)) {
            fnScope.set(nm, { kind: 'param' });
          }
        }
        ctx.localStack.push(fnScope);
        walkEstree(node.body, { ...ctx, isTopLevelStmt: false, insideFunctionDepth: ctx.insideFunctionDepth + 1 });
        ctx.localStack.pop();
        return;
      }

      case 'ForStatement': {
        ctx.localStack.push(new Map());
        if (node.init && node.init.type === 'VariableDeclaration') {
          for (const d of node.init.declarations) {
            for (const nm of extractPatternNames(d.id)) {
              ctx.localStack[ctx.localStack.length - 1].set(nm, { kind: node.init.kind });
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
              ctx.localStack[ctx.localStack.length - 1].set(nm, { kind: node.left.kind });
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
        // Track derived reactive dependency reads: <sig>.value
        if (ctx.insideDerived && key === 'value' && node.object.type === 'Identifier') {
          const sym = lookupSymbol(node.object.name, ctx.localStack, ctx.currentBlockScope);
          if (sym && (sym.info.kind === 'state' || sym.info.kind === 'derived' || sym.info.kind === 'resource')) {
            ctx.derivedDependencies.add(node.object.name);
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
        if (target && target.type === 'MemberExpression') {
          const key = getStaticMemberKey(target);
          if (key === 'value' && target.object.type === 'Identifier') {
            const sym = lookupSymbol(target.object.name, ctx.localStack, ctx.currentBlockScope);
            if (ctx.insideDerived) {
              ctx.derivedHasSideEffect = true;
              ctx.diagRefs.push(
                addDiag({
                  code: 'IUI-E305',
                  severity: 'error',
                  category: 'state',
                  sourceSpan: spanOf(node),
                  message: `Illegal side effect inside derived(): cannot mutate "${target.object.name}.value"`,
                  recoveryAction: 'isolate_block',
                  affectedBlock: ctx.affectedBlock,
                  recoverable: true,
                }),
              );
            } else if (sym && (sym.info.kind === 'derived' || sym.info.kind === 'resource')) {
              ctx.diagRefs.push(
                addDiag({
                  code: 'IUI-E304',
                  severity: 'error',
                  category: 'state',
                  sourceSpan: spanOf(node),
                  message: `Cannot write to read-only ${sym.info.kind} "${target.object.name}.value"`,
                  recoveryAction: 'isolate_block',
                  affectedBlock: ctx.affectedBlock,
                  recoverable: true,
                }),
              );
            }
          }
        }
        walkEstree(target, { ...ctx, isTopLevelStmt: false });
        if (node.type === 'AssignmentExpression') {
          walkEstree(node.right, { ...ctx, isTopLevelStmt: false });
        }
        return;
      }

      case 'CallExpression':
      case 'NewExpression': {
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
        if (ctx.insideDerived && node.callee.type === 'Identifier' && ctx.mutatingFunctions?.has(node.callee.name)) {
          ctx.derivedHasSideEffect = true;
          ctx.diagRefs.push(
            addDiag({
              code: 'IUI-E305',
              severity: 'error',
              category: 'state',
              sourceSpan: spanOf(node),
              message: `Illegal side effect inside derived(): calling state-mutating helper "${node.callee.name}()"`,
              recoveryAction: 'isolate_block',
              affectedBlock: ctx.affectedBlock,
              recoverable: true,
            }),
          );
        }
        // Detect direct array mutation on state inside derived(): e.g. items.value.push(...)
        if (ctx.insideDerived && node.callee.type === 'MemberExpression') {
          const mKey = getStaticMemberKey(node.callee);
          if (mKey && MUTATING_ARRAY_METHODS.has(mKey) && node.callee.object.type === 'MemberExpression') {
            const innerKey = getStaticMemberKey(node.callee.object);
            if (innerKey === 'value' && node.callee.object.object.type === 'Identifier') {
              ctx.derivedHasSideEffect = true;
              ctx.diagRefs.push(
                addDiag({
                  code: 'IUI-E305',
                  severity: 'error',
                  category: 'state',
                  sourceSpan: spanOf(node),
                  message: `Illegal mutating method ".${mKey}()" on "${node.callee.object.object.name}.value" inside derived()`,
                  recoveryAction: 'isolate_block',
                  affectedBlock: ctx.affectedBlock,
                  recoverable: true,
                }),
              );
            }
          }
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

      if (contract && !contract.propsByName.has(pName)) {
        elDiagRefs.push(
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
        walkEstree(attr.value.expression, { ...ctx, isTopLevelStmt: false });
      }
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
        sourceSpan: aSpan,
        completionStatus: 'COMMITTED',
        executionEligibility: attr.value && attr.value.type === 'JSXExpressionContainer' ? 'ELIGIBLE' : 'NOT_APPLICABLE',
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
        diagnosticRefs: [],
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
      for (const stmt of estree.body) {
        if (stmt.type === 'FunctionDeclaration' && stmt.id) {
          const span = mapEstreeSpan(stmt, utf16ToByte, 0);
          registerSymbol(targetMap, scopeId, stmt.id.name, 'function', span, diagRefs, affectedBlock);
          declarations.push(stmt.id.name);
          helperFunctions.push(stmt.id.name);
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
              registerSymbol(targetMap, scopeId, name, 'state', dSpan, diagRefs, affectedBlock);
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
              const arg0 = init.arguments[0];
              const serializable = Boolean(arg0 && isSerializableInit(arg0));
              if (!arg0 || !serializable) {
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
              registerSymbol(targetMap, scopeId, decl.id.name, 'function', dSpan, diagRefs, affectedBlock);
              declarations.push(decl.id.name);
              helperFunctions.push(decl.id.name);
            } else {
              for (const nm of extractPatternNames(decl.id)) {
                registerSymbol(targetMap, scopeId, nm, stmt.kind, dSpan, diagRefs, affectedBlock);
                declarations.push(nm);
              }
            }
          }
        }
      }

      // Pre-detect helper functions that mutate reactive .value (for derived purity check)
      const mutatingFunctions = new Set();
      const astContainsValueMutation = (n) => {
        if (!n || typeof n !== 'object') return false;
        if (n.type === 'AssignmentExpression' || n.type === 'UpdateExpression') {
          const t = n.type === 'AssignmentExpression' ? n.left : n.argument;
          if (t && t.type === 'MemberExpression' && getStaticMemberKey(t) === 'value') return true;
        }
        for (const [k, v] of Object.entries(n)) {
          if (k === 'type' || k === 'start' || k === 'end' || k === 'loc' || k === 'range') continue;
          if (Array.isArray(v)) {
            if (v.some((item) => item && typeof item.type === 'string' && astContainsValueMutation(item))) return true;
          } else if (v && typeof v.type === 'string' && astContainsValueMutation(v)) {
            return true;
          }
        }
        return false;
      };
      for (const stmt of estree.body) {
        if (stmt.type === 'FunctionDeclaration' && stmt.id && astContainsValueMutation(stmt.body)) {
          mutatingFunctions.add(stmt.id.name);
        } else if (stmt.type === 'VariableDeclaration') {
          for (const decl of stmt.declarations) {
            if (
              decl.id.type === 'Identifier' &&
              decl.init &&
              (decl.init.type === 'ArrowFunctionExpression' || decl.init.type === 'FunctionExpression') &&
              astContainsValueMutation(decl.init.body)
            ) {
              mutatingFunctions.add(decl.id.name);
            }
          }
        }
      }

      // Pass 2: validate derived declarations specifically (purity & dependency tracking)
      for (const item of pendingDerivedChecks) {
        const { name, init, dSpan } = item;
        const fnArg = init.arguments[0];
        const dDiags = [];
        const deps = new Set();
        let pure = true;
        if (!fnArg || (fnArg.type !== 'ArrowFunctionExpression' && fnArg.type !== 'FunctionExpression')) {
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
            mutatingFunctions,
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
                  derivedDependencies: new Set(),
                  derivedHasSideEffect: false,
                  insideFunctionDepth: 0,
                  allowReactiveTopLevelDecl: false,
                });
              }
              continue;
            }
            if (init) {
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
                derivedDependencies: new Set(),
                derivedHasSideEffect: false,
                insideFunctionDepth: 0,
                allowReactiveTopLevelDecl: false,
              });
            }
          }
          continue;
        }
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
  const analyzeJsxExpression = (rawExpr, exprStartIdx, exprEndIdx, exprSpan, blockScope, parentScopePath, nodeId, isEventContext = false) => {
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
        false,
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
            false,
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
          true,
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

      // Regular prop validation against ComponentContract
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

      if (propDef && a.valueKind === 'string' && propDef.valueType === 'enum' && Array.isArray(propDef.enumValues)) {
        if (!propDef.enumValues.includes(a.literalValue)) {
          aDiags.push(
            addDiag({
              code: 'IUI-E204',
              severity: 'error',
              category: 'component',
              sourceSpan: a.sourceSpan,
              message: `Invalid enum value "${a.literalValue}" for prop "${a.name}" on <${compName}> (allowed: ${propDef.enumValues.join(', ')})`,
              recoveryAction: 'drop_prop',
              affectedBlock: scopeId,
              recoverable: true,
            }),
          );
        }
      }

      let exprNode = null;
      if (a.valueKind === 'expression' && !a.incomplete) {
        const r = analyzeJsxExpression(
          a.exprRaw,
          a.exprStartIdx,
          a.exprEndIdx,
          a.sourceSpan,
          blockScope,
          nodeId,
          `${nodeId}:attrExpr:${a.name}`,
          false,
        );
        exprNode = r.exprNode;
        aDiags.push(...r.diagRefs);

        // bind={sig} MUST reference a mutable state() declaration
        if (a.name === 'bind' && r.estree) {
          if (r.estree.type !== 'Identifier') {
            aDiags.push(
              addDiag({
                code: 'IUI-E304',
                severity: 'error',
                category: 'state',
                sourceSpan: a.sourceSpan,
                message: `bind prop on <${compName}> must reference a state() signal identifier`,
                recoveryAction: 'isolate_node',
                affectedBlock: scopeId,
                recoverable: true,
              }),
            );
          } else {
            const sym = lookupSymbol(r.estree.name, [], blockScope);
            if (!sym || sym.info.kind !== 'state') {
              aDiags.push(
                addDiag({
                  code: 'IUI-E304',
                  severity: 'error',
                  category: 'state',
                  sourceSpan: a.sourceSpan,
                  message: `bind={${r.estree.name}} requires a writable state() signal, not ${sym ? sym.info.kind : 'undeclared'}`,
                  recoveryAction: 'isolate_node',
                  affectedBlock: scopeId,
                  recoverable: true,
                }),
              );
            }
          }
        }

        // resource_handle props (ResourceView.resource / AuthoritativeItem.skuRef / CommerceIntentBar.proposalRef)
        if (propDef && propDef.valueType === 'resource_handle' && r.estree && r.estree.type === 'Literal') {
          if (typeof r.estree.value === 'string' && hasForbiddenExternalUrl(r.estree.value)) {
            aDiags.push(
              addDiag({
                code: 'IUI-E406',
                severity: 'error',
                category: 'resource',
                sourceSpan: a.sourceSpan,
                message: `Prop "${a.name}" on <${compName}> cannot accept arbitrary external URL literals`,
                recoveryAction: 'isolate_node',
                affectedBlock: scopeId,
                recoverable: true,
              }),
            );
          }
        }
      } else if (propDef && propDef.valueType === 'resource_handle' && a.valueKind === 'string' && hasForbiddenExternalUrl(a.literalValue)) {
        aDiags.push(
          addDiag({
            code: 'IUI-E406',
            severity: 'error',
            category: 'resource',
            sourceSpan: a.sourceSpan,
            message: `Prop "${a.name}" on <${compName}> forbids external URL "${a.literalValue}"; bind a resource() handle`,
            recoveryAction: 'isolate_node',
            affectedBlock: scopeId,
            recoverable: true,
          }),
        );
      }

      const attrHasErr = aDiags.some((idx) => diagnostics[idx].severity === 'error');
      attributes.push({
        type: 'Attribute',
        name: a.name,
        valueKind: a.valueKind,
        ...(a.valueKind === 'string' || a.valueKind === 'boolean_shorthand' ? { literalValue: a.literalValue } : {}),
        ...(exprNode ? { expression: exprNode } : {}),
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
