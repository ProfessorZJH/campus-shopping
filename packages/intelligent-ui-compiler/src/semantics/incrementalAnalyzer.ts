/**
 * Incremental Per-Block & Per-Expression Static Semantic, Scope, Purity & Security Analyzer.
 *
 * Key Incremental Guarantees (Phase 02 Section 9 & Section 13):
 * - Parses ONLY newly closed `:::js` blocks and newly closed JSX `{expr}` units via Acorn + acorn-jsx.
 * - NEVER executes model-authored JavaScript (`eval`, `Function`, `vm` strictly absent).
 * - Preserves persistent `documentSymbols` and per-UI-block `BlockScopeRecord` across streaming chunks
 *   without re-analyzing previously closed blocks or sibling JSX subtrees.
 * - Full Phase 01 R1 + R2 parity: all 5 evaluation contexts (`PURE_DERIVED`, `PURE_RENDER`, `PURE_PROP`,
 *   `EVENT_HANDLER`, `INITIALIZATION`), reactive handle aliases, parameter-sensitive call-graph summaries,
 *   `freshDepth` copy-depth tracking, derived DAG cycle detection, registry-driven prop typing,
 *   and resource whitelist / external URL prohibition.
 */

import * as acorn from 'acorn';
import jsx from 'acorn-jsx';

import type { ComponentContract, LoadedComponentRegistry } from '../registry/componentRegistry.js';
import type { IncrementalUtf8Decoder } from '../utf8/incrementalDecoder.js';
import type {
  AttributeNode,
  DerivedDeclarationNode,
  Diagnostic,
  DiagnosticCategory,
  DiagnosticCode,
  EvaluationContext,
  EventBindingNode,
  ExecutionEligibility,
  ExpressionNode,
  JavaScriptBlockNode,
  JSXElementNode,
  RecoveryAction,
  ResourceKind,
  ResourcePrefetchEntry,
  ResourceReferenceNode,
  SourceSpan,
  StateDeclarationNode,
  StaticTypeStatus,
} from '../types/ast.js';
import type { ResourceLimits } from '../types/session.js';
import {
  addMutatedSignal,
  evaluateArgAgainstParamEffect,
  recordParamEffect,
  ScopedCallGraph,
  type FunctionGraphRecord,
} from './callGraph.js';
import {
  getStaticMemberKey,
  inferStaticExprType,
  validatePropStaticType,
  type EstreeLikeNode,
  type InferredStaticType,
} from './propTypeChecker.js';
import {
  flattenProv,
   inspectWriteOnProvenance,
  instantiateReturnProv,
  joinProvenance,
  makeParamRef,
  makeReactiveHandle,
  PROV_FRESH_LOCAL,
  PROV_PRIMITIVE,
  PROV_UNKNOWN,
  stepMemberProv,
  wrapShallowCopyProv,
  type Provenance,
  type ReactiveSignalKind,
  type WriteInspectionResult,
} from './provenance.js';

const JsJsxParser = acorn.Parser.extend(jsx());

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

export const ALLOWED_RESOURCE_KINDS = new Set<ResourceKind>([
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

export const SVG_COMPONENTS = new Set([
  'Svg',
  'Path',
  'Polyline',
  'Circle',
  'Line',
  'Rect',
  'G',
  'SvgText',
]);

export interface ScopeSymbolInfo {
  kind: string;
  scopeId: string;
  blockId: string | null;
  fnId?: string;
  initStaticType?: InferredStaticType | null;
  provenance?: Provenance;
  declarationId?: string;
  poisonedByFragmentId?: string;
}

export interface BlockScopeRecord {
  readonly blockId: string;
  readonly symbols: Map<string, ScopeSymbolInfo>;
  hasEmittedJsx: boolean;
  readonly derivedDeps: Map<string, readonly string[]>;
  stateCount: number;
  readonly logicFragmentIds: string[];
}

export interface DiagnosticSink {
  emit(diag: Diagnostic, transient?: boolean): number;
  get(diagId: number): Diagnostic | undefined;
}

export interface SemanticWorkAccounting {
  parserInputBytes: number;
  reparsedHistoricalBytes: number;
  fullDocumentReparseCount: number;
  semanticNodesVisited: number;
  dependencyStepsVisited: number;
  estreeParseMs: number;
  staticSemanticsMs: number;
  dependencyGraphMs: number;
  unitCloseAnalysisCount: number;
  unitCloseAnalysisBytes: number;
}

interface CallPurityOutcome {
  readonly kind:
    | 'calls_batch'
    | 'undeclared'
    | 'static_fn'
    | 'pure_builtin'
    | 'mutating_method'
    | 'pure_local_mutation'
    | 'pure_method'
    | 'unprovable_dynamic'
    | 'conditional'
    | 'inline_iife';
  readonly name?: string;
  readonly fnId?: string;
  readonly method?: string;
  readonly writeInfo?: WriteInspectionResult;
  readonly callbackFnIds?: ReadonlyArray<{
    readonly fnId: string;
    readonly name: string;
    readonly elemProv: Provenance;
  }>;
  readonly branches?: readonly CallPurityOutcome[];
  readonly argProvs: readonly Provenance[];
}

type WalkSideEffectContext = EvaluationContext | 'FUNCTION_BODY';

interface WalkContext {
  readonly utf16ToByte: Int32Array;
  readonly offsetDelta: number;
  readonly sliceRaw: string;
  readonly localStack: Array<Map<string, ScopeSymbolInfo>>;
  readonly currentBlockScope: BlockScopeRecord | null;
  readonly scopeId: string;
  readonly parentScopeId: string | null;
  readonly parentScopePath: string;
  readonly affectedBlock: string;
  readonly diagIds: number[];
  readonly referencedIdentifiers: Set<string>;
  readonly nestedJsxElements: JSXElementNode[];
  readonly insideDerived: boolean;
  readonly sideEffectContext: WalkSideEffectContext;
  readonly derivedDependencies: Set<string>;
  derivedHasSideEffect: boolean;
  readonly insideFunctionDepth: number;
  readonly allowReactiveTopLevelDecl: boolean;
  readonly isTopLevelStmt?: boolean;
  readonly boundParamProvs?: readonly Provenance[] | null;
}

function extractPatternNames(pattern: EstreeLikeNode | null | undefined, out: string[] = []): string[] {
  if (!pattern) return out;
  switch (pattern.type) {
    case 'Identifier':
      if (typeof pattern.name === 'string') out.push(pattern.name);
      break;
    case 'AssignmentPattern':
      extractPatternNames(pattern.left as EstreeLikeNode, out);
      break;
    case 'RestElement':
      extractPatternNames(pattern.argument as EstreeLikeNode, out);
      break;
    case 'ArrayPattern':
      for (const el of (pattern.elements as Array<EstreeLikeNode | null>) ?? []) {
        if (el) extractPatternNames(el, out);
      }
      break;
    case 'ObjectPattern':
      for (const prop of (pattern.properties as EstreeLikeNode[]) ?? []) {
        if (prop.type === 'RestElement') {
          extractPatternNames(prop.argument as EstreeLikeNode, out);
        } else {
          extractPatternNames(prop.value as EstreeLikeNode, out);
        }
      }
      break;
    default:
      break;
  }
  return out;
}

function evalStaticJsonNode(node: EstreeLikeNode | null | undefined): { ok: boolean; value: unknown } {
  if (!node) return { ok: false, value: null };
  if (node.type === 'Literal') return { ok: true, value: node.value };
  if (
    node.type === 'UnaryExpression' &&
    node.operator === '-' &&
    (node.argument as EstreeLikeNode | undefined)?.type === 'Literal' &&
    typeof (node.argument as EstreeLikeNode).value === 'number'
  ) {
    return { ok: true, value: -((node.argument as EstreeLikeNode).value as number) };
  }
  if (node.type === 'ArrayExpression') {
    const arr: unknown[] = [];
    for (const el of (node.elements as Array<EstreeLikeNode | null>) ?? []) {
      const r = evalStaticJsonNode(el);
      if (!r.ok) return { ok: false, value: null };
      arr.push(r.value);
    }
    return { ok: true, value: arr };
  }
  if (node.type === 'ObjectExpression') {
    const obj: Record<string, unknown> = {};
    for (const prop of (node.properties as EstreeLikeNode[]) ?? []) {
      if (prop.type !== 'Property' || Boolean(prop.computed)) return { ok: false, value: null };
      const keyNode = prop.key as EstreeLikeNode;
      const k = keyNode.type === 'Identifier' ? String(keyNode.name) : String(keyNode.value);
      const r = evalStaticJsonNode(prop.value as EstreeLikeNode);
      if (!r.ok) return { ok: false, value: null };
      obj[k] = r.value;
    }
    return { ok: true, value: obj };
  }
  return { ok: false, value: null };
}

export function hasForbiddenExternalUrl(val: unknown): boolean {
  if (typeof val === 'string') {
    return /^(https?:|javascript:|data:|file:|ftp:)/i.test(val.trim());
  }
  if (Array.isArray(val)) return val.some(hasForbiddenExternalUrl);
  if (val && typeof val === 'object') return Object.values(val).some(hasForbiddenExternalUrl);
  return false;
}

function classifyInitializerKind(
  node: EstreeLikeNode | null | undefined,
): 'literal' | 'array' | 'object' | 'expression' {
  if (!node) return 'expression';
  if (node.type === 'Literal') return 'literal';
  if (node.type === 'UnaryExpression' && (node.argument as EstreeLikeNode | undefined)?.type === 'Literal') {
    return 'literal';
  }
  if (node.type === 'ArrayExpression') return 'array';
  if (node.type === 'ObjectExpression') return 'object';
  return 'expression';
}

function isSerializableInit(node: EstreeLikeNode | null | undefined): boolean {
  if (!node) return false;
  if (node.type === 'ArrowFunctionExpression' || node.type === 'FunctionExpression') return false;
  if (node.type === 'NewExpression') {
    const callee = node.callee as EstreeLikeNode | undefined;
    const cname = callee?.type === 'Identifier' ? String(callee.name) : '';
    if (cname === 'Function' || cname === 'RegExp' || cname === 'Promise') return false;
  }
  if (node.type === 'ArrayExpression') {
    return ((node.elements as Array<EstreeLikeNode | null>) ?? []).every((el) => !el || isSerializableInit(el));
  }
  if (node.type === 'ObjectExpression') {
    return ((node.properties as EstreeLikeNode[]) ?? []).every(
      (p) => p.type !== 'Property' || isSerializableInit(p.value as EstreeLikeNode),
    );
  }
  return true;
}

function estreeJsxTagName(nameNode: EstreeLikeNode | null | undefined): string {
  if (!nameNode) return '';
  if (nameNode.type === 'JSXIdentifier') return String(nameNode.name ?? '');
  if (nameNode.type === 'JSXMemberExpression') {
    return `${estreeJsxTagName(nameNode.object as EstreeLikeNode)}.${String((nameNode.property as EstreeLikeNode)?.name ?? '')}`;
  }
  return '';
}

export interface RawClosedJsBlockInput {
  readonly topIndex: number;
  readonly startIdx: number;
  readonly endIdx: number;
  readonly bodyStartIdx: number;
  readonly bodyEndIdx: number;
  readonly sourceSpan: SourceSpan;
  readonly blockScopeMode: 'block' | 'document';
  readonly explicitBlockName: string | null;
  readonly rawCode: string;
  readonly lexerDiagIds: readonly number[];
  readonly preResolvedScope?: {
    readonly scopeId: string;
    readonly parentScopeId: string | null;
    readonly targetBlock: BlockScopeRecord | null;
  };
}

export interface AnalyzedJsBlockOutcome {
  readonly astNode: JavaScriptBlockNode;
  readonly diagIds: readonly number[];
  readonly estree: EstreeLikeNode | null;
  readonly newResourcePrefetches: readonly ResourcePrefetchEntry[];
  readonly scopeRecord: BlockScopeRecord | null;
}

export interface AnalyzedExpressionOutcome {
  readonly exprNode: ExpressionNode;
  readonly estree: EstreeLikeNode | null;
  readonly diagIds: readonly number[];
  readonly containsJsx: boolean;
}

export class IncrementalSemanticAnalyzer {
  readonly registry: LoadedComponentRegistry;
  readonly limits: ResourceLimits;
  readonly decoder: IncrementalUtf8Decoder;
  readonly diagSink: DiagnosticSink;

  readonly documentSymbols = new Map<string, ScopeSymbolInfo>();
  readonly docDerivedDeps = new Map<string, readonly string[]>();
  readonly docLogicFragmentIds: string[] = [];
  readonly blockScopes = new Map<string, BlockScopeRecord>();
  private readonly symbolToBlocks = new Map<string, Set<string>>();
  readonly callGraph = new ScopedCallGraph();
  readonly resourcePrefetchPlan: ResourcePrefetchEntry[] = [];

  private activeBlockScope: BlockScopeRecord | null = null;
  private blockSeq = 0;
  private readonly parsedByteIntervals: Array<{ startByte: number; endByte: number }> = [];

  readonly work: SemanticWorkAccounting = {
    parserInputBytes: 0,
    reparsedHistoricalBytes: 0,
    fullDocumentReparseCount: 0,
    semanticNodesVisited: 0,
    dependencyStepsVisited: 0,
    estreeParseMs: 0,
    staticSemanticsMs: 0,
    dependencyGraphMs: 0,
    unitCloseAnalysisCount: 0,
    unitCloseAnalysisBytes: 0,
  };

  private recordParsedByteInterval(startByte: number, endByte: number): void {
    const s = Math.max(0, startByte);
    const e = Math.max(s, endByte);
    const len = Math.max(0, e - s);
    this.work.parserInputBytes += len;
    this.work.unitCloseAnalysisCount += 1;
    this.work.unitCloseAnalysisBytes += len;
    if (len === 0) return;

    let overlap = 0;
    for (const prev of this.parsedByteIntervals) {
      const lo = Math.max(s, prev.startByte);
      const hi = Math.min(e, prev.endByte);
      if (hi > lo) overlap += hi - lo;
    }
    if (overlap > 0) {
      this.work.reparsedHistoricalBytes += overlap;
      const docTotal = this.decoder.totalBytes;
      if (this.parsedByteIntervals.length > 0 && s === 0 && docTotal > 0 && e >= docTotal) {
        this.work.fullDocumentReparseCount += 1;
      } else if (docTotal >= 64 && overlap >= Math.floor(docTotal * 0.8)) {
        this.work.fullDocumentReparseCount += 1;
      }
    }
    this.parsedByteIntervals.push({ startByte: s, endByte: e });
  }

  constructor(
    registry: LoadedComponentRegistry,
    limits: ResourceLimits,
    decoder: IncrementalUtf8Decoder,
    diagSink: DiagnosticSink,
  ) {
    this.registry = registry;
    this.limits = limits;
    this.decoder = decoder;
    this.diagSink = diagSink;
  }

  closeActiveBlockScopeOnProse(): void {
    this.activeBlockScope = null;
  }

  closeActiveBlockScopeOnError(): void {
    this.activeBlockScope = null;
  }

  ensureBlockScopeForJsx(): BlockScopeRecord {
    if (!this.activeBlockScope) {
      this.activeBlockScope = this.createOrGetBlockScope(null);
    }
    this.activeBlockScope.hasEmittedJsx = true;
    return this.activeBlockScope;
  }

  peekScopeForJsBlock(
    blockScopeMode: 'block' | 'document',
    explicitBlockName: string | null,
  ): { scopeId: string; parentScopeId: string | null } {
    if (blockScopeMode === 'document') {
      return { scopeId: 'doc', parentScopeId: null };
    }
    if (explicitBlockName) {
      return { scopeId: `block:${explicitBlockName}`, parentScopeId: 'doc' };
    }
    if (this.activeBlockScope && !this.activeBlockScope.hasEmittedJsx) {
      return { scopeId: this.activeBlockScope.blockId, parentScopeId: 'doc' };
    }
    return { scopeId: `block:ui-${this.blockSeq + 1}`, parentScopeId: 'doc' };
  }

  resolveScopeForJsBlock(
    blockScopeMode: 'block' | 'document',
    explicitBlockName: string | null,
  ): { scopeId: string; parentScopeId: string | null; targetBlock: BlockScopeRecord | null } {
    if (blockScopeMode === 'document') {
      if (this.activeBlockScope && this.activeBlockScope.hasEmittedJsx) {
        this.activeBlockScope = null;
      }
      return { scopeId: 'doc', parentScopeId: null, targetBlock: null };
    }
    let targetBlock: BlockScopeRecord;
    if (explicitBlockName) {
      targetBlock = this.createOrGetBlockScope(explicitBlockName);
    } else if (!this.activeBlockScope || this.activeBlockScope.hasEmittedJsx) {
      targetBlock = this.createOrGetBlockScope(null);
    } else {
      targetBlock = this.activeBlockScope;
    }
    return { scopeId: targetBlock.blockId, parentScopeId: 'doc', targetBlock };
  }

  private createOrGetBlockScope(explicitName: string | null): BlockScopeRecord {
    if (explicitName) {
      const id = `block:${explicitName}`;
      let existing = this.blockScopes.get(id);
      if (!existing) {
        existing = {
          blockId: id,
          symbols: new Map(),
          hasEmittedJsx: false,
          derivedDeps: new Map(),
          stateCount: 0,
          logicFragmentIds: [],
        };
        this.blockScopes.set(id, existing);
      }
      this.activeBlockScope = existing;
      return existing;
    }
    this.blockSeq += 1;
    const id = `block:ui-${this.blockSeq}`;
    const sc: BlockScopeRecord = {
      blockId: id,
      symbols: new Map(),
      hasEmittedJsx: false,
      derivedDeps: new Map(),
      stateCount: 0,
      logicFragmentIds: [],
    };
    this.blockScopes.set(id, sc);
    this.activeBlockScope = sc;
    return sc;
  }

  private addErrorDiag(
    code: DiagnosticCode,
    category: DiagnosticCategory,
    sourceSpan: SourceSpan,
    message: string,
    recoveryAction: RecoveryAction,
    affectedBlock: string | null,
    recoverable = true,
  ): number {
    return this.diagSink.emit({
      code,
      severity: 'error',
      category,
      sourceSpan,
      message,
      recoveryAction,
      affectedBlock,
      recoverable,
    });
  }

  hasErrorDiag(diagIds: readonly number[]): boolean {
    return diagIds.some((id) => this.diagSink.get(id)?.severity === 'error');
  }

  lookupSymbol(
    name: string,
    localStack: ReadonlyArray<ReadonlyMap<string, ScopeSymbolInfo>>,
    currentBlockScope: BlockScopeRecord | null,
  ): { level: 'local' | 'block' | 'document' | 'builtin'; info: ScopeSymbolInfo } | null {
    for (let i = localStack.length - 1; i >= 0; i -= 1) {
      const found = localStack[i].get(name);
      if (found) return { level: 'local', info: found };
    }
    if (currentBlockScope) {
      const found = currentBlockScope.symbols.get(name);
      if (found) return { level: 'block', info: found };
    }
    const docFound = this.documentSymbols.get(name);
    if (docFound) return { level: 'document', info: docFound };
    if (SAFE_BUILTINS.has(name)) {
      return { level: 'builtin', info: { kind: 'builtin', scopeId: 'builtin', blockId: null } };
    }
    return null;
  }

  private registerSymbol(
    targetMap: Map<string, ScopeSymbolInfo>,
    scopeId: string,
    name: string,
    kind: string,
    span: SourceSpan,
    diagIds: number[],
    affectedBlock: string,
    extra: Partial<ScopeSymbolInfo> = {},
  ): boolean {
    if (targetMap.has(name)) {
      diagIds.push(
        this.addErrorDiag(
          'IUI-E302',
          'scope',
          span,
          `Duplicate declaration "${name}" in scope "${scopeId}"`,
          'isolate_block',
          affectedBlock,
        ),
      );
      return false;
    }
    if (scopeId !== 'doc' && this.documentSymbols.has(name)) {
      const docSym = this.documentSymbols.get(name)!;
      if (docSym.kind === 'state' || docSym.kind === 'derived' || docSym.kind === 'resource') {
        diagIds.push(
          this.addErrorDiag(
            'IUI-E302',
            'scope',
            span,
            `Block declaration "${name}" cannot shadow document-scope ${docSym.kind} "${name}"`,
            'isolate_block',
            affectedBlock,
          ),
        );
        return false;
      }
    }
    targetMap.set(name, {
      kind,
      scopeId,
      blockId: affectedBlock,
      ...extra,
    });
    if (scopeId !== 'doc') {
      let set = this.symbolToBlocks.get(name);
      if (!set) {
        set = new Set();
        this.symbolToBlocks.set(name, set);
      }
      set.add(scopeId);
    }
    return true;
  }

  private mapEstreeSpan(node: EstreeLikeNode, utf16ToByte: Int32Array, offsetDelta = 0): SourceSpan {
    const uStart = Math.max(0, Math.min(utf16ToByte.length - 1, node.start + offsetDelta));
    const uEnd = Math.max(uStart, Math.min(utf16ToByte.length - 1, node.end + offsetDelta));
    return this.decoder.spanFromBytes(utf16ToByte[uStart], utf16ToByte[uEnd]);
  }

  private evalExpressionProvenance(
    expr: EstreeLikeNode | null | undefined,
    localStack: ReadonlyArray<ReadonlyMap<string, ScopeSymbolInfo>>,
    currentBlockScope: BlockScopeRecord | null,
  ): Provenance {
    if (!expr || typeof expr !== 'object') return PROV_PRIMITIVE;
    switch (expr.type) {
      case 'Literal':
      case 'TemplateLiteral':
      case 'UnaryExpression':
      case 'BinaryExpression':
      case 'UpdateExpression':
        return PROV_PRIMITIVE;

      case 'Identifier': {
        const name = String(expr.name ?? '');
        const sym = this.lookupSymbol(name, localStack, currentBlockScope);
        if (!sym) return PROV_PRIMITIVE;
        if (sym.info.provenance) return sym.info.provenance;
        if (
          sym.level !== 'local' &&
          (sym.info.kind === 'state' || sym.info.kind === 'derived' || sym.info.kind === 'resource')
        ) {
          return makeReactiveHandle(name, sym.info.kind as ReactiveSignalKind);
        }
        if (sym.level === 'builtin') return PROV_PRIMITIVE;
        return PROV_FRESH_LOCAL;
      }

      case 'MemberExpression': {
        const objProv = this.evalExpressionProvenance(
          expr.object as EstreeLikeNode,
          localStack,
          currentBlockScope,
        );
        const key = getStaticMemberKey(expr);
        return stepMemberProv(objProv, key);
      }

      case 'ArrayExpression': {
        const elemProvs: Provenance[] = [];
        for (const el of (expr.elements as Array<EstreeLikeNode | null>) ?? []) {
          if (!el) continue;
          if (el.type === 'SpreadElement') {
            elemProvs.push(
              wrapShallowCopyProv(
                this.evalExpressionProvenance(el.argument as EstreeLikeNode, localStack, currentBlockScope),
              ),
            );
          } else {
            elemProvs.push(
              wrapShallowCopyProv(this.evalExpressionProvenance(el, localStack, currentBlockScope)),
            );
          }
        }
        return elemProvs.length === 0 ? PROV_FRESH_LOCAL : joinProvenance(PROV_FRESH_LOCAL, ...elemProvs);
      }

      case 'ObjectExpression': {
        const propProvs: Provenance[] = [];
        for (const prop of (expr.properties as EstreeLikeNode[]) ?? []) {
          if (prop.type === 'SpreadElement') {
            propProvs.push(
              wrapShallowCopyProv(
                this.evalExpressionProvenance(prop.argument as EstreeLikeNode, localStack, currentBlockScope),
              ),
            );
          } else if (prop.type === 'Property') {
            propProvs.push(
              wrapShallowCopyProv(
                this.evalExpressionProvenance(prop.value as EstreeLikeNode, localStack, currentBlockScope),
              ),
            );
          }
        }
        return propProvs.length === 0 ? PROV_FRESH_LOCAL : joinProvenance(PROV_FRESH_LOCAL, ...propProvs);
      }

      case 'ConditionalExpression':
        return joinProvenance(
          this.evalExpressionProvenance(expr.consequent as EstreeLikeNode, localStack, currentBlockScope),
          this.evalExpressionProvenance(expr.alternate as EstreeLikeNode, localStack, currentBlockScope),
        );

      case 'LogicalExpression':
        return joinProvenance(
          this.evalExpressionProvenance(expr.left as EstreeLikeNode, localStack, currentBlockScope),
          this.evalExpressionProvenance(expr.right as EstreeLikeNode, localStack, currentBlockScope),
        );

      case 'SequenceExpression': {
        const exprs = (expr.expressions as EstreeLikeNode[]) ?? [];
        const last = exprs[exprs.length - 1];
        return this.evalExpressionProvenance(last, localStack, currentBlockScope);
      }

      case 'AssignmentExpression':
        return this.evalExpressionProvenance(expr.right as EstreeLikeNode, localStack, currentBlockScope);

      case 'CallExpression': {
        const callee = expr.callee as EstreeLikeNode;
        const args = (expr.arguments as EstreeLikeNode[]) ?? [];
        if (callee.type === 'Identifier') {
          const cname = String(callee.name);
          if (['Number', 'String', 'Boolean', 'parseInt', 'parseFloat', 'isNaN', 'isFinite'].includes(cname)) {
            return PROV_PRIMITIVE;
          }
          const sym = this.lookupSymbol(cname, localStack, currentBlockScope);
          if (sym?.info.fnId) {
            const calleeRec = this.callGraph.get(sym.info.fnId);
            if (calleeRec) {
              const argProvs = args.map((a) =>
                a.type === 'SpreadElement'
                  ? stepMemberProv(
                      this.evalExpressionProvenance(a.argument as EstreeLikeNode, localStack, currentBlockScope),
                      null,
                    )
                  : this.evalExpressionProvenance(a, localStack, currentBlockScope),
              );
              return instantiateReturnProv(calleeRec.returnProv, argProvs);
            }
          }
          return PROV_UNKNOWN;
        }
        if (callee.type === 'MemberExpression') {
          const mKey = getStaticMemberKey(callee);
          const objNode = callee.object as EstreeLikeNode;
          const recvProv = this.evalExpressionProvenance(objNode, localStack, currentBlockScope);
          if (objNode.type === 'Identifier') {
            const ns = String(objNode.name);
            if (ns === 'Math' || ns === 'Number' || ns === 'String' || ns === 'Boolean') return PROV_PRIMITIVE;
            if (ns === 'JSON' && mKey === 'stringify') return PROV_PRIMITIVE;
            if (ns === 'JSON' && mKey === 'parse') return PROV_FRESH_LOCAL;
            if (ns === 'Array' && mKey === 'isArray') return PROV_PRIMITIVE;
            if (ns === 'Array' && mKey === 'from') {
              return wrapShallowCopyProv(this.evalExpressionProvenance(args[0], localStack, currentBlockScope));
            }
            if (ns === 'Object' && (mKey === 'keys' || mKey === 'values' || mKey === 'entries')) {
              return mKey === 'keys'
                ? PROV_FRESH_LOCAL
                : wrapShallowCopyProv(this.evalExpressionProvenance(args[0], localStack, currentBlockScope));
            }
            if (ns === 'Object' && mKey === 'assign') {
              const targetP = this.evalExpressionProvenance(args[0], localStack, currentBlockScope);
              const srcPs = args
                .slice(1)
                .map((a) => wrapShallowCopyProv(this.evalExpressionProvenance(a, localStack, currentBlockScope)));
              return joinProvenance(targetP, ...srcPs);
            }
          }
          if (mKey && ['slice', 'concat', 'filter', 'toSorted', 'toReversed', 'toSpliced', 'flat'].includes(mKey)) {
            return wrapShallowCopyProv(recvProv);
          }
          if (mKey === 'map') {
            const cb = args[0];
            if (cb && (cb.type === 'ArrowFunctionExpression' || cb.type === 'FunctionExpression')) {
              const elemProv = stepMemberProv(recvProv, null);
              const cbScope = new Map<string, ScopeSymbolInfo>();
              const params = (cb.params as EstreeLikeNode[]) ?? [];
              const p0 = params[0];
              if (p0 && p0.type === 'Identifier') {
                cbScope.set(String(p0.name), {
                  kind: 'param',
                  scopeId: 'local',
                  blockId: null,
                  provenance: elemProv,
                });
              } else if (p0) {
                for (const nm of extractPatternNames(p0)) {
                  cbScope.set(nm, {
                    kind: 'param',
                    scopeId: 'local',
                    blockId: null,
                    provenance: stepMemberProv(elemProv, null),
                  });
                }
              }
              const nextStack = [...localStack, cbScope];
              let retP: Provenance = PROV_FRESH_LOCAL;
              const body = cb.body as EstreeLikeNode;
              if (body.type !== 'BlockStatement') {
                retP = this.evalExpressionProvenance(body, nextStack, currentBlockScope);
              } else {
                const rets: Provenance[] = [];
                const collectRets = (n: unknown): void => {
                  if (!n || typeof n !== 'object') return;
                  const en = n as EstreeLikeNode;
                  if (
                    en.type === 'FunctionDeclaration' ||
                    en.type === 'FunctionExpression' ||
                    en.type === 'ArrowFunctionExpression'
                  ) {
                    return;
                  }
                  if (en.type === 'ReturnStatement' && en.argument) {
                    rets.push(
                      this.evalExpressionProvenance(en.argument as EstreeLikeNode, nextStack, currentBlockScope),
                    );
                    return;
                  }
                  for (const [k, v] of Object.entries(en)) {
                    if (k === 'type' || k === 'start' || k === 'end' || k === 'loc' || k === 'range') continue;
                    if (Array.isArray(v)) v.forEach(collectRets);
                    else if (v && typeof (v as { type?: unknown }).type === 'string') collectRets(v);
                  }
                };
                collectRets(body);
                if (rets.length > 0) retP = joinProvenance(...rets);
              }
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
            mKey &&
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
            const initArg = args[1];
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
  }

  private inspectCallPurity(
    callNode: EstreeLikeNode,
    localStack: ReadonlyArray<ReadonlyMap<string, ScopeSymbolInfo>>,
    currentBlockScope: BlockScopeRecord | null,
  ): CallPurityOutcome {
    const callee = callNode.callee as EstreeLikeNode;
    const args = (callNode.arguments as EstreeLikeNode[]) ?? [];
    const argProvs = args.map((a) =>
      a.type === 'SpreadElement'
        ? stepMemberProv(
            this.evalExpressionProvenance(a.argument as EstreeLikeNode, localStack, currentBlockScope),
            null,
          )
        : this.evalExpressionProvenance(a, localStack, currentBlockScope),
    );

    if (callee.type === 'Identifier') {
      const cname = String(callee.name);
      if (cname === 'batch') return { kind: 'calls_batch', name: 'batch', argProvs };
      const sym = this.lookupSymbol(cname, localStack, currentBlockScope);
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
      const objNode = callee.object as EstreeLikeNode;
      const computed = Boolean(callee.computed);
      if (objNode.type === 'Identifier' && objNode.name === 'Object' && mKey === 'assign') {
        const arg0Prov = argProvs[0] ?? PROV_PRIMITIVE;
        const w = inspectWriteOnProvenance(arg0Prov, null);
        if (w.reactiveWrites.length > 0 || w.paramWrites.length > 0 || w.writesUnknown) {
          return { kind: 'mutating_method', method: 'Object.assign', writeInfo: w, argProvs };
        }
        return { kind: 'pure_method', name: 'Object.assign', argProvs };
      }
      if (objNode.type === 'Identifier' && SAFE_STATIC_NAMESPACES.has(String(objNode.name)) && mKey && !computed) {
        return { kind: 'pure_method', name: `${String(objNode.name)}.${mKey}`, argProvs };
      }
      if (mKey && !computed && (MUTATING_ARRAY_METHODS.has(mKey) || LOCAL_CONTAINER_METHODS.has(mKey))) {
        const recvProv = this.evalExpressionProvenance(objNode, localStack, currentBlockScope);
        const w = inspectWriteOnProvenance(recvProv, null);
        const callbackFnIds: Array<{ fnId: string; name: string; elemProv: Provenance }> = [];
        for (const arg of args) {
          if (arg.type === 'Identifier') {
            const argSym = this.lookupSymbol(String(arg.name), localStack, currentBlockScope);
            if (argSym?.info.fnId) {
              callbackFnIds.push({
                fnId: argSym.info.fnId,
                name: String(arg.name),
                elemProv: stepMemberProv(recvProv, null),
              });
            }
          }
        }
        if (w.reactiveWrites.length > 0 || w.paramWrites.length > 0 || w.writesUnknown) {
          return { kind: 'mutating_method', method: mKey, writeInfo: w, callbackFnIds, argProvs };
        }
        return { kind: 'pure_local_mutation', method: mKey, callbackFnIds, argProvs };
      }
      if (mKey && !computed && SAFE_PURE_METHODS.has(mKey)) {
        const recvProv = this.evalExpressionProvenance(objNode, localStack, currentBlockScope);
        const elemProv = stepMemberProv(recvProv, null);
        const callbackFnIds: Array<{ fnId: string; name: string; elemProv: Provenance }> = [];
        for (const arg of args) {
          if (arg.type === 'Identifier') {
            const argSym = this.lookupSymbol(String(arg.name), localStack, currentBlockScope);
            if (argSym?.info.fnId) {
              callbackFnIds.push({ fnId: argSym.info.fnId, name: String(arg.name), elemProv });
            }
          }
        }
        return { kind: 'pure_method', name: mKey, callbackFnIds, argProvs };
      }
      return { kind: 'unprovable_dynamic', name: mKey ? `.${mKey}` : '[computed]', argProvs };
    }

    if (callee.type === 'ConditionalExpression') {
      const leftRes = this.inspectCallPurity(
        { ...callNode, callee: callee.consequent },
        localStack,
        currentBlockScope,
      );
      const rightRes = this.inspectCallPurity(
        { ...callNode, callee: callee.alternate },
        localStack,
        currentBlockScope,
      );
      return { kind: 'conditional', branches: [leftRes, rightRes], argProvs };
    }

    if (callee.type === 'ArrowFunctionExpression' || callee.type === 'FunctionExpression') {
      return { kind: 'inline_iife', argProvs };
    }

    return { kind: 'unprovable_dynamic', name: callee.type, argProvs };
  }

  private analyzeFunctionBodyForGraph(
    fnRec: FunctionGraphRecord,
    fnNode: EstreeLikeNode,
    outerLocalStack: ReadonlyArray<ReadonlyMap<string, ScopeSymbolInfo>>,
    currentBlockScope: BlockScopeRecord | null,
    createdFnIdsInScope: string[],
  ): void {
    const scopeStack: Array<Map<string, ScopeSymbolInfo>> = outerLocalStack.map((m) => new Map(m));
    const fnScope = new Map<string, ScopeSymbolInfo>();
    const fnIdNode = fnNode.id as EstreeLikeNode | null | undefined;
    if (fnIdNode && fnNode.type === 'FunctionExpression') {
      fnScope.set(String(fnIdNode.name), {
        kind: 'function',
        scopeId: fnRec.scopeId,
        blockId: null,
        fnId: fnRec.fnId,
      });
    }
    const params = (fnNode.params as EstreeLikeNode[]) ?? [];
    params.forEach((p, idx) => {
      if (p.type === 'Identifier') {
        fnScope.set(String(p.name), {
          kind: 'param',
          scopeId: fnRec.scopeId,
          blockId: null,
          provenance: makeParamRef(idx, false, 0, 0),
        });
      } else if (p.type === 'AssignmentPattern' && (p.left as EstreeLikeNode).type === 'Identifier') {
        fnScope.set(String((p.left as EstreeLikeNode).name), {
          kind: 'param',
          scopeId: fnRec.scopeId,
          blockId: null,
          provenance: makeParamRef(idx, false, 0, 0),
        });
      } else {
        for (const nm of extractPatternNames(p)) {
          fnScope.set(nm, {
            kind: 'param',
            scopeId: fnRec.scopeId,
            blockId: null,
            provenance: makeParamRef(idx, false, p.type === 'RestElement' ? 0 : 1, 0),
          });
        }
      }
    });
    scopeStack.push(fnScope);

    const recordWriteInfo = (w: WriteInspectionResult, label: string): void => {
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

    const recordCallOutcome = (outcome: CallPurityOutcome | undefined): void => {
      if (!outcome) return;
      if (outcome.kind === 'calls_batch') {
        fnRec.directCallsBatch = true;
      } else if (outcome.kind === 'mutating_method' && outcome.writeInfo) {
        recordWriteInfo(outcome.writeInfo, `.${outcome.method ?? 'mutate'}()`);
        for (const cb of outcome.callbackFnIds ?? []) {
          fnRec.callees.add(cb.fnId);
          fnRec.forwardCalls.push({ calleeFnId: cb.fnId, calleeName: cb.name, argProvs: [cb.elemProv] });
        }
      } else if (outcome.kind === 'pure_local_mutation') {
        for (const cb of outcome.callbackFnIds ?? []) {
          fnRec.callees.add(cb.fnId);
          fnRec.forwardCalls.push({ calleeFnId: cb.fnId, calleeName: cb.name, argProvs: [cb.elemProv] });
        }
      } else if (outcome.kind === 'static_fn' && outcome.fnId) {
        fnRec.callees.add(outcome.fnId);
        fnRec.forwardCalls.push({
          calleeFnId: outcome.fnId,
          calleeName: outcome.name ?? 'fn',
          argProvs: outcome.argProvs,
        });
      } else if (outcome.kind === 'pure_method' && outcome.callbackFnIds) {
        for (const cb of outcome.callbackFnIds) {
          fnRec.callees.add(cb.fnId);
          fnRec.forwardCalls.push({ calleeFnId: cb.fnId, calleeName: cb.name, argProvs: [cb.elemProv] });
        }
      } else if (outcome.kind === 'unprovable_dynamic') {
        fnRec.directUnprovableDynamic = true;
      } else if (outcome.kind === 'conditional' && outcome.branches) {
        for (const b of outcome.branches) recordCallOutcome(b);
      }
    };

    const recordReturnExpr = (retExpr: EstreeLikeNode | null | undefined): void => {
      if (!retExpr) return;
      if (retExpr.type === 'CallExpression' && (retExpr.callee as EstreeLikeNode).type === 'Identifier') {
        const cname = String((retExpr.callee as EstreeLikeNode).name);
        const sym = this.lookupSymbol(cname, scopeStack, currentBlockScope);
        if (sym?.info.fnId) {
          const rArgs = ((retExpr.arguments as EstreeLikeNode[]) ?? []).map((a) =>
            a.type === 'SpreadElement'
              ? stepMemberProv(
                  this.evalExpressionProvenance(a.argument as EstreeLikeNode, scopeStack, currentBlockScope),
                  null,
                )
              : this.evalExpressionProvenance(a, scopeStack, currentBlockScope),
          );
          fnRec.callReturnRefs.push({ calleeFnId: sym.info.fnId, argProvs: rArgs });
          return;
        }
      }
      fnRec.directReturnProvs.push(this.evalExpressionProvenance(retExpr, scopeStack, currentBlockScope));
    };

    const scan = (n: EstreeLikeNode | null | undefined, insideNestedFn = false): void => {
      if (!n || typeof n !== 'object') return;
      this.work.semanticNodesVisited += 1;
      switch (n.type) {
        case 'BlockStatement': {
          const blk = new Map<string, ScopeSymbolInfo>();
          scopeStack.push(blk);
          const nestedFns: Array<{ rec: FunctionGraphRecord; node: EstreeLikeNode }> = [];
          const bodyStmts = (n.body as EstreeLikeNode[]) ?? [];
          for (const stmt of bodyStmts) {
            if (stmt.type === 'FunctionDeclaration' && stmt.id) {
              const idName = String((stmt.id as EstreeLikeNode).name);
              const childRec = this.callGraph.createRecord(
                idName,
                `${fnRec.scopeId}/${fnRec.name}`,
                ((stmt.params as EstreeLikeNode[]) ?? []).length,
              );
              createdFnIdsInScope.push(childRec.fnId);
              blk.set(idName, { kind: 'function', scopeId: fnRec.scopeId, blockId: null, fnId: childRec.fnId });
              nestedFns.push({ rec: childRec, node: stmt });
            } else if (stmt.type === 'VariableDeclaration') {
              const vkind = String(stmt.kind);
              for (const d of (stmt.declarations as EstreeLikeNode[]) ?? []) {
                const dId = d.id as EstreeLikeNode;
                const dInit = d.init as EstreeLikeNode | null | undefined;
                if (
                  dId.type === 'Identifier' &&
                  dInit &&
                  (dInit.type === 'ArrowFunctionExpression' || dInit.type === 'FunctionExpression')
                ) {
                  const idName = String(dId.name);
                  if (vkind === 'const') {
                    const childRec = this.callGraph.createRecord(
                      idName,
                      `${fnRec.scopeId}/${fnRec.name}`,
                      ((dInit.params as EstreeLikeNode[]) ?? []).length,
                    );
                    createdFnIdsInScope.push(childRec.fnId);
                    blk.set(idName, { kind: 'function', scopeId: fnRec.scopeId, blockId: null, fnId: childRec.fnId });
                    nestedFns.push({ rec: childRec, node: dInit });
                  } else {
                    blk.set(idName, { kind: vkind, scopeId: fnRec.scopeId, blockId: null });
                  }
                } else if (dId.type === 'Identifier' && dInit) {
                  const idName = String(dId.name);
                  const initProv = this.evalExpressionProvenance(dInit, scopeStack, currentBlockScope);
                  const targetSym =
                    vkind === 'const' && dInit.type === 'Identifier'
                      ? this.lookupSymbol(String(dInit.name), scopeStack, currentBlockScope)
                      : null;
                  blk.set(idName, {
                    kind: vkind,
                    scopeId: fnRec.scopeId,
                    blockId: null,
                    provenance: initProv,
                    ...(targetSym?.info.fnId ? { fnId: targetSym.info.fnId } : {}),
                  });
                } else {
                  const initProv = dInit
                    ? this.evalExpressionProvenance(dInit, scopeStack, currentBlockScope)
                    : PROV_PRIMITIVE;
                  const elemP = stepMemberProv(initProv, null);
                  for (const nm of extractPatternNames(dId)) {
                    blk.set(nm, { kind: vkind, scopeId: fnRec.scopeId, blockId: null, provenance: elemP });
                  }
                }
              }
            }
          }
          for (const nf of nestedFns) {
            this.analyzeFunctionBodyForGraph(nf.rec, nf.node, scopeStack, currentBlockScope, createdFnIdsInScope);
          }
          for (const stmt of bodyStmts) {
            if (stmt.type === 'FunctionDeclaration') continue;
            scan(stmt, insideNestedFn);
          }
          scopeStack.pop();
          return;
        }
        case 'FunctionDeclaration':
          return;
        case 'ArrowFunctionExpression':
        case 'FunctionExpression': {
          const innerScope = new Map<string, ScopeSymbolInfo>();
          if (n.id) {
            innerScope.set(String((n.id as EstreeLikeNode).name), {
              kind: 'function',
              scopeId: fnRec.scopeId,
              blockId: null,
            });
          }
          for (const p of (n.params as EstreeLikeNode[]) ?? []) {
            for (const nm of extractPatternNames(p)) {
              innerScope.set(nm, {
                kind: 'param',
                scopeId: fnRec.scopeId,
                blockId: null,
                provenance: PROV_FRESH_LOCAL,
              });
            }
          }
          scopeStack.push(innerScope);
          scan(n.body as EstreeLikeNode, true);
          scopeStack.pop();
          return;
        }
        case 'VariableDeclaration': {
          const vkind = String(n.kind);
          for (const d of (n.declarations as EstreeLikeNode[]) ?? []) {
            const dId = d.id as EstreeLikeNode;
            const dInit = d.init as EstreeLikeNode | null | undefined;
            if (
              dId.type === 'Identifier' &&
              vkind === 'const' &&
              dInit &&
              (dInit.type === 'ArrowFunctionExpression' || dInit.type === 'FunctionExpression')
            ) {
              continue;
            }
            if (dInit) scan(dInit, insideNestedFn);
          }
          return;
        }
        case 'ReturnStatement': {
          const arg = n.argument as EstreeLikeNode | null | undefined;
          if (!insideNestedFn && arg) {
            if (arg.type === 'ArrowFunctionExpression' || arg.type === 'FunctionExpression') {
              const retRec = this.callGraph.createRecord(
                `${fnRec.name}$returned`,
                fnRec.scopeId,
                ((arg.params as EstreeLikeNode[]) ?? []).length,
              );
              createdFnIdsInScope.push(retRec.fnId);
              this.analyzeFunctionBodyForGraph(retRec, arg, scopeStack, currentBlockScope, createdFnIdsInScope);
              fnRec.returnedFnId = retRec.fnId;
              fnRec.directReturnProvs.push(PROV_FRESH_LOCAL);
              return;
            }
            recordReturnExpr(arg);
          }
          if (arg) scan(arg, insideNestedFn);
          return;
        }
        case 'ForStatement': {
          const loopScope = new Map<string, ScopeSymbolInfo>();
          const initNode = n.init as EstreeLikeNode | null | undefined;
          if (initNode && initNode.type === 'VariableDeclaration') {
            for (const d of (initNode.declarations as EstreeLikeNode[]) ?? []) {
              const dInit = d.init as EstreeLikeNode | null | undefined;
              const initP = dInit
                ? this.evalExpressionProvenance(dInit, scopeStack, currentBlockScope)
                : PROV_PRIMITIVE;
              for (const nm of extractPatternNames(d.id as EstreeLikeNode)) {
                loopScope.set(nm, {
                  kind: String(initNode.kind),
                  scopeId: fnRec.scopeId,
                  blockId: null,
                  provenance: initP,
                });
              }
            }
          }
          scopeStack.push(loopScope);
          scan(initNode, insideNestedFn);
          scan(n.test as EstreeLikeNode, insideNestedFn);
          scan(n.update as EstreeLikeNode, insideNestedFn);
          scan(n.body as EstreeLikeNode, insideNestedFn);
          scopeStack.pop();
          return;
        }
        case 'ForOfStatement':
        case 'ForInStatement': {
          const right = n.right as EstreeLikeNode;
          const left = n.left as EstreeLikeNode;
          scan(right, insideNestedFn);
          const rightProv = this.evalExpressionProvenance(right, scopeStack, currentBlockScope);
          const elemProv = n.type === 'ForOfStatement' ? stepMemberProv(rightProv, null) : PROV_PRIMITIVE;
          const loopScope = new Map<string, ScopeSymbolInfo>();
          if (left.type === 'VariableDeclaration') {
            for (const d of (left.declarations as EstreeLikeNode[]) ?? []) {
              for (const nm of extractPatternNames(d.id as EstreeLikeNode)) {
                loopScope.set(nm, {
                  kind: String(left.kind),
                  scopeId: fnRec.scopeId,
                  blockId: null,
                  provenance: elemProv,
                });
              }
            }
          }
          scopeStack.push(loopScope);
          scan(n.body as EstreeLikeNode, insideNestedFn);
          scopeStack.pop();
          return;
        }
        case 'AssignmentExpression':
        case 'UpdateExpression': {
          const target = (n.type === 'AssignmentExpression' ? n.left : n.argument) as EstreeLikeNode | undefined;
          if (target && target.type === 'MemberExpression') {
            const objProv = this.evalExpressionProvenance(
              target.object as EstreeLikeNode,
              scopeStack,
              currentBlockScope,
            );
            const propKey = getStaticMemberKey(target);
            const w = inspectWriteOnProvenance(objProv, propKey);
            recordWriteInfo(w, propKey ? `.${propKey}` : '[index]');
          } else if (n.type === 'AssignmentExpression' && target && target.type === 'Identifier') {
            const sym = this.lookupSymbol(String(target.name), scopeStack, currentBlockScope);
            if (sym && sym.level === 'local' && sym.info.kind === 'let') {
              const rhsP = this.evalExpressionProvenance(
                n.right as EstreeLikeNode,
                scopeStack,
                currentBlockScope,
              );
              sym.info.provenance = joinProvenance(sym.info.provenance, rhsP);
            }
          }
          scan(target, insideNestedFn);
          if (n.type === 'AssignmentExpression') scan(n.right as EstreeLikeNode, insideNestedFn);
          return;
        }
        case 'UnaryExpression': {
          const arg = n.argument as EstreeLikeNode | undefined;
          if (n.operator === 'delete' && arg && arg.type === 'MemberExpression') {
            const objProv = this.evalExpressionProvenance(
              arg.object as EstreeLikeNode,
              scopeStack,
              currentBlockScope,
            );
            const propKey = getStaticMemberKey(arg);
            const w = inspectWriteOnProvenance(objProv, propKey);
            recordWriteInfo(w, propKey ? `delete .${propKey}` : 'delete [index]');
          }
          scan(arg, insideNestedFn);
          return;
        }
        case 'MemberExpression': {
          const k = getStaticMemberKey(n);
          const objProv = this.evalExpressionProvenance(n.object as EstreeLikeNode, scopeStack, currentBlockScope);
          if (k === 'value') {
            for (const a of flattenProv(objProv)) {
              if (a.kind === 'REACTIVE_HANDLE') fnRec.reactiveReadDeps.add(a.signalName);
              if (a.kind === 'PARAM_REF' && a.paramIdx < fnRec.paramEffects.length) {
                fnRec.paramEffects[a.paramIdx].readsParam = true;
              }
            }
          }
          scan(n.object as EstreeLikeNode, insideNestedFn);
          if (n.computed) scan(n.property as EstreeLikeNode, insideNestedFn);
          return;
        }
        case 'CallExpression': {
          const outcome = this.inspectCallPurity(n, scopeStack, currentBlockScope);
          recordCallOutcome(outcome);
          const callee = n.callee as EstreeLikeNode;
          const args = (n.arguments as EstreeLikeNode[]) ?? [];
          const mKey = callee.type === 'MemberExpression' ? getStaticMemberKey(callee) : null;
          if (
            callee.type === 'MemberExpression' &&
            mKey &&
            ['map', 'filter', 'forEach', 'find', 'findIndex', 'some', 'every', 'flatMap', 'sort'].includes(mKey)
          ) {
            const recvProv = this.evalExpressionProvenance(
              callee.object as EstreeLikeNode,
              scopeStack,
              currentBlockScope,
            );
            const elemProv = stepMemberProv(recvProv, null);
            scan(callee, insideNestedFn);
            for (const arg of args) {
              if (arg.type === 'ArrowFunctionExpression' || arg.type === 'FunctionExpression') {
                const cbScope = new Map<string, ScopeSymbolInfo>();
                ((arg.params as EstreeLikeNode[]) ?? []).forEach((p, pIdx) => {
                  const pProv = pIdx === 0 || mKey === 'sort' ? elemProv : PROV_PRIMITIVE;
                  for (const nm of extractPatternNames(p)) {
                    cbScope.set(nm, { kind: 'param', scopeId: fnRec.scopeId, blockId: null, provenance: pProv });
                  }
                });
                scopeStack.push(cbScope);
                scan(arg.body as EstreeLikeNode, true);
                scopeStack.pop();
              } else {
                scan(arg, insideNestedFn);
              }
            }
            return;
          }
          scan(callee, insideNestedFn);
          for (const arg of args) scan(arg, insideNestedFn);
          return;
        }
        default: {
          for (const [k, v] of Object.entries(n)) {
            if (k === 'type' || k === 'start' || k === 'end' || k === 'loc' || k === 'range') continue;
            if (Array.isArray(v)) {
              for (const item of v) {
                if (item && typeof (item as { type?: unknown }).type === 'string') {
                  scan(item as EstreeLikeNode, insideNestedFn);
                }
              }
            } else if (v && typeof (v as { type?: unknown }).type === 'string') {
              scan(v as EstreeLikeNode, insideNestedFn);
            }
          }
        }
      }
    };

    const body = fnNode.body as EstreeLikeNode;
    if (fnNode.type === 'ArrowFunctionExpression' && body.type !== 'BlockStatement') {
      if (body.type === 'ArrowFunctionExpression' || body.type === 'FunctionExpression') {
        const retRec = this.callGraph.createRecord(
          `${fnRec.name}$returned`,
          fnRec.scopeId,
          ((body.params as EstreeLikeNode[]) ?? []).length,
        );
        createdFnIdsInScope.push(retRec.fnId);
        this.analyzeFunctionBodyForGraph(retRec, body, scopeStack, currentBlockScope, createdFnIdsInScope);
        fnRec.returnedFnId = retRec.fnId;
        fnRec.directReturnProvs.push(PROV_FRESH_LOCAL);
        return;
      }
      recordReturnExpr(body);
    }
    scan(body, false);
  }

  private isPureContext(seCtx: WalkSideEffectContext): boolean {
    return seCtx === 'PURE_DERIVED' || seCtx === 'PURE_RENDER' || seCtx === 'PURE_PROP';
  }

  private emitReactiveMutationDiag(
    seCtx: WalkSideEffectContext,
    signalName: string,
    signalKind: ReactiveSignalKind,
    detail: string,
    span: SourceSpan,
    ctx: WalkContext,
  ): void {
    if (signalKind === 'derived' || signalKind === 'resource') {
      ctx.diagIds.push(
        this.addErrorDiag(
          'IUI-E304',
          'state',
          span,
          `Cannot write to read-only ${signalKind} "${signalName}" in context ${seCtx} (${detail})`,
          'isolate_block',
          ctx.affectedBlock,
        ),
      );
      return;
    }
    if (this.isPureContext(seCtx)) {
      if (seCtx === 'PURE_DERIVED') ctx.derivedHasSideEffect = true;
      ctx.diagIds.push(
        this.addErrorDiag(
          'IUI-E305',
          'state',
          span,
          `Illegal reactive state mutation in ${seCtx}: affects state "${signalName}" via ${detail}`,
          'isolate_block',
          ctx.affectedBlock,
        ),
      );
    } else if (seCtx === 'INITIALIZATION') {
      ctx.diagIds.push(
        this.addErrorDiag(
          'IUI-E304',
          'state',
          span,
          `Illegal top-level reactive state mutation in INITIALIZATION: affects state "${signalName}" via ${detail}`,
          'isolate_block',
          ctx.affectedBlock,
        ),
      );
    }
  }

  private walkEstree(node: EstreeLikeNode | null | undefined, ctx: WalkContext): void {
    if (!node || typeof node !== 'object') return;
    this.work.semanticNodesVisited += 1;
    const spanOf = (n: EstreeLikeNode): SourceSpan =>
      this.mapEstreeSpan(n, ctx.utf16ToByte, ctx.offsetDelta);

    switch (node.type) {
      case 'Program':
      case 'BlockStatement': {
        const pushed = node.type === 'BlockStatement';
        if (pushed) ctx.localStack.push(new Map());
        const nestedLocalFns: Array<{ rec: FunctionGraphRecord; node: EstreeLikeNode }> = [];
        const createdLocalFnIds: string[] = [];
        const bodyStmts = (node.body as EstreeLikeNode[]) ?? [];

        for (const stmt of bodyStmts) {
          if (pushed && stmt.type === 'FunctionDeclaration' && stmt.id) {
            const idName = String((stmt.id as EstreeLikeNode).name);
            const childRec = this.callGraph.createRecord(
              idName,
              `${ctx.scopeId}/local`,
              ((stmt.params as EstreeLikeNode[]) ?? []).length,
            );
            createdLocalFnIds.push(childRec.fnId);
            ctx.localStack[ctx.localStack.length - 1].set(idName, {
              kind: 'function',
              scopeId: ctx.scopeId,
              blockId: ctx.affectedBlock,
              fnId: childRec.fnId,
            });
            nestedLocalFns.push({ rec: childRec, node: stmt });
          }
          if (pushed && stmt.type === 'VariableDeclaration' && (stmt.kind === 'const' || stmt.kind === 'let')) {
            const vkind = String(stmt.kind);
            for (const d of (stmt.declarations as EstreeLikeNode[]) ?? []) {
              const dId = d.id as EstreeLikeNode;
              const dInit = d.init as EstreeLikeNode | null | undefined;
              if (
                dId.type === 'Identifier' &&
                vkind === 'const' &&
                dInit &&
                (dInit.type === 'ArrowFunctionExpression' || dInit.type === 'FunctionExpression')
              ) {
                const idName = String(dId.name);
                const childRec = this.callGraph.createRecord(
                  idName,
                  `${ctx.scopeId}/local`,
                  ((dInit.params as EstreeLikeNode[]) ?? []).length,
                );
                createdLocalFnIds.push(childRec.fnId);
                ctx.localStack[ctx.localStack.length - 1].set(idName, {
                  kind: 'function',
                  scopeId: ctx.scopeId,
                  blockId: ctx.affectedBlock,
                  fnId: childRec.fnId,
                });
                nestedLocalFns.push({ rec: childRec, node: dInit });
              } else if (dId.type === 'Identifier' && dInit) {
                const idName = String(dId.name);
                const initProv = this.evalExpressionProvenance(dInit, ctx.localStack, ctx.currentBlockScope);
                const targetSym =
                  vkind === 'const' && dInit.type === 'Identifier'
                    ? this.lookupSymbol(String(dInit.name), ctx.localStack, ctx.currentBlockScope)
                    : null;
                const initStaticType =
                  vkind === 'const'
                    ? inferStaticExprType(dInit, (nm) =>
                        this.lookupSymbol(nm, ctx.localStack, ctx.currentBlockScope),
                      )
                    : null;
                ctx.localStack[ctx.localStack.length - 1].set(idName, {
                  kind: vkind,
                  scopeId: ctx.scopeId,
                  blockId: ctx.affectedBlock,
                  provenance: initProv,
                  ...(initStaticType ? { initStaticType } : {}),
                  ...(targetSym?.info.fnId ? { fnId: targetSym.info.fnId } : {}),
                });
              } else {
                const initProv = dInit
                  ? this.evalExpressionProvenance(dInit, ctx.localStack, ctx.currentBlockScope)
                  : PROV_PRIMITIVE;
                const elemP = stepMemberProv(initProv, null);
                for (const nm of extractPatternNames(dId)) {
                  ctx.localStack[ctx.localStack.length - 1].set(nm, {
                    kind: vkind,
                    scopeId: ctx.scopeId,
                    blockId: ctx.affectedBlock,
                    provenance: elemP,
                  });
                }
              }
            }
          }
        }
        if (nestedLocalFns.length > 0) {
          for (const nf of nestedLocalFns) {
            this.analyzeFunctionBodyForGraph(
              nf.rec,
              nf.node,
              ctx.localStack,
              ctx.currentBlockScope,
              createdLocalFnIds,
            );
          }
          const tDep = performance.now();
          this.work.dependencyStepsVisited += this.callGraph.propagateFixedPoint(createdLocalFnIds);
          this.work.dependencyGraphMs += performance.now() - tDep;

          for (const stmt of bodyStmts) {
            if (pushed && stmt.type === 'VariableDeclaration' && (stmt.kind === 'const' || stmt.kind === 'let')) {
              for (const d of (stmt.declarations as EstreeLikeNode[]) ?? []) {
                const dId = d.id as EstreeLikeNode;
                const dInit = d.init as EstreeLikeNode | null | undefined;
                if (
                  dId.type === 'Identifier' &&
                  dInit &&
                  dInit.type !== 'ArrowFunctionExpression' &&
                  dInit.type !== 'FunctionExpression'
                ) {
                  const slot = ctx.localStack[ctx.localStack.length - 1].get(String(dId.name));
                  if (slot) {
                    slot.provenance = this.evalExpressionProvenance(dInit, ctx.localStack, ctx.currentBlockScope);
                  }
                }
              }
            }
          }
        }
        for (const stmt of bodyStmts) {
          this.walkEstree(stmt, { ...ctx, isTopLevelStmt: node.type === 'Program' });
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
        ctx.diagIds.push(
          this.addErrorDiag(
            'IUI-E401',
            'security',
            spanOf(node),
            `Disallowed JavaScript syntax "${node.type}" in IUI Language v1.0 safe subset`,
            'isolate_block',
            ctx.affectedBlock,
          ),
        );
        return;
      }

      case 'VariableDeclaration': {
        if (node.kind === 'var') {
          ctx.diagIds.push(
            this.addErrorDiag(
              'IUI-E401',
              'syntax',
              spanOf(node),
              '"var" declaration is forbidden in IUI Language v1.0; use "const" or "let"',
              'isolate_block',
              ctx.affectedBlock,
            ),
          );
        }
        for (const decl of (node.declarations as EstreeLikeNode[]) ?? []) {
          if (decl.init) {
            this.walkEstree(decl.init as EstreeLikeNode, { ...ctx, isTopLevelStmt: false });
          }
        }
        return;
      }

      case 'FunctionDeclaration':
      case 'FunctionExpression':
      case 'ArrowFunctionExpression': {
        if (Boolean(node.async) || Boolean(node.generator)) {
          ctx.diagIds.push(
            this.addErrorDiag(
              'IUI-E401',
              'security',
              spanOf(node),
              'async/generator functions are disallowed in IUI Language v1.0 (use declarative resource() for async data)',
              'isolate_block',
              ctx.affectedBlock,
            ),
          );
          return;
        }
        const fnScope = new Map<string, ScopeSymbolInfo>();
        if (node.id && node.type === 'FunctionExpression') {
          fnScope.set(String((node.id as EstreeLikeNode).name), {
            kind: 'function',
            scopeId: ctx.scopeId,
            blockId: ctx.affectedBlock,
          });
        }
        const boundParamProvs = ctx.boundParamProvs ?? null;
        ((node.params as EstreeLikeNode[]) ?? []).forEach((p, idx) => {
          if (p.type === 'AssignmentPattern') {
            this.walkEstree(p.right as EstreeLikeNode, {
              ...ctx,
              isTopLevelStmt: false,
              boundParamProvs: null,
            });
          }
          const paramProv = boundParamProvs?.[idx] ?? PROV_FRESH_LOCAL;
          for (const nm of extractPatternNames(p)) {
            fnScope.set(nm, {
              kind: 'param',
              scopeId: ctx.scopeId,
              blockId: ctx.affectedBlock,
              provenance: paramProv,
            });
          }
        });
        ctx.localStack.push(fnScope);
        const nextSideEffectCtx: WalkSideEffectContext =
          ctx.sideEffectContext === 'PURE_DERIVED'
            ? 'PURE_DERIVED'
            : ctx.sideEffectContext === 'PURE_RENDER'
              ? 'PURE_RENDER'
              : ctx.sideEffectContext === 'PURE_PROP'
                ? 'PURE_PROP'
                : ctx.sideEffectContext === 'EVENT_HANDLER'
                  ? 'EVENT_HANDLER'
                  : 'FUNCTION_BODY';
        this.walkEstree(node.body as EstreeLikeNode, {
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
        const initNode = node.init as EstreeLikeNode | null | undefined;
        if (initNode && initNode.type === 'VariableDeclaration') {
          for (const d of (initNode.declarations as EstreeLikeNode[]) ?? []) {
            const dInit = d.init as EstreeLikeNode | null | undefined;
            const initP = dInit
              ? this.evalExpressionProvenance(dInit, ctx.localStack, ctx.currentBlockScope)
              : PROV_PRIMITIVE;
            for (const nm of extractPatternNames(d.id as EstreeLikeNode)) {
              ctx.localStack[ctx.localStack.length - 1].set(nm, {
                kind: String(initNode.kind),
                scopeId: ctx.scopeId,
                blockId: ctx.affectedBlock,
                provenance: initP,
              });
            }
          }
        }
        this.walkEstree(initNode, { ...ctx, isTopLevelStmt: false });
        this.walkEstree(node.test as EstreeLikeNode, { ...ctx, isTopLevelStmt: false });
        this.walkEstree(node.update as EstreeLikeNode, { ...ctx, isTopLevelStmt: false });
        this.walkEstree(node.body as EstreeLikeNode, { ...ctx, isTopLevelStmt: false });
        ctx.localStack.pop();
        return;
      }

      case 'ForOfStatement':
      case 'ForInStatement': {
        const right = node.right as EstreeLikeNode;
        const left = node.left as EstreeLikeNode;
        this.walkEstree(right, { ...ctx, isTopLevelStmt: false });
        const rightProv = this.evalExpressionProvenance(right, ctx.localStack, ctx.currentBlockScope);
        const elemProv = node.type === 'ForOfStatement' ? stepMemberProv(rightProv, null) : PROV_PRIMITIVE;
        ctx.localStack.push(new Map());
        if (left.type === 'VariableDeclaration') {
          if (left.kind === 'var') {
            ctx.diagIds.push(
              this.addErrorDiag(
                'IUI-E401',
                'syntax',
                spanOf(left),
                '"var" is forbidden in loops; use "const" or "let"',
                'isolate_block',
                ctx.affectedBlock,
              ),
            );
          }
          for (const d of (left.declarations as EstreeLikeNode[]) ?? []) {
            for (const nm of extractPatternNames(d.id as EstreeLikeNode)) {
              ctx.localStack[ctx.localStack.length - 1].set(nm, {
                kind: String(left.kind),
                scopeId: ctx.scopeId,
                blockId: ctx.affectedBlock,
                provenance: elemProv,
              });
            }
          }
        }
        this.walkEstree(node.body as EstreeLikeNode, { ...ctx, isTopLevelStmt: false });
        ctx.localStack.pop();
        return;
      }

      case 'SwitchCase': {
        ctx.localStack.push(new Map());
        this.walkEstree(node.test as EstreeLikeNode, { ...ctx, isTopLevelStmt: false });
        for (const stmt of (node.consequent as EstreeLikeNode[]) ?? []) {
          if (stmt.type === 'VariableDeclaration' && (stmt.kind === 'const' || stmt.kind === 'let')) {
            for (const d of (stmt.declarations as EstreeLikeNode[]) ?? []) {
              for (const nm of extractPatternNames(d.id as EstreeLikeNode)) {
                ctx.localStack[ctx.localStack.length - 1].set(nm, {
                  kind: String(stmt.kind),
                  scopeId: ctx.scopeId,
                  blockId: ctx.affectedBlock,
                });
              }
            }
          }
          this.walkEstree(stmt, { ...ctx, isTopLevelStmt: false });
        }
        ctx.localStack.pop();
        return;
      }

      case 'TryStatement': {
        this.walkEstree(node.block as EstreeLikeNode, { ...ctx, isTopLevelStmt: false });
        const handler = node.handler as EstreeLikeNode | null | undefined;
        if (handler) {
          ctx.localStack.push(new Map());
          if (handler.param) {
            for (const nm of extractPatternNames(handler.param as EstreeLikeNode)) {
              ctx.localStack[ctx.localStack.length - 1].set(nm, {
                kind: 'catch_param',
                scopeId: ctx.scopeId,
                blockId: ctx.affectedBlock,
              });
            }
          }
          this.walkEstree(handler.body as EstreeLikeNode, { ...ctx, isTopLevelStmt: false });
          ctx.localStack.pop();
        }
        if (node.finalizer) {
          this.walkEstree(node.finalizer as EstreeLikeNode, { ...ctx, isTopLevelStmt: false });
        }
        return;
      }

      case 'Identifier': {
        const name = String(node.name);
        ctx.referencedIdentifiers.add(name);
        if (FORBIDDEN_GLOBALS.has(name)) {
          ctx.diagIds.push(
            this.addErrorDiag(
              'IUI-E402',
              'security',
              spanOf(node),
              `Forbidden runtime global or dynamic code primitive "${name}"`,
              'isolate_block',
              ctx.affectedBlock,
            ),
          );
          return;
        }
        if (FORBIDDEN_REFLECTION_GLOBALS.has(name)) {
          ctx.diagIds.push(
            this.addErrorDiag(
              'IUI-E403',
              'security',
              spanOf(node),
              `Forbidden reflection primitive "${name}"`,
              'isolate_block',
              ctx.affectedBlock,
            ),
          );
          return;
        }
        if (name === 'host' || name === 'java') {
          ctx.diagIds.push(
            this.addErrorDiag(
              'IUI-E404',
              'security',
              spanOf(node),
              `Direct host/Java capability access via "${name}" is unauthorized in model code`,
              'isolate_block',
              ctx.affectedBlock,
            ),
          );
          return;
        }
        const resolved = this.lookupSymbol(name, ctx.localStack, ctx.currentBlockScope);
        if (resolved?.info.poisonedByFragmentId) {
          ctx.diagIds.push(
            this.addErrorDiag(
              'IUI-E401',
              'syntax',
              spanOf(node),
              `Identifier "${name}" depends on isolated failed program fragment "${resolved.info.poisonedByFragmentId}"`,
              'isolate_block',
              ctx.affectedBlock,
            ),
          );
          return;
        }
        if (!resolved) {
          const otherBlocks = this.symbolToBlocks.get(name);
          if (otherBlocks && otherBlocks.size > 0) {
            ctx.diagIds.push(
              this.addErrorDiag(
                'IUI-E303',
                'scope',
                spanOf(node),
                `Illegal cross-block reference to "${name}" declared privately in sibling scope (${Array.from(otherBlocks).join(', ')}); use :::js scope="document" for explicit sharing`,
                'isolate_block',
                ctx.affectedBlock,
              ),
            );
          } else {
            ctx.diagIds.push(
              this.addErrorDiag(
                'IUI-E301',
                'scope',
                spanOf(node),
                `Undeclared identifier "${name}"`,
                'isolate_block',
                ctx.affectedBlock,
              ),
            );
          }
        }
        return;
      }

      case 'MemberExpression': {
        const key = getStaticMemberKey(node);
        const objNode = node.object as EstreeLikeNode;
        if (key && FORBIDDEN_PROTOTYPE_KEYS.has(key)) {
          ctx.diagIds.push(
            this.addErrorDiag(
              'IUI-E403',
              'security',
              spanOf(node),
              `Forbidden prototype/constructor property access "${key}"`,
              'isolate_block',
              ctx.affectedBlock,
            ),
          );
        }
        if (objNode.type === 'Identifier' && objNode.name === 'Object' && key && FORBIDDEN_OBJECT_METHODS.has(key)) {
          ctx.diagIds.push(
            this.addErrorDiag(
              'IUI-E403',
              'security',
              spanOf(node),
              `Forbidden reflection/prototype method "Object.${key}"`,
              'isolate_block',
              ctx.affectedBlock,
            ),
          );
        }
        if (ctx.insideDerived && key === 'value') {
          const objProv = this.evalExpressionProvenance(objNode, ctx.localStack, ctx.currentBlockScope);
          for (const a of flattenProv(objProv)) {
            if (a.kind === 'REACTIVE_HANDLE') {
              ctx.derivedDependencies.add(a.signalName);
            }
          }
        }
        this.walkEstree(objNode, { ...ctx, isTopLevelStmt: false });
        if (node.computed) {
          this.walkEstree(node.property as EstreeLikeNode, { ...ctx, isTopLevelStmt: false });
        }
        return;
      }

      case 'AssignmentExpression':
      case 'UpdateExpression': {
        const target = (node.type === 'AssignmentExpression' ? node.left : node.argument) as
          | EstreeLikeNode
          | undefined;
        const seCtx: WalkSideEffectContext =
          ctx.sideEffectContext || (ctx.insideDerived ? 'PURE_DERIVED' : 'FUNCTION_BODY');

        const assignedDirectNames: string[] = [];
        if (target && target.type === 'Identifier') {
          assignedDirectNames.push(String(target.name));
        } else if (target && (target.type === 'ArrayPattern' || target.type === 'ObjectPattern')) {
          extractPatternNames(target, assignedDirectNames);
        }
        for (const nm of assignedDirectNames) {
          const sym = this.lookupSymbol(nm, ctx.localStack, ctx.currentBlockScope);
          if (sym && IMMUTABLE_BINDING_KINDS.has(sym.info.kind)) {
            ctx.diagIds.push(
              this.addErrorDiag(
                'IUI-E401',
                'syntax',
                spanOf(node),
                `Cannot reassign immutable "${sym.info.kind}" binding "${nm}"`,
                'isolate_block',
                ctx.affectedBlock,
              ),
            );
          } else if (node.type === 'AssignmentExpression' && sym && sym.level === 'local' && sym.info.kind === 'let') {
            const rhsP = this.evalExpressionProvenance(
              node.right as EstreeLikeNode,
              ctx.localStack,
              ctx.currentBlockScope,
            );
            sym.info.provenance = joinProvenance(sym.info.provenance, rhsP);
          }
        }

        if (target && target.type === 'MemberExpression') {
          const objProv = this.evalExpressionProvenance(
            target.object as EstreeLikeNode,
            ctx.localStack,
            ctx.currentBlockScope,
          );
          const propKey = getStaticMemberKey(target);
          const w = inspectWriteOnProvenance(objProv, propKey);
          for (const rw of w.reactiveWrites) {
            this.emitReactiveMutationDiag(
              seCtx,
              rw.signalName,
              rw.signalKind,
              `direct write to ${rw.detail}`,
              spanOf(node),
              ctx,
            );
          }
          if (w.writesUnknown && this.isPureContext(seCtx)) {
            if (seCtx === 'PURE_DERIVED') ctx.derivedHasSideEffect = true;
            ctx.diagIds.push(
              this.addErrorDiag(
                'IUI-E305',
                'state',
                spanOf(node),
                `Conservative purity rejection in ${seCtx}: property write on statically unprovable reference`,
                'isolate_block',
                ctx.affectedBlock,
              ),
            );
          }
        }

        this.walkEstree(target, { ...ctx, isTopLevelStmt: false });
        if (node.type === 'AssignmentExpression') {
          this.walkEstree(node.right as EstreeLikeNode, { ...ctx, isTopLevelStmt: false });
        }
        return;
      }

      case 'UnaryExpression': {
        const seCtx: WalkSideEffectContext =
          ctx.sideEffectContext || (ctx.insideDerived ? 'PURE_DERIVED' : 'FUNCTION_BODY');
        const arg = node.argument as EstreeLikeNode | undefined;
        if (node.operator === 'delete' && arg && arg.type === 'MemberExpression') {
          const objProv = this.evalExpressionProvenance(
            arg.object as EstreeLikeNode,
            ctx.localStack,
            ctx.currentBlockScope,
          );
          const propKey = getStaticMemberKey(arg);
          const w = inspectWriteOnProvenance(objProv, propKey);
          for (const rw of w.reactiveWrites) {
            this.emitReactiveMutationDiag(
              seCtx,
              rw.signalName,
              rw.signalKind,
              `delete on ${rw.detail}`,
              spanOf(node),
              ctx,
            );
          }
          if (w.writesUnknown && this.isPureContext(seCtx)) {
            if (seCtx === 'PURE_DERIVED') ctx.derivedHasSideEffect = true;
            ctx.diagIds.push(
              this.addErrorDiag(
                'IUI-E305',
                'state',
                spanOf(node),
                `Conservative purity rejection in ${seCtx}: delete on statically unprovable reference`,
                'isolate_block',
                ctx.affectedBlock,
              ),
            );
          }
        }
        this.walkEstree(arg, { ...ctx, isTopLevelStmt: false });
        return;
      }

      case 'CallExpression':
      case 'NewExpression': {
        const seCtx: WalkSideEffectContext =
          ctx.sideEffectContext || (ctx.insideDerived ? 'PURE_DERIVED' : 'FUNCTION_BODY');
        const callee = node.callee as EstreeLikeNode;
        const args = (node.arguments as EstreeLikeNode[]) ?? [];

        if (callee.type === 'Identifier') {
          const cname = String(callee.name);
          if ((cname === 'state' || cname === 'derived' || cname === 'resource') && !ctx.allowReactiveTopLevelDecl) {
            ctx.diagIds.push(
              this.addErrorDiag(
                'IUI-E304',
                'state',
                spanOf(node),
                `"${cname}()" must only be called as a top-level const initializer in a :::js block`,
                'isolate_block',
                ctx.affectedBlock,
              ),
            );
          }
          if (cname === 'batch' && node.type === 'CallExpression') {
            const bArg = args[0];
            const validBatchFn =
              args.length === 1 &&
              bArg &&
              (bArg.type === 'ArrowFunctionExpression' || bArg.type === 'FunctionExpression') &&
              ((bArg.params as EstreeLikeNode[]) ?? []).length === 0;
            if (!validBatchFn) {
              ctx.diagIds.push(
                this.addErrorDiag(
                  'IUI-E304',
                  'state',
                  spanOf(node),
                  `batch() requires exactly 1 zero-argument function argument (found ${args.length} arg(s))`,
                  'isolate_block',
                  ctx.affectedBlock,
                ),
              );
            }
            if (this.isPureContext(seCtx)) {
              if (seCtx === 'PURE_DERIVED') ctx.derivedHasSideEffect = true;
              ctx.diagIds.push(
                this.addErrorDiag(
                  'IUI-E305',
                  'state',
                  spanOf(node),
                  `Illegal batch() transaction inside ${seCtx}`,
                  'isolate_block',
                  ctx.affectedBlock,
                ),
              );
            } else if (seCtx === 'INITIALIZATION') {
              ctx.diagIds.push(
                this.addErrorDiag(
                  'IUI-E304',
                  'state',
                  spanOf(node),
                  'batch() is disallowed in INITIALIZATION; call batch() inside EVENT_HANDLER callbacks',
                  'isolate_block',
                  ctx.affectedBlock,
                ),
              );
            }
          }
          if (node.type === 'NewExpression' && !['Map', 'Set', 'Date'].includes(cname)) {
            if (FORBIDDEN_GLOBALS.has(cname)) {
              ctx.diagIds.push(
                this.addErrorDiag(
                  'IUI-E402',
                  'security',
                  spanOf(node),
                  `Forbidden constructor "new ${cname}()"`,
                  'isolate_block',
                  ctx.affectedBlock,
                ),
              );
              return;
            }
            if (FORBIDDEN_REFLECTION_GLOBALS.has(cname)) {
              ctx.diagIds.push(
                this.addErrorDiag(
                  'IUI-E403',
                  'security',
                  spanOf(node),
                  `Forbidden reflection constructor "new ${cname}()"`,
                  'isolate_block',
                  ctx.affectedBlock,
                ),
              );
              return;
            }
          }
        }

        if (node.type === 'CallExpression') {
          const checkOutcome = (outcome: CallPurityOutcome | undefined): void => {
            if (!outcome) return;
            if (outcome.kind === 'mutating_method' && outcome.writeInfo) {
              for (const rw of outcome.writeInfo.reactiveWrites) {
                this.emitReactiveMutationDiag(
                  seCtx,
                  rw.signalName,
                  rw.signalKind,
                  `mutating method .${outcome.method ?? 'mutate'}() on ${rw.detail}`,
                  spanOf(node),
                  ctx,
                );
              }
              if (outcome.writeInfo.writesUnknown && this.isPureContext(seCtx)) {
                if (seCtx === 'PURE_DERIVED') ctx.derivedHasSideEffect = true;
                ctx.diagIds.push(
                  this.addErrorDiag(
                    'IUI-E305',
                    'state',
                    spanOf(node),
                    `Conservative purity rejection in ${seCtx}: mutating method ".${outcome.method ?? 'mutate'}()" on statically unprovable reference`,
                    'isolate_block',
                    ctx.affectedBlock,
                  ),
                );
              }
            } else if (outcome.kind === 'static_fn' && outcome.fnId) {
              const rec = this.callGraph.get(outcome.fnId);
              if (rec) {
                if (seCtx === 'PURE_DERIVED') {
                  for (const dep of rec.reactiveReadDeps) ctx.derivedDependencies.add(dep);
                }
                if (rec.mutatedSignals.size > 0) {
                  for (const [sig, info] of rec.mutatedSignals.entries()) {
                    this.emitReactiveMutationDiag(
                      seCtx,
                      sig,
                      info.signalKind,
                      `call chain (${info.chain.join(' -> ')})`,
                      spanOf(node),
                      ctx,
                    );
                  }
                } else if ((rec.mutatesState || rec.callsBatch) && this.isPureContext(seCtx)) {
                  if (seCtx === 'PURE_DERIVED') ctx.derivedHasSideEffect = true;
                  const chainStr = rec.mutationChain ? rec.mutationChain.join(' -> ') : outcome.name ?? 'fn';
                  ctx.diagIds.push(
                    this.addErrorDiag(
                      'IUI-E305',
                      'state',
                      spanOf(node),
                      `Illegal indirect side effect in ${seCtx}: calling "${outcome.name ?? 'fn'}()" via (${chainStr})`,
                      'isolate_block',
                      ctx.affectedBlock,
                    ),
                  );
                } else if (rec.callsBatch && seCtx === 'INITIALIZATION') {
                  ctx.diagIds.push(
                    this.addErrorDiag(
                      'IUI-E304',
                      'state',
                      spanOf(node),
                      `Illegal batch() call via "${outcome.name ?? 'fn'}()" in INITIALIZATION`,
                      'isolate_block',
                      ctx.affectedBlock,
                    ),
                  );
                }
                if (rec.unprovableDynamic && this.isPureContext(seCtx)) {
                  if (seCtx === 'PURE_DERIVED') ctx.derivedHasSideEffect = true;
                  ctx.diagIds.push(
                    this.addErrorDiag(
                      'IUI-E305',
                      'state',
                      spanOf(node),
                      `Conservative purity rejection in ${seCtx}: "${outcome.name ?? 'fn'}()" invokes a statically unprovable dynamic call`,
                      'isolate_block',
                      ctx.affectedBlock,
                    ),
                  );
                }
                for (let j = 0; j < outcome.argProvs.length; j += 1) {
                  const pEff = rec.paramEffects[j];
                  if (!pEff) continue;
                  const argViolations = evaluateArgAgainstParamEffect(
                    outcome.argProvs[j],
                    pEff,
                    outcome.name ?? rec.name,
                    j,
                  );
                  for (const v of argViolations) {
                    if (v.kind === 'reactive_write') {
                      this.emitReactiveMutationDiag(seCtx, v.signalName, v.signalKind, v.chain, spanOf(node), ctx);
                    } else if (v.kind === 'unknown_write' && this.isPureContext(seCtx)) {
                      if (seCtx === 'PURE_DERIVED') ctx.derivedHasSideEffect = true;
                      ctx.diagIds.push(
                        this.addErrorDiag(
                          'IUI-E305',
                          'state',
                          spanOf(node),
                          `Conservative purity rejection in ${seCtx}: "${v.chain}" mutates statically unprovable reference`,
                          'isolate_block',
                          ctx.affectedBlock,
                        ),
                      );
                    }
                  }
                }
              }
            } else if (
              (outcome.kind === 'pure_method' || outcome.kind === 'pure_local_mutation') &&
              outcome.callbackFnIds
            ) {
              for (const cb of outcome.callbackFnIds) {
                const rec = this.callGraph.get(cb.fnId);
                if (!rec) continue;
                for (const [sig, info] of rec.mutatedSignals.entries()) {
                  this.emitReactiveMutationDiag(
                    seCtx,
                    sig,
                    info.signalKind,
                    `callback "${cb.name}" in .${outcome.name ?? outcome.method ?? 'method'}() (${info.chain.join(' -> ')})`,
                    spanOf(node),
                    ctx,
                  );
                }
                if (rec.paramEffects[0]) {
                  const cbViolations = evaluateArgAgainstParamEffect(cb.elemProv, rec.paramEffects[0], cb.name, 0);
                  for (const v of cbViolations) {
                    if (v.kind === 'reactive_write') {
                      this.emitReactiveMutationDiag(
                        seCtx,
                        v.signalName,
                        v.signalKind,
                        `callback in .${outcome.name ?? outcome.method ?? 'method'}(): ${v.chain}`,
                        spanOf(node),
                        ctx,
                      );
                    }
                  }
                }
                if (rec.unprovableDynamic && this.isPureContext(seCtx)) {
                  if (seCtx === 'PURE_DERIVED') ctx.derivedHasSideEffect = true;
                  ctx.diagIds.push(
                    this.addErrorDiag(
                      'IUI-E305',
                      'state',
                      spanOf(node),
                      `Conservative purity rejection in ${seCtx}: callback "${cb.name}" in ".${outcome.name ?? outcome.method ?? 'method'}()" is unprovably pure`,
                      'isolate_block',
                      ctx.affectedBlock,
                    ),
                  );
                }
              }
            } else if (outcome.kind === 'unprovable_dynamic' && this.isPureContext(seCtx)) {
              if (seCtx === 'PURE_DERIVED') ctx.derivedHasSideEffect = true;
              ctx.diagIds.push(
                this.addErrorDiag(
                  'IUI-E305',
                  'state',
                  spanOf(node),
                  `Conservative purity rejection in ${seCtx}: dynamic call "${outcome.name ?? 'dynamic'}" cannot be statically proven pure`,
                  'isolate_block',
                  ctx.affectedBlock,
                ),
              );
            } else if (outcome.kind === 'conditional' && outcome.branches) {
              for (const br of outcome.branches) checkOutcome(br);
            }
          };
          checkOutcome(this.inspectCallPurity(node, ctx.localStack, ctx.currentBlockScope));
        }

        const mKey = callee.type === 'MemberExpression' ? getStaticMemberKey(callee) : null;
        if (
          node.type === 'CallExpression' &&
          callee.type === 'MemberExpression' &&
          mKey &&
          ['map', 'filter', 'forEach', 'find', 'findIndex', 'findLast', 'some', 'every', 'flatMap', 'sort'].includes(
            mKey,
          )
        ) {
          const recvProv = this.evalExpressionProvenance(
            callee.object as EstreeLikeNode,
            ctx.localStack,
            ctx.currentBlockScope,
          );
          const elemProv = stepMemberProv(recvProv, null);
          this.walkEstree(callee, { ...ctx, isTopLevelStmt: false, allowReactiveTopLevelDecl: false });
          for (const arg of args) {
            if (arg.type === 'ArrowFunctionExpression' || arg.type === 'FunctionExpression') {
              const bound = mKey === 'sort' ? [elemProv, elemProv] : [elemProv];
              this.walkEstree(arg, {
                ...ctx,
                isTopLevelStmt: false,
                allowReactiveTopLevelDecl: false,
                boundParamProvs: bound,
              });
            } else {
              this.walkEstree(arg, { ...ctx, isTopLevelStmt: false, allowReactiveTopLevelDecl: false });
            }
          }
          return;
        }

        this.walkEstree(callee, { ...ctx, isTopLevelStmt: false, allowReactiveTopLevelDecl: false });
        for (const arg of args) {
          this.walkEstree(arg, { ...ctx, isTopLevelStmt: false, allowReactiveTopLevelDecl: false });
        }
        return;
      }

      case 'ObjectExpression': {
        for (const prop of (node.properties as EstreeLikeNode[]) ?? []) {
          if (prop.type === 'SpreadElement') {
            this.walkEstree(prop.argument as EstreeLikeNode, { ...ctx, isTopLevelStmt: false });
          } else if (prop.type === 'Property') {
            const keyNode = prop.key as EstreeLikeNode;
            const k =
              !prop.computed && keyNode.type === 'Identifier'
                ? String(keyNode.name)
                : keyNode.type === 'Literal'
                  ? String(keyNode.value)
                  : null;
            if (k === '__proto__') {
              ctx.diagIds.push(
                this.addErrorDiag(
                  'IUI-E403',
                  'security',
                  spanOf(prop),
                  'Object literal key "__proto__" is forbidden',
                  'isolate_block',
                  ctx.affectedBlock,
                ),
              );
            }
            if (prop.computed) {
              this.walkEstree(keyNode, { ...ctx, isTopLevelStmt: false });
            }
            this.walkEstree(prop.value as EstreeLikeNode, { ...ctx, isTopLevelStmt: false });
          }
        }
        return;
      }

      case 'JSXElement': {
        const converted = this.analyzeEmbeddedEstreeJsx(node, ctx);
        ctx.nestedJsxElements.push(converted);
        return;
      }

      case 'JSXFragment': {
        for (const ch of (node.children as EstreeLikeNode[]) ?? []) {
          this.walkEstree(ch, ctx);
        }
        return;
      }

      case 'JSXExpressionContainer': {
        const expr = node.expression as EstreeLikeNode | undefined;
        if (expr && expr.type !== 'JSXEmptyExpression') {
          this.walkEstree(expr, { ...ctx, isTopLevelStmt: false });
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
        for (const [k, v] of Object.entries(node)) {
          if (k === 'type' || k === 'start' || k === 'end' || k === 'loc' || k === 'range') continue;
          if (Array.isArray(v)) {
            for (const item of v) {
              if (item && typeof (item as { type?: unknown }).type === 'string') {
                this.walkEstree(item as EstreeLikeNode, { ...ctx, isTopLevelStmt: false });
              }
            }
          } else if (v && typeof (v as { type?: unknown }).type === 'string') {
            this.walkEstree(v as EstreeLikeNode, { ...ctx, isTopLevelStmt: false });
          }
        }
      }
    }
  }

  private analyzeEmbeddedEstreeJsx(jsxEl: EstreeLikeNode, ctx: WalkContext): JSXElementNode {
    const spanOf = (n: EstreeLikeNode): SourceSpan =>
      this.mapEstreeSpan(n, ctx.utf16ToByte, ctx.offsetDelta);
    const opening = jsxEl.openingElement as EstreeLikeNode;
    const compName = estreeJsxTagName(opening.name as EstreeLikeNode);
    const span = spanOf(jsxEl);
    const elDiagIds: number[] = [];
    const contract = this.registry.byName.get(compName) ?? null;

    if (!contract) {
      elDiagIds.push(
        this.addErrorDiag(
          'IUI-E203',
          'component',
          span,
          `Unknown component <${compName}> inside JSX expression`,
          'isolate_node',
          ctx.affectedBlock,
        ),
      );
    } else if (!contract.enabledInV1) {
      elDiagIds.push(
        this.addErrorDiag(
          'IUI-E404',
          'security',
          span,
          `Component <${compName}> requires unauthorized capability (${contract.capabilityRequirements.join(', ')}) disabled in v1.0`,
          'isolate_block',
          ctx.affectedBlock,
        ),
      );
    }

    const attributes: AttributeNode[] = [];
    const events: EventBindingNode[] = [];
    const seenProps = new Set<string>();
    let localKey: string | null = null;

    for (const attr of (opening.attributes as EstreeLikeNode[]) ?? []) {
      if (attr.type === 'JSXSpreadAttribute') {
        elDiagIds.push(
          this.addErrorDiag(
            'IUI-E204',
            'component',
            spanOf(attr),
            'JSX spread attributes are forbidden in v1.0',
            'drop_prop',
            ctx.affectedBlock,
          ),
        );
        continue;
      }
      const pName = String((attr.name as EstreeLikeNode).name);
      const aSpan = spanOf(attr);
      const attrVal = attr.value as EstreeLikeNode | null | undefined;

      if (seenProps.has(pName)) {
        elDiagIds.push(
          this.addErrorDiag(
            'IUI-E205',
            'component',
            aSpan,
            `Duplicate attribute "${pName}" on <${compName}>`,
            'drop_prop',
            ctx.affectedBlock,
          ),
        );
      }
      seenProps.add(pName);

      if (pName === 'key') {
        if (attrVal && attrVal.type === 'Literal') {
          localKey = String(attrVal.value);
        } else if (attrVal && attrVal.type === 'JSXExpressionContainer') {
          const innerE = attrVal.expression as EstreeLikeNode;
          this.walkEstree(innerE, { ...ctx, isTopLevelStmt: false });
          localKey = `expr:${ctx.sliceRaw.slice(innerE.start + ctx.offsetDelta, innerE.end + ctx.offsetDelta)}`;
        }
        attributes.push({
          type: 'Attribute',
          name: 'key',
          valueKind: attrVal && attrVal.type === 'Literal' ? 'string' : 'expression',
          ...(attrVal && attrVal.type === 'Literal' ? { literalValue: String(attrVal.value) } : {}),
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

      if (this.registry.disallowedUniversalProps.has(pName)) {
        elDiagIds.push(
          this.addErrorDiag(
            'IUI-E204',
            'security',
            aSpan,
            `Disallowed prop "${pName}" on <${compName}>`,
            'drop_prop',
            ctx.affectedBlock,
          ),
        );
        continue;
      }

      if (/^on[A-Z]/.test(pName)) {
        const evDef = contract ? contract.eventsByName.get(pName) : null;
        let handlerKind: 'arrow_function' | 'function_reference' | 'invalid' = 'invalid';
        let execElig: ExecutionEligibility = 'BLOCKED_INVALID';
        const evExprNode =
          attrVal && attrVal.type === 'JSXExpressionContainer'
            ? (attrVal.expression as EstreeLikeNode)
            : null;
        const innerRefs = new Set<string>();
        const innerNestedJsx: JSXElementNode[] = [];
        const innerDiags: number[] = [];

        if (!evDef) {
          innerDiags.push(
            this.addErrorDiag(
              'IUI-E206',
              'component',
              aSpan,
              `Event "${pName}" is not supported on <${compName}>`,
              'disable_event',
              ctx.affectedBlock,
            ),
          );
        } else if (!evExprNode) {
          innerDiags.push(
            this.addErrorDiag(
              'IUI-E206',
              'component',
              aSpan,
              `Event "${pName}" must be bound to a function expression or function identifier`,
              'disable_event',
              ctx.affectedBlock,
            ),
          );
        } else {
          if (evExprNode.type === 'ArrowFunctionExpression' || evExprNode.type === 'FunctionExpression') {
            handlerKind = 'arrow_function';
          } else if (evExprNode.type === 'Identifier') {
            const sym = this.lookupSymbol(String(evExprNode.name), ctx.localStack, ctx.currentBlockScope);
            if (sym && sym.info.kind === 'function') {
              handlerKind = 'function_reference';
            }
          }
          if (handlerKind === 'invalid') {
            innerDiags.push(
              this.addErrorDiag(
                'IUI-E206',
                'component',
                aSpan,
                `Event "${pName}" expression must be a function, not "${evExprNode.type}"`,
                'disable_event',
                ctx.affectedBlock,
              ),
            );
          }
          this.walkEstree(evExprNode, {
            ...ctx,
            diagIds: innerDiags,
            referencedIdentifiers: innerRefs,
            nestedJsxElements: innerNestedJsx,
            isTopLevelStmt: false,
            sideEffectContext: 'EVENT_HANDLER',
          });
          if (innerDiags.length === 0) execElig = 'ELIGIBLE';
        }
        elDiagIds.push(...innerDiags);
        events.push({
          type: 'EventBinding',
          eventName: pName,
          handlerKind,
          expression: {
            type: 'Expression',
            raw: evExprNode
              ? ctx.sliceRaw.slice(evExprNode.start + ctx.offsetDelta, evExprNode.end + ctx.offsetDelta)
              : '',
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

      const propDef = contract ? contract.propsByName.get(pName) ?? null : null;
      const attrDiags: number[] = [];
      if (contract && !propDef) {
        attrDiags.push(
          this.addErrorDiag(
            'IUI-E204',
            'component',
            aSpan,
            `Unknown prop "${pName}" on <${compName}>`,
            'drop_prop',
            ctx.affectedBlock,
          ),
        );
      }

      if (attrVal && attrVal.type === 'JSXExpressionContainer') {
        this.walkEstree(attrVal.expression as EstreeLikeNode, {
          ...ctx,
          diagIds: attrDiags,
          isTopLevelStmt: false,
          sideEffectContext: 'PURE_PROP',
        });
      }

      let staticTypeStatus: StaticTypeStatus = 'NOT_APPLICABLE';
      if (propDef) {
        let inferred: InferredStaticType | null = null;
        if (!attrVal) {
          inferred = { kind: 'boolean', literalValue: true };
        } else if (attrVal.type === 'Literal') {
          inferred = { kind: 'string', literalValue: String(attrVal.value) };
        } else if (attrVal.type === 'JSXExpressionContainer') {
          inferred = inferStaticExprType(attrVal.expression as EstreeLikeNode, (nm) =>
            this.lookupSymbol(nm, ctx.localStack, ctx.currentBlockScope),
          );
        }
        const typeRes = validatePropStaticType(propDef, contract, inferred);
        staticTypeStatus = typeRes.status;
        if (typeRes.status === 'STATIC_INVALID') {
          const code = typeRes.code ?? 'IUI-E204';
          attrDiags.push(
            this.addErrorDiag(
              code,
              code === 'IUI-E304' ? 'state' : code === 'IUI-E406' ? 'resource' : 'component',
              aSpan,
              `${typeRes.reason ?? 'Static type mismatch'} on <${compName}>`,
              'drop_prop',
              ctx.affectedBlock,
            ),
          );
        }
      }

      const attrHasErr = this.hasErrorDiag(attrDiags);
      elDiagIds.push(...attrDiags);
      attributes.push({
        type: 'Attribute',
        name: pName,
        valueKind: !attrVal ? 'boolean_shorthand' : attrVal.type === 'Literal' ? 'string' : 'expression',
        ...(attrVal && attrVal.type === 'Literal' ? { literalValue: String(attrVal.value) } : {}),
        ...(!attrVal ? { literalValue: true } : {}),
        staticTypeStatus,
        sourceSpan: aSpan,
        completionStatus: attrHasErr ? 'REJECTED' : 'COMMITTED',
        executionEligibility: attrHasErr
          ? 'BLOCKED_INVALID'
          : attrVal && attrVal.type === 'JSXExpressionContainer'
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
          elDiagIds.push(
            this.addErrorDiag(
              'IUI-E204',
              'component',
              span,
              `Missing required prop "${reqProp}" on <${compName}>`,
              'isolate_node',
              ctx.affectedBlock,
            ),
          );
        }
      }
    }

    const childNodes: JSXElementNode[] = [];
    for (const ch of (jsxEl.children as EstreeLikeNode[]) ?? []) {
      if (ch.type === 'JSXElement') {
        const sub = this.analyzeEmbeddedEstreeJsx(ch, {
          ...ctx,
          parentScopePath: `${ctx.parentScopePath}/${compName}:${localKey ?? '0'}`,
        });
        childNodes.push(sub);
      } else if (ch.type === 'JSXFragment') {
        this.walkEstree(ch, {
          ...ctx,
          parentScopePath: `${ctx.parentScopePath}/${compName}:${localKey ?? '0'}`,
          isTopLevelStmt: false,
        });
      } else if (
        ch.type === 'JSXExpressionContainer' &&
        (ch.expression as EstreeLikeNode).type !== 'JSXEmptyExpression'
      ) {
        this.walkEstree(ch.expression as EstreeLikeNode, { ...ctx, isTopLevelStmt: false });
      }
    }

    ctx.diagIds.push(...elDiagIds);
    return {
      type: 'JSXElement',
      componentName: compName,
      selfClosing: Boolean(opening.selfClosing),
      syntheticAutoClosed: false,
      sourceSpan: span,
      completionStatus: elDiagIds.length === 0 ? 'COMMITTED' : 'REJECTED',
      executionEligibility: elDiagIds.length === 0 ? 'ELIGIBLE' : 'BLOCKED_INVALID',
      synthetic: false,
      scope: { scopeKind: 'jsx_local', scopeId: ctx.scopeId, parentScopeId: ctx.parentScopeId },
      identity: {
        nodeId: `${ctx.parentScopePath}/${compName}:${localKey ?? '0'}`,
        blockId: ctx.affectedBlock,
        parentScopePath: ctx.parentScopePath,
        localKey,
        componentType: compName,
        stateDeclarationId: null,
      },
      diagnosticRefs: elDiagIds,
      attributes,
      events,
      children: childNodes,
    };
  }

  private checkDerivedCycles(
    derivedDepsMap: ReadonlyMap<string, readonly string[]>,
    scopeId: string,
    affectedBlock: string,
    blockSpan: SourceSpan,
    diagIds: number[],
  ): void {
    const visited = new Set<string>();
    const visiting = new Set<string>();

    const dfs = (sym: string): boolean => {
      this.work.dependencyStepsVisited += 1;
      if (visiting.has(sym)) return true;
      if (visited.has(sym)) return false;
      visiting.add(sym);
      const deps = derivedDepsMap.get(sym) ?? [];
      for (const dep of deps) {
        if (derivedDepsMap.has(dep) && dfs(dep)) return true;
      }
      visiting.delete(sym);
      visited.add(sym);
      return false;
    };

    for (const sym of derivedDepsMap.keys()) {
      if (dfs(sym)) {
        diagIds.push(
          this.addErrorDiag(
            'IUI-E306',
            'state',
            blockSpan,
            `Circular derived() dependency cycle involving "${sym}" in scope "${scopeId}"`,
            'isolate_block',
            affectedBlock,
          ),
        );
        return;
      }
    }
  }

  /**
   * Analyzes a single newly-closed `:::js ... :::` block ONCE upon closure.
   */
  analyzeClosedJsBlock(rawJs: RawClosedJsBlockInput): AnalyzedJsBlockOutcome {
    const tSem0 = performance.now();
    const diagIds = [...rawJs.lexerDiagIds];
    const { scopeId, parentScopeId, targetBlock } =
      rawJs.preResolvedScope ??
      this.resolveScopeForJsBlock(rawJs.blockScopeMode, rawJs.explicitBlockName);
    const affectedBlock = scopeId;
    const nodeId = `${scopeId}/js:${rawJs.topIndex}`;
    const targetMap = rawJs.blockScopeMode === 'document' ? this.documentSymbols : targetBlock!.symbols;
    const derivedDepsMap =
      rawJs.blockScopeMode === 'document' ? this.docDerivedDeps : targetBlock!.derivedDeps;

    for (const dId of diagIds) {
      const d = this.diagSink.get(dId);
      if (d && d.affectedBlock === null) d.affectedBlock = affectedBlock;
    }

    const utf16ToByte = this.decoder.buildUtf16ToByteMap(rawJs.bodyStartIdx, rawJs.bodyEndIdx);
    this.recordParsedByteInterval(
      this.decoder.startByteOf(rawJs.bodyStartIdx),
      this.decoder.endByteOf(rawJs.bodyEndIdx),
    );

    let estree: EstreeLikeNode | null = null;
    const tParse0 = performance.now();
    try {
      estree = JsJsxParser.parse(rawJs.rawCode, {
        ecmaVersion: 2022,
        sourceType: 'script',
        ranges: true,
      }) as unknown as EstreeLikeNode;
    } catch (err) {
      const e = err as { pos?: number; message?: string };
      const errPos = typeof e.pos === 'number' ? Math.min(e.pos, utf16ToByte.length - 1) : 0;
      const errByte = utf16ToByte[errPos] ?? rawJs.sourceSpan.startByte;
      const isDupDecl = /Identifier ['"][^'"]+['"] has already been declared/i.test(e.message ?? '');
      diagIds.push(
        this.addErrorDiag(
          isDupDecl ? 'IUI-E302' : 'IUI-E401',
          isDupDecl ? 'scope' : 'syntax',
          this.decoder.spanFromBytes(errByte, Math.min(rawJs.sourceSpan.endByte, errByte + 1)),
          isDupDecl ? `Duplicate declaration: ${e.message ?? ''}` : `JavaScript syntax error: ${e.message ?? ''}`,
          'isolate_block',
          affectedBlock,
        ),
      );
    }
    const parseElapsed = performance.now() - tParse0;
    this.work.estreeParseMs += parseElapsed;

    const declarations: string[] = [];
    const stateDeclarations: StateDeclarationNode[] = [];
    const derivedDeclarations: DerivedDeclarationNode[] = [];
    const resourceReferences: ResourceReferenceNode[] = [];
    const helperFunctions: string[] = [];
    const newResourcePrefetches: ResourcePrefetchEntry[] = [];

    if (estree) {
      const pendingDerivedChecks: Array<{
        name: string;
        stmt: EstreeLikeNode;
        init: EstreeLikeNode;
        dSpan: SourceSpan;
      }> = [];
      const topLevelFnNodes: Array<{ rec: FunctionGraphRecord; node: EstreeLikeNode }> = [];
      const createdFnIdsInBlock: string[] = [];
      const pendingConstAliases: Array<{ aliasName: string; targetName: string }> = [];
      const pendingTopVarInits: Array<{ name: string; init: EstreeLikeNode }> = [];

      for (const stmt of (estree.body as EstreeLikeNode[]) ?? []) {
        if (stmt.type === 'FunctionDeclaration' && stmt.id) {
          const fnName = String((stmt.id as EstreeLikeNode).name);
          const span = this.mapEstreeSpan(stmt, utf16ToByte, 0);
          const fnRec = this.callGraph.createRecord(
            fnName,
            scopeId,
            ((stmt.params as EstreeLikeNode[]) ?? []).length,
          );
          createdFnIdsInBlock.push(fnRec.fnId);
          this.registerSymbol(targetMap, scopeId, fnName, 'function', span, diagIds, affectedBlock, {
            fnId: fnRec.fnId,
          });
          declarations.push(fnName);
          helperFunctions.push(fnName);
          topLevelFnNodes.push({ rec: fnRec, node: stmt });
        } else if (stmt.type === 'VariableDeclaration') {
          const vkind = String(stmt.kind);
          if (vkind === 'var') {
            diagIds.push(
              this.addErrorDiag(
                'IUI-E401',
                'syntax',
                this.mapEstreeSpan(stmt, utf16ToByte, 0),
                '"var" declaration is forbidden; use "const" or "let"',
                'isolate_block',
                affectedBlock,
              ),
            );
          }
          for (const decl of (stmt.declarations as EstreeLikeNode[]) ?? []) {
            const dSpan = this.mapEstreeSpan(decl, utf16ToByte, 0);
            const dId = decl.id as EstreeLikeNode;
            const init = decl.init as EstreeLikeNode | null | undefined;
            const calleeName =
              init && init.type === 'CallExpression' && (init.callee as EstreeLikeNode).type === 'Identifier'
                ? String((init.callee as EstreeLikeNode).name)
                : null;

            if (dId.type === 'Identifier' && calleeName === 'state' && init) {
              const name = String(dId.name);
              const stateDeclId = `state::${scopeId}::${name}`;
              const args = (init.arguments as EstreeLikeNode[]) ?? [];
              const arg0 = args[0];
              const initStaticType = arg0
                ? inferStaticExprType(arg0, (nm) => this.lookupSymbol(nm, [], targetBlock))
                : ({ kind: 'unknown' } as const);
              this.registerSymbol(targetMap, scopeId, name, 'state', dSpan, diagIds, affectedBlock, {
                initStaticType,
                declarationId: stateDeclId,
              });
              declarations.push(name);
              if (targetBlock) {
                targetBlock.stateCount += 1;
                if (targetBlock.stateCount > this.limits.maxStateDeclarationsPerBlock) {
                  diagIds.push(
                    this.addErrorDiag(
                      'IUI-E503',
                      'limits',
                      dSpan,
                      `State declaration count exceeded maxStateDeclarationsPerBlock (${this.limits.maxStateDeclarationsPerBlock})`,
                      'isolate_block',
                      affectedBlock,
                    ),
                  );
                }
              }
              const sDiags: number[] = [];
              if (vkind !== 'const') {
                sDiags.push(
                  this.addErrorDiag(
                    'IUI-E304',
                    'state',
                    dSpan,
                    `state() handle "${name}" must be declared with "const", not "${vkind}"`,
                    'isolate_block',
                    affectedBlock,
                  ),
                );
              }
              const hasSpreadArg = args.some((a) => a.type === 'SpreadElement');
              if (args.length !== 1 || hasSpreadArg) {
                sDiags.push(
                  this.addErrorDiag(
                    'IUI-E304',
                    'state',
                    dSpan,
                    `state("${name}") expects exactly 1 initializer argument (found ${args.length}${hasSpreadArg ? ' with spread' : ''})`,
                    'isolate_block',
                    affectedBlock,
                  ),
                );
              }
              const serializable = Boolean(arg0 && !hasSpreadArg && isSerializableInit(arg0));
              if (args.length === 1 && !hasSpreadArg && !serializable) {
                sDiags.push(
                  this.addErrorDiag(
                    'IUI-E304',
                    'state',
                    dSpan,
                    `state("${name}") initializer must be a JSON-serializable value (not a function/closure)`,
                    'isolate_block',
                    affectedBlock,
                  ),
                );
              }
              diagIds.push(...sDiags);
              stateDeclarations.push({
                type: 'StateDeclaration',
                name,
                sourceSpan: dSpan,
                completionStatus: sDiags.length === 0 ? 'COMMITTED' : 'REJECTED',
                executionEligibility: sDiags.length === 0 ? 'ELIGIBLE' : 'BLOCKED_INVALID',
                synthetic: false,
                scope: {
                  scopeKind: rawJs.blockScopeMode === 'document' ? 'document' : 'block',
                  scopeId,
                  parentScopeId,
                },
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
            } else if (dId.type === 'Identifier' && calleeName === 'derived' && init) {
              const name = String(dId.name);
              this.registerSymbol(targetMap, scopeId, name, 'derived', dSpan, diagIds, affectedBlock, {
                declarationId: `derived::${scopeId}::${name}`,
              });
              declarations.push(name);
              pendingDerivedChecks.push({ name, stmt, init, dSpan });
            } else if (dId.type === 'Identifier' && calleeName === 'resource' && init) {
              const name = String(dId.name);
              const declId = `resource::${scopeId}::${name}`;
              this.registerSymbol(targetMap, scopeId, name, 'resource', dSpan, diagIds, affectedBlock, {
                declarationId: declId,
              });
              declarations.push(name);
              const rDiags: number[] = [];
              if (vkind !== 'const') {
                rDiags.push(
                  this.addErrorDiag(
                    'IUI-E406',
                    'resource',
                    dSpan,
                    `resource("${name}") handle must be declared with "const", not "${vkind}"`,
                    'isolate_block',
                    affectedBlock,
                  ),
                );
              }
              const args = (init.arguments as EstreeLikeNode[]) ?? [];
              const hasSpread = args.some((a) => a.type === 'SpreadElement');
              if (args.length < 1 || args.length > 2 || hasSpread) {
                rDiags.push(
                  this.addErrorDiag(
                    'IUI-E406',
                    'resource',
                    dSpan,
                    `resource("${name}") expects 1 or 2 arguments (found ${args.length})`,
                    'isolate_block',
                    affectedBlock,
                  ),
                );
              }
              const arg0 = args[0];
              const arg1 = args[1];
              const kindStr =
                arg0 && arg0.type === 'Literal' && typeof arg0.value === 'string' ? arg0.value : null;
              if (!kindStr || !ALLOWED_RESOURCE_KINDS.has(kindStr as ResourceKind)) {
                rDiags.push(
                  this.addErrorDiag(
                    'IUI-E406',
                    'resource',
                    dSpan,
                    `Invalid resource kind "${kindStr ?? 'non-literal'}" (allowed: ${Array.from(ALLOWED_RESOURCE_KINDS).join(', ')})`,
                    'isolate_block',
                    affectedBlock,
                  ),
                );
              }
              let paramsObj: Record<string, unknown> = {};
              if (arg1) {
                const evalRes = evalStaticJsonNode(arg1);
                if (
                  !evalRes.ok ||
                  typeof evalRes.value !== 'object' ||
                  Array.isArray(evalRes.value) ||
                  evalRes.value === null
                ) {
                  rDiags.push(
                    this.addErrorDiag(
                      'IUI-E406',
                      'resource',
                      dSpan,
                      `resource("${name}") params must be a static object literal`,
                      'isolate_block',
                      affectedBlock,
                    ),
                  );
                } else if (hasForbiddenExternalUrl(evalRes.value)) {
                  rDiags.push(
                    this.addErrorDiag(
                      'IUI-E406',
                      'security',
                      dSpan,
                      `resource("${name}") forbids arbitrary external URLs; use authoritative SKU/snapshot identifiers only`,
                      'isolate_block',
                      affectedBlock,
                    ),
                  );
                } else {
                  paramsObj = evalRes.value as Record<string, unknown>;
                }
              }
              diagIds.push(...rDiags);
              const validKind: ResourceKind =
                kindStr && ALLOWED_RESOURCE_KINDS.has(kindStr as ResourceKind)
                  ? (kindStr as ResourceKind)
                  : 'catalog.sku';
              const resNode: ResourceReferenceNode = {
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
                scope: {
                  scopeKind: rawJs.blockScopeMode === 'document' ? 'document' : 'block',
                  scopeId,
                  parentScopeId,
                },
                identity: {
                  nodeId: `${scopeId}/resource:${name}`,
                  blockId: affectedBlock,
                  parentScopePath: scopeId,
                  localKey: name,
                  componentType: null,
                  stateDeclarationId: declId,
                },
                diagnosticRefs: rDiags,
              };
              resourceReferences.push(resNode);
              if (rDiags.length === 0) {
                const entry: ResourcePrefetchEntry = {
                  declarationId: declId,
                  resourceKind: validKind,
                  params: paramsObj,
                  blockId: affectedBlock,
                  readyForPrefetch: true,
                };
                this.resourcePrefetchPlan.push(entry);
                newResourcePrefetches.push(entry);
              }
            } else if (
              dId.type === 'Identifier' &&
              init &&
              (init.type === 'ArrowFunctionExpression' || init.type === 'FunctionExpression')
            ) {
              const fnName = String(dId.name);
              if (vkind === 'const') {
                const fnRec = this.callGraph.createRecord(
                  fnName,
                  scopeId,
                  ((init.params as EstreeLikeNode[]) ?? []).length,
                );
                createdFnIdsInBlock.push(fnRec.fnId);
                this.registerSymbol(targetMap, scopeId, fnName, 'function', dSpan, diagIds, affectedBlock, {
                  fnId: fnRec.fnId,
                });
                declarations.push(fnName);
                helperFunctions.push(fnName);
                topLevelFnNodes.push({ rec: fnRec, node: init });
              } else {
                this.registerSymbol(targetMap, scopeId, fnName, vkind, dSpan, diagIds, affectedBlock);
                declarations.push(fnName);
              }
            } else {
              const initStaticType =
                dId.type === 'Identifier' && vkind === 'const' && init
                  ? inferStaticExprType(init, (nm) => this.lookupSymbol(nm, [], targetBlock))
                  : null;
              const initProv =
                dId.type === 'Identifier' && init
                  ? this.evalExpressionProvenance(init, [], targetBlock)
                  : PROV_PRIMITIVE;
              for (const nm of extractPatternNames(dId)) {
                this.registerSymbol(
                  targetMap,
                  scopeId,
                  nm,
                  vkind,
                  dSpan,
                  diagIds,
                  affectedBlock,
                  dId.type === 'Identifier'
                    ? { ...(initStaticType ? { initStaticType } : {}), provenance: initProv }
                    : { provenance: stepMemberProv(initProv, null) },
                );
                declarations.push(nm);
              }
              if (dId.type === 'Identifier' && init) {
                pendingTopVarInits.push({ name: String(dId.name), init });
              }
              if (dId.type === 'Identifier' && vkind === 'const' && init && init.type === 'Identifier') {
                pendingConstAliases.push({ aliasName: String(dId.name), targetName: String(init.name) });
              }
            }
          }
        }
      }

      for (const al of pendingConstAliases) {
        const tgt = this.lookupSymbol(al.targetName, [], targetBlock);
        const cur = targetMap.get(al.aliasName);
        if (cur && tgt?.info.fnId) cur.fnId = tgt.info.fnId;
        if (cur && tgt) {
          cur.provenance = this.evalExpressionProvenance(
            { type: 'Identifier', name: al.targetName, start: 0, end: 0 },
            [],
            targetBlock,
          );
        }
      }

      for (const fnItem of topLevelFnNodes) {
        this.analyzeFunctionBodyForGraph(fnItem.rec, fnItem.node, [], targetBlock, createdFnIdsInBlock);
      }
      const tDep0 = performance.now();
      this.work.dependencyStepsVisited += this.callGraph.propagateFixedPoint(createdFnIdsInBlock);
      this.work.dependencyGraphMs += performance.now() - tDep0;

      for (const tv of pendingTopVarInits) {
        const cur = targetMap.get(tv.name);
        if (cur) {
          cur.provenance = this.evalExpressionProvenance(tv.init, [], targetBlock);
          if (tv.init.type === 'CallExpression' && (tv.init.callee as EstreeLikeNode).type === 'Identifier') {
            const calleeSym = this.lookupSymbol(
              String((tv.init.callee as EstreeLikeNode).name),
              [],
              targetBlock,
            );
            const calleeRec = calleeSym?.info.fnId ? this.callGraph.get(calleeSym.info.fnId) : null;
            if (calleeRec?.returnedFnId) {
              cur.fnId = calleeRec.returnedFnId;
            }
          }
        }
      }

      if (
        topLevelFnNodes.some(
          (f) =>
            f.rec.returnProv.kind !== 'LOCAL_PRIMITIVE' &&
            f.rec.returnProv.kind !== 'FRESH_LOCAL_VALUE',
        )
      ) {
        for (const fnItem of topLevelFnNodes) {
          this.analyzeFunctionBodyForGraph(fnItem.rec, fnItem.node, [], targetBlock, createdFnIdsInBlock);
        }
        const tDep1 = performance.now();
        this.work.dependencyStepsVisited += this.callGraph.propagateFixedPoint(createdFnIdsInBlock);
        this.work.dependencyGraphMs += performance.now() - tDep1;
      }

      for (const item of pendingDerivedChecks) {
        const { name, stmt, init, dSpan } = item;
        const args = (init.arguments as EstreeLikeNode[]) ?? [];
        const fnArg = args[0];
        const dDiags: number[] = [];
        const deps = new Set<string>();
        let pure = true;
        if (stmt.kind !== 'const') {
          pure = false;
          dDiags.push(
            this.addErrorDiag(
              'IUI-E304',
              'state',
              dSpan,
              `derived("${name}") must be declared with "const", not "${String(stmt.kind)}"`,
              'isolate_block',
              affectedBlock,
            ),
          );
        }
        const hasSpread = args.some((a) => a.type === 'SpreadElement');
        if (args.length !== 1 || hasSpread) {
          pure = false;
          dDiags.push(
            this.addErrorDiag(
              'IUI-E304',
              'state',
              dSpan,
              `derived("${name}") expects exactly 1 zero-argument function (found ${args.length} argument(s))`,
              'isolate_block',
              affectedBlock,
            ),
          );
        } else if (!fnArg || (fnArg.type !== 'ArrowFunctionExpression' && fnArg.type !== 'FunctionExpression')) {
          pure = false;
          dDiags.push(
            this.addErrorDiag(
              'IUI-E304',
              'state',
              dSpan,
              `derived("${name}") requires a zero-argument pure function`,
              'isolate_block',
              affectedBlock,
            ),
          );
        } else if (((fnArg.params as EstreeLikeNode[]) ?? []).length !== 0) {
          pure = false;
          dDiags.push(
            this.addErrorDiag(
              'IUI-E304',
              'state',
              dSpan,
              `derived("${name}") callback must accept 0 parameters per EBNF ArrowOrFnZeroArg (found ${((fnArg.params as EstreeLikeNode[]) ?? []).length} parameter(s))`,
              'isolate_block',
              affectedBlock,
            ),
          );
        } else {
          const walkCtx: WalkContext = {
            utf16ToByte,
            offsetDelta: 0,
            sliceRaw: rawJs.rawCode,
            localStack: [],
            currentBlockScope: targetBlock,
            scopeId,
            parentScopeId,
            parentScopePath: scopeId,
            affectedBlock,
            diagIds: dDiags,
            referencedIdentifiers: new Set(),
            nestedJsxElements: [],
            insideDerived: true,
            sideEffectContext: 'PURE_DERIVED',
            derivedDependencies: deps,
            derivedHasSideEffect: false,
            insideFunctionDepth: 0,
            allowReactiveTopLevelDecl: false,
          };
          this.walkEstree(fnArg, walkCtx);
          if (walkCtx.derivedHasSideEffect) pure = false;
        }
        derivedDepsMap.set(name, Array.from(deps));
        diagIds.push(...dDiags);
        derivedDeclarations.push({
          type: 'DerivedDeclaration',
          name,
          sourceSpan: dSpan,
          completionStatus: dDiags.length === 0 ? 'COMMITTED' : 'REJECTED',
          executionEligibility: dDiags.length === 0 ? 'ELIGIBLE' : 'BLOCKED_INVALID',
          synthetic: false,
          scope: {
            scopeKind: rawJs.blockScopeMode === 'document' ? 'document' : 'block',
            scopeId,
            parentScopeId,
          },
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

      if (pendingDerivedChecks.length > 0) {
        const tCycle = performance.now();
        this.checkDerivedCycles(derivedDepsMap, scopeId, affectedBlock, rawJs.sourceSpan, diagIds);
        this.work.dependencyGraphMs += performance.now() - tCycle;
      }

      for (const stmt of (estree.body as EstreeLikeNode[]) ?? []) {
        if (stmt.type === 'VariableDeclaration') {
          for (const decl of (stmt.declarations as EstreeLikeNode[]) ?? []) {
            const dId = decl.id as EstreeLikeNode;
            const init = decl.init as EstreeLikeNode | null | undefined;
            const calleeName =
              init && init.type === 'CallExpression' && (init.callee as EstreeLikeNode).type === 'Identifier'
                ? String((init.callee as EstreeLikeNode).name)
                : null;
            if (dId.type === 'Identifier' && (calleeName === 'derived' || calleeName === 'resource')) {
              continue;
            }
            if (dId.type === 'Identifier' && calleeName === 'state' && init) {
              const arg0 = ((init.arguments as EstreeLikeNode[]) ?? [])[0];
              if (arg0) {
                this.walkEstree(arg0, {
                  utf16ToByte,
                  offsetDelta: 0,
                  sliceRaw: rawJs.rawCode,
                  localStack: [],
                  currentBlockScope: targetBlock,
                  scopeId,
                  parentScopeId,
                  parentScopePath: scopeId,
                  affectedBlock,
                  diagIds,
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
              const isFnInit =
                init.type === 'ArrowFunctionExpression' || init.type === 'FunctionExpression';
              this.walkEstree(init, {
                utf16ToByte,
                offsetDelta: 0,
                sliceRaw: rawJs.rawCode,
                localStack: [],
                currentBlockScope: targetBlock,
                scopeId,
                parentScopeId,
                parentScopePath: scopeId,
                affectedBlock,
                diagIds,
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
        const stmtCtx: WalkSideEffectContext =
          stmt.type === 'FunctionDeclaration' ? 'FUNCTION_BODY' : 'INITIALIZATION';
        this.walkEstree(stmt, {
          utf16ToByte,
          offsetDelta: 0,
          sliceRaw: rawJs.rawCode,
          localStack: [],
          currentBlockScope: targetBlock,
          scopeId,
          parentScopeId,
          parentScopePath: scopeId,
          affectedBlock,
          diagIds,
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

    const hasErrors = this.hasErrorDiag(diagIds);
    this.work.staticSemanticsMs += Math.max(0, performance.now() - tSem0 - parseElapsed);

    // If the entire JS block failed validation, revoke any resourcePrefetch emitted by this invalid block
    if (hasErrors && newResourcePrefetches.length > 0) {
      for (let k = 0; k < newResourcePrefetches.length; k += 1) {
        this.resourcePrefetchPlan.pop();
      }
      newResourcePrefetches.length = 0;
    }

    const astNode: JavaScriptBlockNode = {
      type: 'JavaScriptBlock',
      sourceSpan: rawJs.sourceSpan,
      completionStatus: hasErrors ? 'REJECTED' : 'COMMITTED',
      executionEligibility: hasErrors ? 'BLOCKED_INVALID' : 'ELIGIBLE',
      synthetic: false,
      scope: {
        scopeKind: rawJs.blockScopeMode === 'document' ? 'document' : 'block',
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
      diagnosticRefs: diagIds,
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

    return {
      astNode,
      diagIds,
      estree: hasErrors ? null : estree,
      newResourcePrefetches,
      scopeRecord: targetBlock,
    };
  }

  /**
   * Analyzes a single closed JSX `{expression}` ONCE upon its closing `}`.
   */
  analyzeClosedJsxExpression(
    rawExpr: string,
    exprStartIdx: number,
    exprEndIdx: number,
    exprSpan: SourceSpan,
    blockScope: BlockScopeRecord,
    parentScopePath: string,
    nodeId: string,
    exprContext: EvaluationContext,
  ): AnalyzedExpressionOutcome {
    const tSem0 = performance.now();
    const isEventContext = exprContext === 'EVENT_HANDLER';
    const diagIds: number[] = [];
    const referencedIdentifiers = new Set<string>();
    const nestedJsxElements: JSXElementNode[] = [];
    const scopeId = blockScope.blockId;
    const wrapped = `(${rawExpr})`;
    const utf16ToByte = this.decoder.buildUtf16ToByteMap(exprStartIdx, exprEndIdx);
    this.recordParsedByteInterval(
      this.decoder.startByteOf(exprStartIdx),
      this.decoder.endByteOf(exprEndIdx),
    );

    let estree: EstreeLikeNode | null = null;
    const tParse0 = performance.now();
    try {
      const prog = JsJsxParser.parse(wrapped, {
        ecmaVersion: 2022,
        sourceType: 'script',
        ranges: true,
      }) as unknown as { body: Array<{ expression?: EstreeLikeNode }> };
      estree = prog.body[0]?.expression ?? null;
    } catch (err) {
      const e = err as { pos?: number; message?: string };
      const pos = typeof e.pos === 'number' ? Math.max(0, Math.min(utf16ToByte.length - 1, e.pos - 1)) : 0;
      const errByte = utf16ToByte[pos] ?? exprSpan.startByte;
      diagIds.push(
        this.addErrorDiag(
          'IUI-E401',
          'syntax',
          this.decoder.spanFromBytes(errByte, Math.min(exprSpan.endByte, errByte + 1)),
          `Invalid JavaScript expression inside JSX: ${e.message ?? ''}`,
          isEventContext ? 'disable_event' : 'isolate_node',
          scopeId,
        ),
      );
    }
    const parseElapsed = performance.now() - tParse0;
    this.work.estreeParseMs += parseElapsed;

    let estreeKind = 'Invalid';
    if (estree) {
      estreeKind = estree.type;
      this.walkEstree(estree, {
        utf16ToByte,
        offsetDelta: -1,
        sliceRaw: rawExpr,
        localStack: [],
        currentBlockScope: blockScope,
        scopeId,
        parentScopeId: 'doc',
        parentScopePath,
        affectedBlock: scopeId,
        diagIds,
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

    const hasErr = this.hasErrorDiag(diagIds);
    this.work.staticSemanticsMs += Math.max(0, performance.now() - tSem0 - parseElapsed);

    const exprNode: ExpressionNode = {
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
      diagnosticRefs: diagIds,
    };

    return {
      exprNode,
      estree,
      diagIds,
      containsJsx: nestedJsxElements.length > 0,
    };
  }

  validateComponentHead(
    compName: string,
    span: SourceSpan,
    scopeId: string,
    parentContract: ComponentContract | null,
    diagIds: number[],
  ): ComponentContract | null {
    const contract = this.registry.byName.get(compName) ?? null;
    if (!contract) {
      diagIds.push(
        this.addErrorDiag(
          'IUI-E203',
          'component',
          span,
          `Unknown component <${compName}> not registered in IUI Component Contract v1.0`,
          'isolate_node',
          scopeId,
        ),
      );
    } else if (!contract.enabledInV1) {
      diagIds.push(
        this.addErrorDiag(
          'IUI-E404',
          'security',
          span,
          `Component <${compName}> requires capability "${contract.capabilityRequirements.join(', ')}" disabled in Phase 01 / v1.0`,
          'isolate_block',
          scopeId,
        ),
      );
    }
    if (parentContract && parentContract.childrenPolicy === 'svg_children_only' && !SVG_COMPONENTS.has(compName)) {
      diagIds.push(
        this.addErrorDiag(
          'IUI-E203',
          'component',
          span,
          `<${compName}> is not allowed as a child of SVG container <${parentContract.name}>`,
          'isolate_node',
          scopeId,
        ),
      );
    }
    return contract;
  }

  revokeResourcePrefetches(entries: readonly ResourcePrefetchEntry[]): void {
    if (entries.length === 0) return;
    const revokeIds = new Set(entries.map((e) => e.declarationId));
    for (let i = this.resourcePrefetchPlan.length - 1; i >= 0; i -= 1) {
      if (revokeIds.has(this.resourcePrefetchPlan[i].declarationId)) {
        this.resourcePrefetchPlan.splice(i, 1);
      }
    }
  }

  poisonDeclarationsFromFailedFragment(
    scopeId: string,
    blockScope: BlockScopeRecord | null,
    declarations: readonly string[],
    fragmentId: string,
  ): void {
    const targetMap = scopeId === 'doc' ? this.documentSymbols : blockScope?.symbols;
    if (!targetMap) return;
    for (const declName of declarations) {
      const existing = targetMap.get(declName);
      if (existing) {
        existing.poisonedByFragmentId = fragmentId;
      }
    }
  }

  dispose(): void {
    this.documentSymbols.clear();
    this.docDerivedDeps.clear();
    this.docLogicFragmentIds.length = 0;
    this.blockScopes.clear();
    this.symbolToBlocks.clear();
    this.callGraph.clear();
    this.resourcePrefetchPlan.length = 0;
    this.activeBlockScope = null;
  }
}
