/**
 * Non-Executing Platform-Agnostic Versioned JavaScript Program Generator (`iui-program/1.0`).
 *
 * Strictly satisfies Phase 02 Section 14, Section 28 & R1 Remediation (`P02-03`, `P02-04`, Section 9):
 * - Full AST-based recursive JSX lowering across entire `JavaScriptBlock` (`FunctionDeclaration`,
 *   `ArrowFunctionExpression`, `FunctionExpression`, `JSXFragment`, nested JSX, ternaries/logical
 *   short-circuit, `.map()` callbacks, `ReturnStatement`, local variable initializers, JSX child &
 *   attribute expressions, closures, event callbacks, hierarchical `key`/`parentScopePath`, and
 *   cross-block symbol dependencies) into pure standard ES2022 JavaScript (`createElement` / `createFragment`).
 * - Scope-aware deterministic compiler internal symbol hygiene (`__rt`, `__docScope`, `__scope`,
 *   `__blockScope`, `__iui_scope_logic`, `__iui_unit` -> `${base}$iui0`, ...) via ESTree identifier
 *   scanning without string `replaceAll`, preserving string literals, comments, object property keys,
 *   local variables, and parameter shadowing while keeping the runtime bridge strictly isolated.
 * - Structured codegen error isolation (`CodegenIsolationFailure`): rolls back staged descriptors on
 *   any lowering or ES2022 syntax verification failure, never emits empty/corrupted fragments, never
 *   crashes the session on localized program failures, and rethrows genuine infrastructure errors.
 * - Zero server-side execution of model-authored JavaScript (`eval`, `Function`, `vm` strictly absent).
 */

import * as acorn from 'acorn';

import {
  buildDerivedDeclarationId,
  buildResourceDeclarationId,
  buildStateDeclarationId,
  computeDeterministicHash,
  createStateIdentity,
  type StateIdentity,
} from '../identity/stateIdentity.js';
import type { ComponentContract, LoadedComponentRegistry } from '../registry/componentRegistry.js';
import {
  SAFE_BUILTINS,
  type BlockScopeRecord,
  type IncrementalSemanticAnalyzer,
} from '../semantics/incrementalAnalyzer.js';
import type { EstreeLikeNode } from '../semantics/propTypeChecker.js';
import type {
  CompletionStatus,
  ErrorNode,
  EvaluationContext,
  ExecutionEligibility,
  JavaScriptBlockNode,
  JSXChildNode,
  JSXElementNode,
  JSXFragmentNode,
  MarkdownNode,
  RecoveryAction,
  SourceSpan,
  TextNode,
  TopLevelNode,
} from '../types/ast.js';
import {
  PROGRAM_MANIFEST_VERSION,
  type CodegenIsolationFailure,
  type CompilationFailureCategory,
  type CompilationStage,
  type ComponentEventRef,
  type ComponentInstruction,
  type ComponentPropBinding,
  type DerivedDeclarationDescriptor,
  type EventDeliveryMode,
  type EventFunctionDescriptor,
  type ProgramDependency,
  type ProgramFragment,
  type ProgramManifest,
  type ResourceDescriptor,
  type ResourceTargetBindingDelta,
  type RuntimePropValidationRequirement,
  type SourceMapping,
  type StateDeclarationDescriptor,
} from '../types/program.js';
import type { CompilerSessionOptions } from '../types/session.js';

export function verifyPureEs2022Syntax(jsCode: string): boolean {
  acorn.parse(jsCode, {
    ecmaVersion: 2022,
    sourceType: 'script',
  });
  return true;
}

function normalizeJsonObject(obj: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
  const sortedKeys = Object.keys(obj).sort();
  const out: Record<string, unknown> = {};
  for (const k of sortedKeys) {
    const v = obj[k];
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      out[k] = normalizeJsonObject(v as Record<string, unknown>);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function estreeTagName(nameNode: EstreeLikeNode): string {
  if (nameNode.type === 'JSXIdentifier') return String(nameNode.name ?? '');
  if (nameNode.type === 'JSXMemberExpression') {
    return `${estreeTagName(nameNode.object as EstreeLikeNode)}.${String((nameNode.property as EstreeLikeNode).name ?? '')}`;
  }
  return 'Unknown';
}

export interface HygienicCompilerSymbols {
  readonly rtSym: string;
  readonly docScopeSym: string;
  readonly scopeSym: string;
  readonly blockScopeSym: string;
  readonly scopeLogicFnSym: string;
  readonly unitFnSym: string;
}

/**
 * Walks an ESTree subtree and collects every `Identifier` and `JSXIdentifier` name
 * (declarations, parameters, references, property identifiers, local bindings) so internal
 * compiler bindings never collide with or get shadowed by any model identifier.
 */
export function collectUsedIdentifiersFromEstree(
  root: unknown,
  out: Set<string> = new Set<string>(),
): Set<string> {
  const visit = (cur: unknown): void => {
    if (!cur || typeof cur !== 'object') return;
    if (Array.isArray(cur)) {
      for (let i = 0; i < cur.length; i += 1) visit(cur[i]);
      return;
    }
    const rec = cur as Record<string, unknown>;
    const t = rec.type;
    if (typeof t === 'string') {
      if ((t === 'Identifier' || t === 'JSXIdentifier') && typeof rec.name === 'string') {
        out.add(rec.name);
      }
      for (const [k, v] of Object.entries(rec)) {
        if (k === 'type' || k === 'start' || k === 'end' || k === 'loc' || k === 'range') continue;
        if (v && typeof v === 'object') visit(v);
      }
    }
  };
  visit(root);
  return out;
}

function allocateSingleHygienicSymbol(
  base: string,
  used: ReadonlySet<string>,
  allocated: Set<string>,
): string {
  if (!used.has(base) && !allocated.has(base)) {
    allocated.add(base);
    return base;
  }
  let idx = 0;
  while (true) {
    const candidate = `${base}$iui${idx}`;
    if (!used.has(candidate) && !allocated.has(candidate)) {
      allocated.add(candidate);
      return candidate;
    }
    idx += 1;
  }
}

export function allocateHygienicCompilerSymbols(
  usedIdentifiers: ReadonlySet<string>,
): HygienicCompilerSymbols {
  const allocated = new Set<string>();
  return {
    rtSym: allocateSingleHygienicSymbol('__rt', usedIdentifiers, allocated),
    docScopeSym: allocateSingleHygienicSymbol('__docScope', usedIdentifiers, allocated),
    scopeSym: allocateSingleHygienicSymbol('__scope', usedIdentifiers, allocated),
    blockScopeSym: allocateSingleHygienicSymbol('__blockScope', usedIdentifiers, allocated),
    scopeLogicFnSym: allocateSingleHygienicSymbol('__iui_scope_logic', usedIdentifiers, allocated),
    unitFnSym: allocateSingleHygienicSymbol('__iui_unit', usedIdentifiers, allocated),
  };
}

/**
 * Collects unbound/top-level referenced identifier names inside an ESTree node for dependency tracking
 * (excluding non-computed MemberExpression `.property` and non-computed ObjectExpression `Property.key`).
 */
function collectReferencedSymbolCandidates(root: EstreeLikeNode, out: Set<string>): void {
  const visit = (cur: unknown): void => {
    if (!cur || typeof cur !== 'object') return;
    if (Array.isArray(cur)) {
      for (let i = 0; i < cur.length; i += 1) visit(cur[i]);
      return;
    }
    const en = cur as EstreeLikeNode;
    if (typeof en.type !== 'string') return;
    if (en.type === 'Identifier' && typeof en.name === 'string') {
      out.add(en.name);
      return;
    }
    if (en.type === 'MemberExpression') {
      visit(en.object);
      if (Boolean(en.computed)) visit(en.property);
      return;
    }
    if (en.type === 'Property') {
      if (Boolean(en.computed)) visit(en.key);
      visit(en.value);
      return;
    }
    for (const [k, v] of Object.entries(en)) {
      if (k === 'type' || k === 'start' || k === 'end' || k === 'loc' || k === 'range') continue;
      if (v && typeof v === 'object') visit(v);
    }
  };
  visit(root);
}

function collectBindingPatternNames(pattern: unknown, out: Set<string>): void {
  if (!pattern || typeof pattern !== 'object') return;
  const p = pattern as Record<string, unknown>;
  switch (p.type) {
    case 'Identifier':
      if (typeof p.name === 'string') out.add(p.name);
      break;
    case 'AssignmentPattern':
      collectBindingPatternNames(p.left, out);
      break;
    case 'RestElement':
      collectBindingPatternNames(p.argument, out);
      break;
    case 'ArrayPattern':
      if (Array.isArray(p.elements)) {
        for (const el of p.elements) collectBindingPatternNames(el, out);
      }
      break;
    case 'ObjectPattern':
      if (Array.isArray(p.properties)) {
        for (const prop of p.properties) {
          if (prop && typeof prop === 'object') {
            const pr = prop as Record<string, unknown>;
            collectBindingPatternNames(pr.type === 'RestElement' ? pr.argument : pr.value, out);
          }
        }
      }
      break;
    default:
      break;
  }
}

/**
 * Collects free (lexically unbound) identifiers referenced inside nested JSX `on*` event attributes
 * of an expression ESTree so lowered `createEventTransaction(...)` closures inside `.map()` or JSX
 * props receive complete `__blockScope.symbols` / `__docScope.symbols` destructuring bindings.
 */
function collectFreeNestedJsxEventIdentifiers(root: EstreeLikeNode, out: Set<string>): void {
  const scopeStack: Set<string>[] = [];
  const isBound = (name: string): boolean => {
    for (let i = scopeStack.length - 1; i >= 0; i -= 1) {
      if (scopeStack[i].has(name)) return true;
    }
    return false;
  };

  const walk = (cur: unknown, insideEventExpr: boolean): void => {
    if (!cur || typeof cur !== 'object') return;
    if (Array.isArray(cur)) {
      for (let i = 0; i < cur.length; i += 1) walk(cur[i], insideEventExpr);
      return;
    }
    const en = cur as Record<string, unknown>;
    const t = en.type;
    if (typeof t !== 'string') return;

    if (t === 'JSXOpeningElement' || t === 'JSXClosingElement') {
      if (t === 'JSXOpeningElement' && Array.isArray(en.attributes)) {
        for (const attr of en.attributes) {
          if (attr && typeof attr === 'object' && (attr as Record<string, unknown>).type === 'JSXAttribute') {
            const ar = attr as Record<string, unknown>;
            const nameNode = ar.name as Record<string, unknown> | undefined;
            const attrName = typeof nameNode?.name === 'string' ? nameNode.name : '';
            const isEventAttr = /^on[A-Z]/.test(attrName);
            walk(ar.value, insideEventExpr || isEventAttr);
          } else {
            walk(attr, insideEventExpr);
          }
        }
      }
      return;
    }

    if (t === 'JSXAttribute') {
      const nameNode = en.name as Record<string, unknown> | undefined;
      const attrName = typeof nameNode?.name === 'string' ? nameNode.name : '';
      walk(en.value, insideEventExpr || /^on[A-Z]/.test(attrName));
      return;
    }

    if (
      t === 'ArrowFunctionExpression' ||
      t === 'FunctionExpression' ||
      t === 'FunctionDeclaration'
    ) {
      const fnBindings = new Set<string>();
      if (en.id && typeof (en.id as Record<string, unknown>).name === 'string') {
        fnBindings.add(String((en.id as Record<string, unknown>).name));
      }
      if (Array.isArray(en.params)) {
        for (const p of en.params) collectBindingPatternNames(p, fnBindings);
      }
      scopeStack.push(fnBindings);
      if (Array.isArray(en.params)) {
        for (const p of en.params) {
          if (p && typeof p === 'object' && (p as Record<string, unknown>).type === 'AssignmentPattern') {
            walk((p as Record<string, unknown>).right, insideEventExpr);
          }
        }
      }
      walk(en.body, insideEventExpr);
      scopeStack.pop();
      return;
    }

    if (t === 'BlockStatement') {
      const blkBindings = new Set<string>();
      if (Array.isArray(en.body)) {
        for (const st of en.body) {
          if (!st || typeof st !== 'object') continue;
          const sr = st as Record<string, unknown>;
          if (sr.type === 'FunctionDeclaration' && sr.id) {
            collectBindingPatternNames(sr.id, blkBindings);
          } else if (sr.type === 'VariableDeclaration' && Array.isArray(sr.declarations)) {
            for (const d of sr.declarations) {
              if (d && typeof d === 'object') {
                collectBindingPatternNames((d as Record<string, unknown>).id, blkBindings);
              }
            }
          }
        }
      }
      scopeStack.push(blkBindings);
      walk(en.body, insideEventExpr);
      scopeStack.pop();
      return;
    }

    if (t === 'CatchClause') {
      const catchBindings = new Set<string>();
      collectBindingPatternNames(en.param, catchBindings);
      scopeStack.push(catchBindings);
      walk(en.body, insideEventExpr);
      scopeStack.pop();
      return;
    }

    if (t === 'ForStatement' || t === 'ForInStatement' || t === 'ForOfStatement') {
      const loopBindings = new Set<string>();
      const initNode = (en.init ?? en.left) as Record<string, unknown> | undefined;
      if (initNode?.type === 'VariableDeclaration' && Array.isArray(initNode.declarations)) {
        for (const d of initNode.declarations) {
          if (d && typeof d === 'object') {
            collectBindingPatternNames((d as Record<string, unknown>).id, loopBindings);
          }
        }
      }
      scopeStack.push(loopBindings);
      for (const [k, v] of Object.entries(en)) {
        if (k === 'type' || k === 'start' || k === 'end' || k === 'loc' || k === 'range') continue;
        walk(v, insideEventExpr);
      }
      scopeStack.pop();
      return;
    }

    if (t === 'VariableDeclarator') {
      walk(en.init, insideEventExpr);
      return;
    }

    if (t === 'Identifier') {
      if (insideEventExpr && typeof en.name === 'string' && !isBound(en.name)) {
        out.add(en.name);
      }
      return;
    }

    if (t === 'MemberExpression') {
      walk(en.object, insideEventExpr);
      if (Boolean(en.computed)) walk(en.property, insideEventExpr);
      return;
    }

    if (t === 'Property') {
      if (Boolean(en.computed)) walk(en.key, insideEventExpr);
      walk(en.value, insideEventExpr);
      return;
    }

    for (const [k, v] of Object.entries(en)) {
      if (k === 'type' || k === 'start' || k === 'end' || k === 'loc' || k === 'range') continue;
      if (v && typeof v === 'object') walk(v, insideEventExpr);
    }
  };

  walk(root, false);
}

interface EmbeddedEventCapture {
  readonly elementScopePath: string;
  readonly componentType: string;
  readonly eventName: string;
  readonly handlerKind: 'arrow_function' | 'function_reference';
  readonly referencedFunctionName: string | null;
  readonly deliveryMode: EventDeliveryMode;
  readonly payloadType: string;
}

interface JsxLoweringContext {
  readonly rtSym: string;
  readonly registry: LoadedComponentRegistry;
  readonly parentScopePath: string;
  readonly onEmbeddedEvent?: (ev: EmbeddedEventCapture) => void;
}

/**
 * Recursively lowers ANY ESTree node (`Statement`, `Declaration`, `Expression`, `JSXElement`,
 * `JSXFragment`) into pure standard ES2022 JavaScript (`${rtSym}.createElement` / `${rtSym}.createFragment`),
 * preserving lexical scopes, parameter bindings, closures, short-circuit evaluation, keys, and event transactions.
 */
function lowerEstreeNodeToEs2022(
  node: EstreeLikeNode,
  rawSlice: string,
  offsetDelta: number,
  ctx: JsxLoweringContext,
  ordinalInParent = 0,
): string {
  if (node.type === 'JSXElement') {
    const opening = node.openingElement as EstreeLikeNode;
    const compName = estreeTagName(opening.name as EstreeLikeNode);
    const contract = ctx.registry.byName.get(compName) ?? null;
    const rawAttrs = ((opening.attributes as EstreeLikeNode[]) ?? []).filter(
      (a) => a.type === 'JSXAttribute',
    );

    // 1. Pre-resolve local key segment so nested JSX children/props get a deterministic hierarchical parentScopePath
    let localKeySegment = String(ordinalInParent);
    for (const attr of rawAttrs) {
      const pName = String((attr.name as EstreeLikeNode).name);
      if (pName !== 'key') continue;
      const val = attr.value as EstreeLikeNode | null | undefined;
      if (val && val.type === 'Literal') {
        localKeySegment = String(val.value);
      } else if (val && val.type === 'JSXExpressionContainer') {
        const inner = val.expression as EstreeLikeNode;
        if (inner.type !== 'JSXEmptyExpression') {
          localKeySegment = `expr:${rawSlice.slice(inner.start + offsetDelta, inner.end + offsetDelta).trim()}`;
        }
      }
    }
    const elementScopePath = `${ctx.parentScopePath}/${compName}:${localKeySegment}`;

    // 2. Lower attributes, keys, and event handlers (including JSX expressions inside attributes!)
    let keyExpr = 'null';
    const propEntries: string[] = [];
    const eventEntries: string[] = [];

    for (const attr of rawAttrs) {
      const pName = String((attr.name as EstreeLikeNode).name);
      const val = attr.value as EstreeLikeNode | null | undefined;
      const attrCtx: JsxLoweringContext = {
        ...ctx,
        parentScopePath: `${elementScopePath}:attr:${pName}`,
      };
      let valCode = 'true';
      let innerExpr: EstreeLikeNode | null = null;

      if (val) {
        if (val.type === 'Literal') {
          valCode = JSON.stringify(val.value);
        } else if (val.type === 'JSXElement' || val.type === 'JSXFragment') {
          innerExpr = val;
          valCode = `(${lowerEstreeNodeToEs2022(val, rawSlice, offsetDelta, attrCtx, 0)})`;
        } else if (val.type === 'JSXExpressionContainer') {
          const inner = val.expression as EstreeLikeNode;
          if (inner.type === 'JSXEmptyExpression') {
            valCode = 'undefined';
          } else {
            innerExpr = inner;
            valCode = `(${lowerEstreeNodeToEs2022(inner, rawSlice, offsetDelta, attrCtx, 0)})`;
          }
        }
      }

      if (pName === 'key') {
        keyExpr = valCode;
      } else if (/^on[A-Z]/.test(pName)) {
        const evDef = contract?.eventsByName.get(pName);
        const mode: EventDeliveryMode = evDef?.deliveryMode ?? 'discrete_barrier';
        eventEntries.push(
          `${JSON.stringify(pName)}: ${ctx.rtSym}.createEventTransaction(${JSON.stringify(mode)}, ${valCode})`,
        );
        if (ctx.onEmbeddedEvent && innerExpr) {
          const isRef = innerExpr.type === 'Identifier';
          ctx.onEmbeddedEvent({
            elementScopePath,
            componentType: compName,
            eventName: pName,
            handlerKind: isRef ? 'function_reference' : 'arrow_function',
            referencedFunctionName: isRef ? String(innerExpr.name) : null,
            deliveryMode: mode,
            payloadType: evDef?.payloadType ?? 'unknown',
          });
        }
      } else {
        propEntries.push(`${JSON.stringify(pName)}: ${valCode}`);
      }
    }

    // 3. Lower children recursively
    const childCtx: JsxLoweringContext = {
      ...ctx,
      parentScopePath: elementScopePath,
    };
    const childExprs: string[] = [];
    let childOrdinal = 0;
    for (const ch of (node.children as EstreeLikeNode[]) ?? []) {
      if (ch.type === 'JSXText') {
        const txt = String(ch.value ?? '');
        if (!/^\s*[\r\n]\s*$/.test(txt) && txt.length > 0) {
          childExprs.push(JSON.stringify(txt));
        }
      } else if (ch.type === 'JSXExpressionContainer') {
        const inner = ch.expression as EstreeLikeNode;
        if (inner.type !== 'JSXEmptyExpression') {
          childExprs.push(
            `(${lowerEstreeNodeToEs2022(inner, rawSlice, offsetDelta, childCtx, childOrdinal++)})`,
          );
        }
      } else if (ch.type === 'JSXElement' || ch.type === 'JSXFragment') {
        childExprs.push(
          lowerEstreeNodeToEs2022(ch, rawSlice, offsetDelta, childCtx, childOrdinal++),
        );
      }
    }

    return `${ctx.rtSym}.createElement(${JSON.stringify(compName)}, { parentScopePath: ${JSON.stringify(ctx.parentScopePath)}, key: ${keyExpr}, props: { ${propEntries.join(', ')} }, events: { ${eventEntries.join(', ')} } }, [${childExprs.join(', ')}])`;
  }

  if (node.type === 'JSXFragment') {
    const fragScopePath = `${ctx.parentScopePath}/Fragment:${ordinalInParent}`;
    const childCtx: JsxLoweringContext = {
      ...ctx,
      parentScopePath: fragScopePath,
    };
    const childExprs: string[] = [];
    let childOrdinal = 0;
    for (const ch of (node.children as EstreeLikeNode[]) ?? []) {
      if (ch.type === 'JSXText') {
        const txt = String(ch.value ?? '');
        if (!/^\s*[\r\n]\s*$/.test(txt) && txt.length > 0) {
          childExprs.push(JSON.stringify(txt));
        }
      } else if (ch.type === 'JSXExpressionContainer') {
        const inner = ch.expression as EstreeLikeNode;
        if (inner.type !== 'JSXEmptyExpression') {
          childExprs.push(
            `(${lowerEstreeNodeToEs2022(inner, rawSlice, offsetDelta, childCtx, childOrdinal++)})`,
          );
        }
      } else if (ch.type === 'JSXElement' || ch.type === 'JSXFragment') {
        childExprs.push(
          lowerEstreeNodeToEs2022(ch, rawSlice, offsetDelta, childCtx, childOrdinal++),
        );
      }
    }
    return `${ctx.rtSym}.createFragment([${childExprs.join(', ')}])`;
  }

  // Non-JSX Statement / Declaration / Expression: locate outermost JSX subtrees and splice them cleanly
  const replacements: Array<{ start: number; end: number; code: string }> = [];
  let jsxOrdinal = 0;

  const collectJsx = (cur: unknown, scopePath: string): void => {
    if (!cur || typeof cur !== 'object') return;
    if (Array.isArray(cur)) {
      for (let i = 0; i < cur.length; i += 1) collectJsx(cur[i], scopePath);
      return;
    }
    const en = cur as EstreeLikeNode;
    if (typeof en.type !== 'string') return;
    if (en !== node && (en.type === 'JSXElement' || en.type === 'JSXFragment')) {
      replacements.push({
        start: en.start + offsetDelta,
        end: en.end + offsetDelta,
        code: lowerEstreeNodeToEs2022(
          en,
          rawSlice,
          offsetDelta,
          { ...ctx, parentScopePath: scopePath },
          jsxOrdinal++,
        ),
      });
      return;
    }

    let nextScopePath = scopePath;
    if (en !== node) {
      if (
        (en.type === 'FunctionDeclaration' || en.type === 'FunctionExpression') &&
        en.id &&
        typeof (en.id as EstreeLikeNode).name === 'string'
      ) {
        nextScopePath = `${scopePath}/fn:${String((en.id as EstreeLikeNode).name)}`;
      } else if (
        en.type === 'VariableDeclarator' &&
        en.id &&
        (en.id as EstreeLikeNode).type === 'Identifier'
      ) {
        nextScopePath = `${scopePath}/var:${String((en.id as EstreeLikeNode).name)}`;
      }
    }

    for (const [k, v] of Object.entries(en)) {
      if (k === 'type' || k === 'start' || k === 'end' || k === 'loc' || k === 'range') continue;
      if (v && typeof v === 'object') collectJsx(v, nextScopePath);
    }
  };

  collectJsx(node, ctx.parentScopePath);

  const baseStart = node.start + offsetDelta;
  const baseEnd = node.end + offsetDelta;
  if (replacements.length === 0) {
    return rawSlice.slice(baseStart, baseEnd);
  }

  replacements.sort((a, b) => b.start - a.start);
  let out = rawSlice.slice(baseStart, baseEnd);
  for (const r of replacements) {
    const relStart = r.start - baseStart;
    const relEnd = r.end - baseStart;
    out = `${out.slice(0, relStart)}${r.code}${out.slice(relEnd)}`;
  }
  return out;
}

function isUnrecoverableInfrastructureError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const rec = err as { failureCategory?: unknown; name?: unknown; message?: unknown };
  if (rec.failureCategory === 'UNRECOVERABLE_INFRASTRUCTURE_ERROR') return true;
  if (
    err instanceof RangeError &&
    typeof rec.message === 'string' &&
    /Maximum call stack|out of memory|allocation failed/i.test(rec.message)
  ) {
    return true;
  }
  return false;
}

function buildCodegenFailureRecord(opts: {
  err: unknown;
  stage: CompilationStage;
  fragmentId: string;
  targetNodeId: string;
  affectedBlock: string | null;
  sourceSpan: SourceSpan;
  recoveryAction: RecoveryAction;
}): CodegenIsolationFailure {
  if (isUnrecoverableInfrastructureError(opts.err)) {
    throw opts.err;
  }
  const e = opts.err as { name?: string; message?: string; stack?: string };
  const errName = e?.name ?? 'Error';
  const errMsg = e?.message ?? String(opts.err);
  const stackLine =
    typeof e?.stack === 'string'
      ? e.stack
          .split('\n')
          .slice(1, 3)
          .map((l) => l.trim())
          .join(' <- ')
      : '';
  const category: CompilationFailureCategory =
    opts.stage === 'ES2022_CODEGEN_VERIFY'
      ? 'GENERATED_CODE_VERIFICATION_ERROR'
      : 'COMPILER_INTERNAL_DEFECT';

  return {
    failureCategory: category,
    diagnosticCode: 'IUI-E401',
    sourceSpan: opts.sourceSpan,
    affectedBlock: opts.affectedBlock,
    fragmentId: opts.fragmentId,
    targetNodeId: opts.targetNodeId,
    compilationStage: opts.stage,
    recoveryAction: opts.recoveryAction,
    message: `[${category}@${opts.stage}] Failed to emit verified ES2022 fragment "${opts.fragmentId}": ${errName}: ${errMsg}`,
    observableInternalReason: stackLine ? `${errName}: ${errMsg} (${stackLine})` : `${errName}: ${errMsg}`,
  };
}

const EMPTY_PROPS: readonly ComponentPropBinding[] = Object.freeze([]);
const EMPTY_EVENTS: readonly ComponentEventRef[] = Object.freeze([]);
const EMPTY_CHILD_IDS: readonly string[] = Object.freeze([]);
const EMPTY_FRAGMENTS: readonly ProgramFragment[] = Object.freeze([]);
const EMPTY_STATES: readonly StateDeclarationDescriptor[] = Object.freeze([]);
const EMPTY_DERIVED: readonly DerivedDeclarationDescriptor[] = Object.freeze([]);
const EMPTY_EVENT_DESCS: readonly EventFunctionDescriptor[] = Object.freeze([]);
const EMPTY_INSTS: readonly ComponentInstruction[] = Object.freeze([]);
const EMPTY_RESOURCES: readonly ResourceDescriptor[] = Object.freeze([]);
const EMPTY_RES_BINDINGS: readonly ResourceTargetBindingDelta[] = Object.freeze([]);
const EMPTY_DEPS: readonly ProgramDependency[] = Object.freeze([]);
const EMPTY_VALIDATIONS: readonly RuntimePropValidationRequirement[] = Object.freeze([]);
const EMPTY_MAPPINGS: readonly SourceMapping[] = Object.freeze([]);
const EMPTY_FAILURES: readonly CodegenIsolationFailure[] = Object.freeze([]);

function isSameSourceSpan(a: SourceSpan, b: SourceSpan): boolean {
  return (
    a.startByte === b.startByte &&
    a.endByte === b.endByte &&
    a.startLine === b.startLine &&
    a.startColumn === b.startColumn &&
    a.endLine === b.endLine &&
    a.endColumn === b.endColumn
  );
}

function isSameOptionalSourceSpan(a: SourceSpan | undefined, b: SourceSpan | undefined): boolean {
  if (a === undefined && b === undefined) return true;
  if (a === undefined || b === undefined) return false;
  return isSameSourceSpan(a, b);
}

export function compareComponentInstructionsCanonical(
  a: ComponentInstruction,
  b: ComponentInstruction,
): number {
  if (a.sourceSpan.startByte !== b.sourceSpan.startByte) {
    return a.sourceSpan.startByte - b.sourceSpan.startByte;
  }
  if (a.sourceSpan.endByte !== b.sourceSpan.endByte) {
    return a.sourceSpan.endByte - b.sourceSpan.endByte;
  }
  return a.nodeId.localeCompare(b.nodeId);
}

export function compareSourceMappingsCanonical(a: SourceMapping, b: SourceMapping): number {
  if (a.sourceSpan.startByte !== b.sourceSpan.startByte) {
    return a.sourceSpan.startByte - b.sourceSpan.startByte;
  }
  if (a.sourceSpan.endByte !== b.sourceSpan.endByte) {
    return a.sourceSpan.endByte - b.sourceSpan.endByte;
  }
  const kindCmp = a.targetKind.localeCompare(b.targetKind);
  if (kindCmp !== 0) return kindCmp;
  return a.targetId.localeCompare(b.targetId);
}

export function compareProgramDependenciesCanonical(
  a: ProgramDependency,
  b: ProgramDependency,
): number {
  const f = a.fromId.localeCompare(b.fromId);
  if (f !== 0) return f;
  const t = a.toId.localeCompare(b.toId);
  if (t !== 0) return t;
  return a.kind.localeCompare(b.kind);
}

export function compareBySpanAndIdCanonical(
  aSpan: SourceSpan,
  aId: string,
  bSpan: SourceSpan,
  bId: string,
): number {
  if (aSpan.startByte !== bSpan.startByte) return aSpan.startByte - bSpan.startByte;
  if (aSpan.endByte !== bSpan.endByte) return aSpan.endByte - bSpan.endByte;
  return aId.localeCompare(bId);
}

export interface GeneratedBlockProgramDelta {
  readonly fragments: readonly ProgramFragment[];
  readonly stateDeclarations: readonly StateDeclarationDescriptor[];
  readonly derivedDeclarations: readonly DerivedDeclarationDescriptor[];
  readonly eventDescriptors: readonly EventFunctionDescriptor[];
  readonly componentInstructions: readonly ComponentInstruction[];
  readonly resources: readonly ResourceDescriptor[];
  readonly resourceBindings: readonly ResourceTargetBindingDelta[];
  readonly dependencies: readonly ProgramDependency[];
  readonly runtimeValidations: readonly RuntimePropValidationRequirement[];
  readonly sourceMappings: readonly SourceMapping[];
  readonly codegenBytes: number;
  readonly codegenFailures: readonly CodegenIsolationFailure[];
}

export class IncrementalProgramGenerator {
  private readonly sessionId: string;
  private readonly messageId: string;
  private readonly conversationId: string;
  private readonly tenantId: string | null;
  private readonly registry: LoadedComponentRegistry;
  private readonly debugCodegenCorruptHook?: CompilerSessionOptions['debugCodegenCorruptHook'];

  private readonly fragments = new Map<string, ProgramFragment>();
  private readonly stateDecls = new Map<string, StateDeclarationDescriptor>();
  private readonly derivedDecls = new Map<string, DerivedDeclarationDescriptor>();
  private readonly eventDescs = new Map<string, EventFunctionDescriptor>();
  private readonly resources = new Map<string, ResourceDescriptor>();
  private readonly componentInstructions = new Map<string, ComponentInstruction>();
  private readonly dependencies: ProgramDependency[] = [];
  private readonly dependencyKeys = new Set<string>();
  private readonly runtimeValidations: RuntimePropValidationRequirement[] = [];
  private readonly runtimeValidationKeys = new Set<string>();
  private readonly componentSourceMappings = new Map<string, SourceMapping>();
  private readonly nonComponentSourceMappings = new Map<string, SourceMapping>();

  private resourceRevisionCounter = 0;
  totalCodegenBytes = 0;
  totalCodegenMs = 0;

  constructor(opts: {
    sessionId: string;
    messageId: string;
    conversationId: string;
    tenantId: string | null;
    registry: LoadedComponentRegistry;
    debugCodegenCorruptHook?: CompilerSessionOptions['debugCodegenCorruptHook'];
  }) {
    this.sessionId = opts.sessionId;
    this.messageId = opts.messageId;
    this.conversationId = opts.conversationId;
    this.tenantId = opts.tenantId;
    this.registry = opts.registry;
    this.debugCodegenCorruptHook = opts.debugCodegenCorruptHook;
  }

  private buildInstanceIdentity(instanceId: string): StateIdentity {
    return createStateIdentity({
      tenantId: this.tenantId,
      conversationId: this.conversationId,
      messageId: this.messageId,
      instanceId,
    });
  }

  private upsertComponentSourceMapping(
    nodeId: string,
    sourceSpan: SourceSpan,
    openingTagSpan: SourceSpan | undefined,
    deltaOut: SourceMapping[],
  ): void {
    const existing = this.componentSourceMappings.get(nodeId);
    const effectiveOpening = openingTagSpan ?? existing?.openingTagSpan;
    if (
      existing &&
      isSameSourceSpan(existing.sourceSpan, sourceSpan) &&
      isSameOptionalSourceSpan(existing.openingTagSpan, effectiveOpening)
    ) {
      return;
    }
    const fullRecord: SourceMapping =
      effectiveOpening !== undefined
        ? {
            targetId: nodeId,
            targetKind: 'component',
            sourceSpan,
            openingTagSpan: effectiveOpening,
          }
        : {
            targetId: nodeId,
            targetKind: 'component',
            sourceSpan,
          };
    this.componentSourceMappings.set(nodeId, fullRecord);
    if (
      existing?.openingTagSpan !== undefined &&
      effectiveOpening !== undefined &&
      isSameSourceSpan(existing.openingTagSpan, effectiveOpening)
    ) {
      deltaOut.push({
        targetId: nodeId,
        targetKind: 'component',
        sourceSpan,
      });
    } else {
      deltaOut.push(fullRecord);
    }
  }

  private upsertSourceMapping(sm: SourceMapping, deltaOut: SourceMapping[]): void {
    if (sm.targetKind === 'component') {
      this.upsertComponentSourceMapping(sm.targetId, sm.sourceSpan, sm.openingTagSpan, deltaOut);
      return;
    }
    const key = `${sm.targetKind}::${sm.targetId}`;
    const existing = this.nonComponentSourceMappings.get(key);
    if (
      existing &&
      isSameSourceSpan(existing.sourceSpan, sm.sourceSpan) &&
      isSameOptionalSourceSpan(existing.openingTagSpan, sm.openingTagSpan)
    ) {
      return;
    }
    this.nonComponentSourceMappings.set(key, sm);
    deltaOut.push(sm);
  }

  registerTextNodeInstruction(opts: {
    nodeId: string;
    blockId: string | null;
    scopeId: string;
    parentNodeId: string | null;
    ordinalIndex: number;
    completionStatus: CompletionStatus;
    sourceSpan: SourceSpan;
  }): ComponentInstruction {
    const inst: ComponentInstruction = {
      nodeId: opts.nodeId,
      blockId: opts.blockId,
      scopeId: opts.scopeId,
      parentNodeId: opts.parentNodeId,
      ordinalIndex: opts.ordinalIndex,
      instructionKind: 'text',
      componentType: null,
      localKey: null,
      props: EMPTY_PROPS,
      events: EMPTY_EVENTS,
      childNodeIds: EMPTY_CHILD_IDS,
      syntheticAutoClosed: false,
      completionStatus: opts.completionStatus,
      executionEligibility: 'NOT_APPLICABLE',
      sourceSpan: opts.sourceSpan,
    };
    this.componentInstructions.set(opts.nodeId, inst);
    return inst;
  }

  updateTextNodeInstructionSpanInPlace(
    nodeId: string,
    sourceSpan: SourceSpan,
    completionStatus: CompletionStatus = 'COMMITTED',
  ): void {
    const prev = this.componentInstructions.get(nodeId);
    if (!prev) return;
    if (isSameSourceSpan(prev.sourceSpan, sourceSpan) && prev.completionStatus === completionStatus) {
      return;
    }
    this.componentInstructions.set(nodeId, {
      nodeId: prev.nodeId,
      blockId: prev.blockId,
      scopeId: prev.scopeId,
      parentNodeId: prev.parentNodeId,
      ordinalIndex: prev.ordinalIndex,
      instructionKind: 'text',
      componentType: null,
      localKey: null,
      props: EMPTY_PROPS,
      events: EMPTY_EVENTS,
      childNodeIds: EMPTY_CHILD_IDS,
      syntheticAutoClosed: false,
      completionStatus,
      executionEligibility: 'NOT_APPLICABLE',
      sourceSpan,
    });
  }

  private commitUniqueDependency(edge: ProgramDependency, deltaOut: ProgramDependency[]): void {
    const key = `${edge.fromId}::${edge.toId}::${edge.kind}`;
    if (this.dependencyKeys.has(key)) return;
    this.dependencyKeys.add(key);
    this.dependencies.push(edge);
    deltaOut.push(edge);
  }

  private unbindNodeFromAllResources(
    nodeId: string,
    deltaOut: ResourceTargetBindingDelta[],
  ): void {
    for (const [rId, existingRes] of this.resources.entries()) {
      if (!existingRes.targetComponentNodeIds.includes(nodeId)) continue;
      const updated: ResourceDescriptor = {
        ...existingRes,
        targetComponentNodeIds: existingRes.targetComponentNodeIds.filter((id) => id !== nodeId),
      };
      this.resources.set(rId, updated);
      deltaOut.push({
        op: 'UNBIND_RESOURCE_TARGET',
        resourceId: rId,
        declarationId: existingRes.declarationId,
        messageId: this.messageId,
        scopeId: existingRes.scopeId,
        targetComponentNodeId: nodeId,
        resourceRevision: existingRes.revision,
      });
    }
  }

  promoteComponentNodeToRejected(
    nodeId: string,
    sourceSpan: SourceSpan,
  ): GeneratedBlockProgramDelta {
    const existing = this.componentInstructions.get(nodeId);
    if (!existing) {
      return this.emptyDelta();
    }
    const resourceBindings: ResourceTargetBindingDelta[] = [];
    this.unbindNodeFromAllResources(nodeId, resourceBindings);
    if (
      existing.completionStatus === 'REJECTED' &&
      existing.executionEligibility === 'BLOCKED_INVALID' &&
      resourceBindings.length === 0
    ) {
      return this.emptyDelta();
    }
    const updated: ComponentInstruction = {
      ...existing,
      completionStatus: 'REJECTED',
      executionEligibility: 'BLOCKED_INVALID',
      sourceSpan,
    };
    this.componentInstructions.set(nodeId, updated);
    const sourceMappings: SourceMapping[] = [];
    if (existing.instructionKind === 'element' || existing.instructionKind === 'fragment') {
      this.upsertComponentSourceMapping(nodeId, sourceSpan, undefined, sourceMappings);
    }
    return {
      ...this.emptyDelta(),
      componentInstructions: [updated],
      resourceBindings,
      sourceMappings,
    };
  }

  private resolveDependencyId(
    symName: string,
    blockScope: BlockScopeRecord | null,
    analyzer: IncrementalSemanticAnalyzer,
  ): { targetId: string; kind: ProgramDependency['kind'] } | null {
    const resolved = analyzer.lookupSymbol(symName, [], blockScope);
    if (!resolved || resolved.level === 'builtin') return null;
    const ownerScopeId = resolved.info.scopeId;
    if (resolved.info.kind === 'state') {
      return { targetId: buildStateDeclarationId(ownerScopeId, symName), kind: 'reads_state' };
    }
    if (resolved.info.kind === 'derived') {
      return { targetId: buildDerivedDeclarationId(ownerScopeId, symName), kind: 'reads_derived' };
    }
    if (resolved.info.kind === 'resource') {
      return { targetId: buildResourceDeclarationId(ownerScopeId, symName), kind: 'reads_resource' };
    }
    if (resolved.info.kind === 'function') {
      return { targetId: `fn::${ownerScopeId}::${symName}`, kind: 'calls_helper' };
    }
    return { targetId: `sym::${ownerScopeId}::${symName}`, kind: 'uses_scope' };
  }

  /**
   * Compiles an ELIGIBLE closed `JavaScriptBlock` ONCE into a `scope_logic` ProgramFragment
   * and emits State, Derived, Event (for embedded JSX), and Resource descriptors.
   * Atomically isolates and rolls back if JSX lowering or ES2022 syntax verification fails.
   */
  compileEligibleJsBlock(
    jsNode: JavaScriptBlockNode,
    estree: EstreeLikeNode,
    blockScope: BlockScopeRecord | null,
    analyzer: IncrementalSemanticAnalyzer,
  ): GeneratedBlockProgramDelta {
    const t0 = performance.now();
    const scopeId = jsNode.scope.scopeId;
    const blockId = jsNode.identity.blockId ?? scopeId;
    const fragmentId = `frag::${jsNode.identity.nodeId}`;

    if (this.fragments.has(fragmentId)) {
      return this.emptyDelta();
    }

    const declaredSet = new Set(jsNode.declarations);
    const importedDocSyms =
      scopeId === 'doc'
        ? []
        : Array.from(analyzer.documentSymbols.keys()).filter(
            (k) => !declaredSet.has(k) && !SAFE_BUILTINS.has(k),
          );
    const priorBlockSyms =
      blockScope && scopeId !== 'doc'
        ? Array.from(blockScope.symbols.keys()).filter(
            (k) => !declaredSet.has(k) && !SAFE_BUILTINS.has(k),
          )
        : [];

    // 1. Scope-aware deterministic internal symbol hygiene (P02-04)
    const usedIds = collectUsedIdentifiersFromEstree(estree);
    for (const d of declaredSet) usedIds.add(d);
    for (const d of importedDocSyms) usedIds.add(d);
    for (const d of priorBlockSyms) usedIds.add(d);
    const syms = allocateHygienicCompilerSymbols(usedIds);

    const newStates: StateDeclarationDescriptor[] = [];
    const newDerived: DerivedDeclarationDescriptor[] = [];
    const newResources: ResourceDescriptor[] = [];
    const newEvents: EventFunctionDescriptor[] = [];
    const newDeps: ProgramDependency[] = [];
    const seenDepEdges = new Set<string>();
    const newMappings: SourceMapping[] = [];
    const embeddedEvents: EmbeddedEventCapture[] = [];
    let stagedResourceRev = this.resourceRevisionCounter;

    const addUniqueDep = (fromId: string, toId: string, kind: ProgramDependency['kind']): void => {
      const key = `${fromId}::${toId}::${kind}`;
      if (seenDepEdges.has(key)) return;
      seenDepEdges.add(key);
      newDeps.push({ fromId, toId, kind });
    };

    const stateByName = new Map(jsNode.stateDeclarations.map((s) => [s.name, s]));
    const derivedByName = new Map(jsNode.derivedDeclarations.map((d) => [d.name, d]));
    const resourceByName = new Map(jsNode.resourceReferences.map((r) => [r.name, r]));

    const baseLowerCtx: JsxLoweringContext = {
      rtSym: syms.rtSym,
      registry: this.registry,
      parentScopePath: jsNode.identity.nodeId,
      onEmbeddedEvent: (ev) => embeddedEvents.push(ev),
    };

    let fullCode = '';
    let currentStage: CompilationStage = 'JSX_LOWERING';

    try {
      // 2. Unified recursive lowering across ALL top-level statements (state/derived/resource + arbitrary nested JSX)
      const splices: Array<{ start: number; end: number; code: string }> = [];
      const stmts = (estree.body as EstreeLikeNode[]) ?? [];

      for (let sIdx = 0; sIdx < stmts.length; sIdx += 1) {
        const stmt = stmts[sIdx];
        if (stmt.type === 'VariableDeclaration') {
          for (const decl of (stmt.declarations as EstreeLikeNode[]) ?? []) {
            const dId = decl.id as EstreeLikeNode;
            const init = decl.init as EstreeLikeNode | null | undefined;
            const callee =
              init && init.type === 'CallExpression' ? (init.callee as EstreeLikeNode) : null;
            const cname = callee && callee.type === 'Identifier' ? String(callee.name) : null;
            const varName = dId.type === 'Identifier' ? String(dId.name) : null;

            if (varName && init && cname === 'state' && stateByName.has(varName)) {
              const sNode = stateByName.get(varName)!;
              const sId = sNode.identity.stateDeclarationId!;
              const arg0 = ((init.arguments as EstreeLikeNode[]) ?? [])[0];
              const initCode = arg0
                ? lowerEstreeNodeToEs2022(arg0, jsNode.rawCode, 0, {
                    ...baseLowerCtx,
                    parentScopePath: `${jsNode.identity.nodeId}/state:${varName}`,
                  })
                : 'undefined';
              splices.push({
                start: init.start,
                end: init.end,
                code: `${syms.rtSym}.ensureStateSlot(${JSON.stringify(sId)}, () => (${initCode}), { initOnce: true })`,
              });

              const symInfo = (blockScope ? blockScope.symbols : analyzer.documentSymbols).get(varName);
              const sDesc: StateDeclarationDescriptor = {
                stateDeclarationId: sId,
                name: varName,
                scopeId,
                blockId,
                stateIdentity: this.buildInstanceIdentity(blockId),
                initializerKind: sNode.initializerKind,
                initializerCode: initCode,
                staticInitType: symInfo?.initStaticType?.kind ?? 'unknown',
                serializable: sNode.serializable,
                initPolicy: 'INIT_ONCE_PRESERVE_USER_STATE',
                fragmentId,
                sourceSpan: sNode.sourceSpan,
              };
              newStates.push(sDesc);
              newMappings.push({ targetId: sId, targetKind: 'state', sourceSpan: sNode.sourceSpan });
              continue;
            }

            if (varName && init && cname === 'derived' && derivedByName.has(varName)) {
              const dNode = derivedByName.get(varName)!;
              const dId = dNode.identity.stateDeclarationId!;
              const fnArg = ((init.arguments as EstreeLikeNode[]) ?? [])[0];
              const fnCode = fnArg
                ? lowerEstreeNodeToEs2022(fnArg, jsNode.rawCode, 0, {
                    ...baseLowerCtx,
                    parentScopePath: `${jsNode.identity.nodeId}/derived:${varName}`,
                  })
                : '() => undefined';
              const resolvedDepIds: string[] = [];
              for (const depSym of dNode.dependencies) {
                const depTarget = this.resolveDependencyId(depSym, blockScope, analyzer);
                const depId = depTarget?.targetId ?? buildStateDeclarationId(scopeId, depSym);
                resolvedDepIds.push(depId);
                addUniqueDep(dId, depId, depTarget?.kind ?? 'reads_state');
              }
              splices.push({
                start: init.start,
                end: init.end,
                code: `${syms.rtSym}.defineDerivedSlot(${JSON.stringify(dId)}, ${JSON.stringify(resolvedDepIds)}, () => ${syms.rtSym}.withReadOnlyBarrier("PURE_DERIVED", ${fnCode}))`,
              });

              const dDesc: DerivedDeclarationDescriptor = {
                derivedDeclarationId: dId,
                name: varName,
                scopeId,
                blockId,
                expressionCode: fnCode,
                dependencies: resolvedDepIds,
                pure: dNode.pure,
                requiresReadOnlyBarrier: true,
                fragmentId,
                sourceSpan: dNode.sourceSpan,
              };
              newDerived.push(dDesc);
              newMappings.push({ targetId: dId, targetKind: 'derived', sourceSpan: dNode.sourceSpan });
              continue;
            }

            if (varName && init && cname === 'resource' && resourceByName.has(varName)) {
              const rNode = resourceByName.get(varName)!;
              const rId = rNode.identity.stateDeclarationId!;
              const normParams = normalizeJsonObject(rNode.params);
              splices.push({
                start: init.start,
                end: init.end,
                code: `${syms.rtSym}.bindResourceSlot(${JSON.stringify(rId)}, ${JSON.stringify(rNode.resourceKind)}, ${JSON.stringify(normParams)})`,
              });

              stagedResourceRev += 1;
              const rDesc: ResourceDescriptor = {
                resourceId: rId,
                declarationId: rId,
                nodeId: rNode.identity.nodeId,
                messageId: this.messageId,
                blockId,
                scopeId,
                name: varName,
                kind: rNode.resourceKind,
                normalizedParameters: normParams,
                authoritative: rNode.authoritative,
                readOnly: true,
                targetComponentNodeIds: [],
                readyForPrefetch: true,
                revision: stagedResourceRev,
                sourceSpan: rNode.sourceSpan,
              };
              newResources.push(rDesc);
              newMappings.push({ targetId: rId, targetKind: 'resource', sourceSpan: rNode.sourceSpan });
              continue;
            }

            // General VariableDeclarator (e.g. `const hdr = <Text>Hi</Text>` or `const draw = () => <Card/>`)
            const loweredDecl = lowerEstreeNodeToEs2022(decl, jsNode.rawCode, 0, {
              ...baseLowerCtx,
              parentScopePath: varName
                ? `${jsNode.identity.nodeId}/var:${varName}`
                : `${jsNode.identity.nodeId}/decl:${sIdx}`,
            });
            if (loweredDecl !== jsNode.rawCode.slice(decl.start, decl.end)) {
              splices.push({ start: decl.start, end: decl.end, code: loweredDecl });
            }
          }
          continue;
        }

        // Any other Statement / FunctionDeclaration in `estree.body`
        const stmtScopePath =
          stmt.type === 'FunctionDeclaration' &&
          stmt.id &&
          typeof (stmt.id as EstreeLikeNode).name === 'string'
            ? `${jsNode.identity.nodeId}/fn:${String((stmt.id as EstreeLikeNode).name)}`
            : `${jsNode.identity.nodeId}/stmt:${sIdx}`;
        const loweredStmt = lowerEstreeNodeToEs2022(stmt, jsNode.rawCode, 0, {
          ...baseLowerCtx,
          parentScopePath: stmtScopePath,
        });
        if (loweredStmt !== jsNode.rawCode.slice(stmt.start, stmt.end)) {
          splices.push({ start: stmt.start, end: stmt.end, code: loweredStmt });
        }
      }

      // Record cross-block & block-level symbol dependencies referenced anywhere in this JS block
      const refCandidates = new Set<string>();
      collectReferencedSymbolCandidates(estree, refCandidates);
      for (const refName of refCandidates) {
        if (SAFE_BUILTINS.has(refName) || declaredSet.has(refName)) continue;
        const depTarget = this.resolveDependencyId(refName, blockScope, analyzer);
        if (depTarget) {
          addUniqueDep(fragmentId, depTarget.targetId, depTarget.kind);
        }
      }

      splices.sort((a, b) => b.start - a.start);
      let transformedBody = jsNode.rawCode;
      for (const sp of splices) {
        transformedBody = `${transformedBody.slice(0, sp.start)}${sp.code}${transformedBody.slice(sp.end)}`;
      }

      const importedDocSet = new Set(importedDocSyms);
      const priorBlockSet = new Set(priorBlockSyms);
      const rtDestructured = ['batch', 'catalog'].filter(
        (h) => !declaredSet.has(h) && !importedDocSet.has(h) && !priorBlockSet.has(h),
      );
      const rtHelperLine =
        rtDestructured.length > 0 ? `  const { ${rtDestructured.join(', ')} } = ${syms.rtSym};` : '';
      const docImportLine =
        importedDocSyms.length > 0
          ? `  const { ${importedDocSyms.join(', ')} } = ${syms.docScopeSym}.symbols;\n`
          : '';
      const blockImportLine =
        priorBlockSyms.length > 0
          ? `  const { ${priorBlockSyms.join(', ')} } = ${syms.scopeSym}.symbols;\n`
          : '';
      const exportLine =
        jsNode.declarations.length > 0
          ? `\n  ${syms.scopeSym}.exportSymbols({ ${Array.from(declaredSet).join(', ')} });`
          : '';

      const lines = [`(function ${syms.scopeLogicFnSym}(${syms.rtSym}, ${syms.docScopeSym}, ${syms.scopeSym}) {`, `  "use strict";`];
      if (rtHelperLine) lines.push(rtHelperLine);
      lines.push(docImportLine + blockImportLine + `  ${transformedBody}${exportLine}`);
      lines.push(`})`);
      fullCode = lines.join('\n');

      if (this.debugCodegenCorruptHook) {
        fullCode = this.debugCodegenCorruptHook({
          fragmentId,
          kind: 'scope_logic',
          scopeId,
          generatedCode: fullCode,
        });
      }

      currentStage = 'ES2022_CODEGEN_VERIFY';
      verifyPureEs2022Syntax(fullCode);
    } catch (err) {
      const failure = buildCodegenFailureRecord({
        err,
        stage: currentStage,
        fragmentId,
        targetNodeId: jsNode.identity.nodeId,
        affectedBlock: blockId,
        sourceSpan: jsNode.sourceSpan,
        recoveryAction: 'isolate_block',
      });
      this.totalCodegenMs += performance.now() - t0;
      return {
        ...this.emptyDelta(),
        codegenFailures: [failure],
      };
    }

    // 3. Commit all verified descriptors atomically
    this.resourceRevisionCounter = stagedResourceRev;
    const committedMappings: SourceMapping[] = [];
    for (const sDesc of newStates) this.stateDecls.set(sDesc.stateDeclarationId, sDesc);
    for (const dDesc of newDerived) this.derivedDecls.set(dDesc.derivedDeclarationId, dDesc);
    for (const rDesc of newResources) this.resources.set(rDesc.resourceId, rDesc);
    const committedDeps: ProgramDependency[] = [];
    for (const dep of newDeps) this.commitUniqueDependency(dep, committedDeps);
    for (const m of newMappings) this.upsertSourceMapping(m, committedMappings);

    const requiredFragments = Array.from(
      new Set([...analyzer.docLogicFragmentIds, ...(blockScope ? blockScope.logicFragmentIds : [])]),
    );

    let embeddedEvtSeq = 0;
    for (const ev of embeddedEvents) {
      const baseEvId = `${ev.elementScopePath}:event:${ev.eventName}`;
      const evId = this.eventDescs.has(baseEvId) ? `${baseEvId}:${embeddedEvtSeq++}` : baseEvId;
      const evDesc: EventFunctionDescriptor = {
        eventId: evId,
        targetNodeId: ev.elementScopePath,
        blockId,
        scopeId,
        componentType: ev.componentType,
        eventName: ev.eventName,
        handlerKind: ev.handlerKind,
        referencedFunctionName: ev.referencedFunctionName,
        deliveryMode: ev.deliveryMode,
        payloadType: ev.payloadType,
        transactional: true,
        rollbackOnException: true,
        fragmentId,
        readyWhenFragmentIds: [fragmentId, ...requiredFragments],
        sourceSpan: jsNode.sourceSpan,
      };
      this.eventDescs.set(evId, evDesc);
      newEvents.push(evDesc);
      this.upsertSourceMapping(
        { targetId: evId, targetKind: 'event', sourceSpan: jsNode.sourceSpan },
        committedMappings,
      );
    }

    const fragment: ProgramFragment = {
      fragmentId,
      fragmentVersion: 1,
      kind: 'scope_logic',
      scopeId,
      blockId,
      targetNodeId: jsNode.identity.nodeId,
      executionContext: 'INITIALIZATION',
      readOnlyWriteBarrier: false,
      transactional: false,
      immutable: true,
      exportedSymbols: Array.from(declaredSet),
      requiredScopeIds: scopeId === 'doc' ? ['doc'] : ['doc', scopeId],
      requiredFragmentIds: requiredFragments,
      code: fullCode,
      codeHash: computeDeterministicHash(fullCode),
      syntaxVerifiedEs2022: true,
      sourceSpan: jsNode.sourceSpan,
    };

    this.fragments.set(fragmentId, fragment);
    if (scopeId === 'doc') {
      analyzer.docLogicFragmentIds.push(fragmentId);
    } else if (blockScope) {
      blockScope.logicFragmentIds.push(fragmentId);
    }
    this.upsertSourceMapping(
      { targetId: fragmentId, targetKind: 'fragment', sourceSpan: jsNode.sourceSpan },
      committedMappings,
    );

    const codeBytes = Buffer.byteLength(fullCode, 'utf8');
    this.totalCodegenBytes += codeBytes;
    this.totalCodegenMs += performance.now() - t0;

    return {
      fragments: [fragment],
      stateDeclarations: newStates,
      derivedDeclarations: newDerived,
      eventDescriptors: newEvents,
      componentInstructions: [],
      resources: newResources,
      resourceBindings: [],
      dependencies: committedDeps,
      runtimeValidations: [],
      sourceMappings: committedMappings,
      codegenBytes: codeBytes,
      codegenFailures: [],
    };
  }

  /**
   * Compiles an ELIGIBLE JSX expression or event handler into a pure ES2022 ProgramFragment
   * with full symbol hygiene and structured error isolation.
   */
  compileExpressionFragment(opts: {
    fragmentId: string;
    targetNodeId: string;
    scopeId: string;
    blockId: string;
    rawExpr: string;
    estree: EstreeLikeNode;
    referencedIdentifiers: readonly string[];
    context: EvaluationContext;
    deliveryMode?: EventDeliveryMode;
    parentScopePath: string;
    sourceSpan: SourceSpan;
    blockScope: BlockScopeRecord;
    analyzer: IncrementalSemanticAnalyzer;
    recoveryAction?: RecoveryAction;
  }):
    | {
        readonly ok: true;
        readonly fragment: ProgramFragment;
        readonly dependencies: readonly ProgramDependency[];
        readonly sourceMappings: readonly SourceMapping[];
        readonly codegenBytes: number;
      }
    | {
        readonly ok: false;
        readonly failure: CodegenIsolationFailure;
      } {
    const t0 = performance.now();
    const blockSyms: string[] = [];
    const docSyms: string[] = [];
    const deps: ProgramDependency[] = [];

    const effectiveRefs = new Set<string>(opts.referencedIdentifiers);
    collectFreeNestedJsxEventIdentifiers(opts.estree, effectiveRefs);

    for (const ref of effectiveRefs) {
      if (SAFE_BUILTINS.has(ref)) continue;
      if (opts.blockScope.symbols.has(ref)) {
        blockSyms.push(ref);
      } else if (opts.analyzer.documentSymbols.has(ref)) {
        docSyms.push(ref);
      }
      const depTarget = this.resolveDependencyId(ref, opts.blockScope, opts.analyzer);
      if (depTarget) {
        deps.push({
          fromId: opts.fragmentId,
          toId: depTarget.targetId,
          kind: depTarget.kind,
        });
      }
    }

    const usedIds = collectUsedIdentifiersFromEstree(opts.estree);
    for (const s of blockSyms) usedIds.add(s);
    for (const s of docSyms) usedIds.add(s);
    for (const s of effectiveRefs) usedIds.add(s);
    const syms = allocateHygienicCompilerSymbols(usedIds);

    const isEvent = opts.context === 'EVENT_HANDLER';
    const kind = isEvent
      ? 'event_handler'
      : opts.context === 'PURE_PROP'
        ? 'prop_expression'
        : 'render_expression';
    let fullCode = '';
    let currentStage: CompilationStage = 'JSX_LOWERING';

    try {
      const lowered = lowerEstreeNodeToEs2022(
        opts.estree,
        `(${opts.rawExpr})`,
        0,
        {
          rtSym: syms.rtSym,
          registry: this.registry,
          parentScopePath: opts.parentScopePath,
        },
        0,
      );

      const importedSet = new Set([...docSyms, ...blockSyms]);
      const rtDestructured = ['batch', 'catalog'].filter((h) => !importedSet.has(h));
      const rtHelperLine =
        rtDestructured.length > 0 ? `  const { ${rtDestructured.join(', ')} } = ${syms.rtSym};` : '';
      const docLine =
        docSyms.length > 0 ? `  const { ${docSyms.join(', ')} } = ${syms.docScopeSym}.symbols;\n` : '';
      const blkLine =
        blockSyms.length > 0 ? `  const { ${blockSyms.join(', ')} } = ${syms.blockScopeSym}.symbols;\n` : '';
      const returnBody = isEvent
        ? `  return ${syms.rtSym}.createEventTransaction(${JSON.stringify(opts.deliveryMode ?? 'discrete_barrier')}, (${lowered}));`
        : `  return ${syms.rtSym}.withReadOnlyBarrier(${JSON.stringify(opts.context)}, () => (${lowered}));`;

      const lines = [
        `(function ${syms.unitFnSym}(${syms.rtSym}, ${syms.docScopeSym}, ${syms.blockScopeSym}) {`,
        `  "use strict";`,
      ];
      if (rtHelperLine) lines.push(rtHelperLine);
      lines.push(docLine + blkLine + returnBody);
      lines.push(`})`);
      fullCode = lines.join('\n');

      if (this.debugCodegenCorruptHook) {
        fullCode = this.debugCodegenCorruptHook({
          fragmentId: opts.fragmentId,
          kind,
          scopeId: opts.scopeId,
          generatedCode: fullCode,
        });
      }

      currentStage = 'ES2022_CODEGEN_VERIFY';
      verifyPureEs2022Syntax(fullCode);
    } catch (err) {
      const failure = buildCodegenFailureRecord({
        err,
        stage: currentStage,
        fragmentId: opts.fragmentId,
        targetNodeId: opts.targetNodeId,
        affectedBlock: opts.blockId,
        sourceSpan: opts.sourceSpan,
        recoveryAction: opts.recoveryAction ?? (isEvent ? 'disable_event' : 'isolate_node'),
      });
      this.totalCodegenMs += performance.now() - t0;
      return { ok: false, failure };
    }

    const reqFrags = Array.from(
      new Set([...opts.analyzer.docLogicFragmentIds, ...opts.blockScope.logicFragmentIds]),
    );

    const fragment: ProgramFragment = {
      fragmentId: opts.fragmentId,
      fragmentVersion: 1,
      kind,
      scopeId: opts.scopeId,
      blockId: opts.blockId,
      targetNodeId: opts.targetNodeId,
      executionContext: opts.context,
      readOnlyWriteBarrier: !isEvent,
      transactional: isEvent,
      immutable: true,
      exportedSymbols: [],
      requiredScopeIds: ['doc', opts.scopeId],
      requiredFragmentIds: reqFrags,
      code: fullCode,
      codeHash: computeDeterministicHash(fullCode),
      syntaxVerifiedEs2022: true,
      sourceSpan: opts.sourceSpan,
    };

    this.fragments.set(opts.fragmentId, fragment);
    const committedDeps: ProgramDependency[] = [];
    for (const dep of deps) this.commitUniqueDependency(dep, committedDeps);
    const committedMappings: SourceMapping[] = [];
    this.upsertSourceMapping(
      {
        targetId: opts.fragmentId,
        targetKind: 'fragment',
        sourceSpan: opts.sourceSpan,
      },
      committedMappings,
    );

    const codeBytes = Buffer.byteLength(fullCode, 'utf8');
    this.totalCodegenBytes += codeBytes;
    this.totalCodegenMs += performance.now() - t0;

    return {
      ok: true,
      fragment,
      dependencies: committedDeps,
      sourceMappings: committedMappings,
      codegenBytes: codeBytes,
    };
  }

  /**
   * Registers/updates a ComponentInstruction for a Markdown, JSXElement, JSXFragment, Text, Expression, or ErrorNode,
   * and generates any newly closed prop/event/render expression fragments ONCE.
   */
  upsertComponentNodeInstruction(opts: {
    node: JSXElementNode | JSXFragmentNode | MarkdownNode | TextNode | ErrorNode;
    parentNodeId: string | null;
    ordinalIndex: number;
    contract: ComponentContract | null;
    blockScope: BlockScopeRecord | null;
    analyzer: IncrementalSemanticAnalyzer;
    exprEstreeByNodeId?: ReadonlyMap<string, EstreeLikeNode>;
    openingTagSpan?: SourceSpan;
  }): GeneratedBlockProgramDelta {
    const {
      node,
      parentNodeId,
      ordinalIndex,
      contract,
      blockScope,
      analyzer,
      exprEstreeByNodeId,
      openingTagSpan,
    } = opts;
    const nodeId = node.identity.nodeId;
    const blockId = node.identity.blockId;
    const scopeId = node.scope.scopeId;

    if (node.type === 'Markdown') {
      const inst: ComponentInstruction = {
        nodeId,
        blockId: null,
        scopeId: 'doc',
        parentNodeId: null,
        ordinalIndex,
        instructionKind: 'markdown',
        componentType: null,
        localKey: null,
        props: EMPTY_PROPS,
        events: EMPTY_EVENTS,
        childNodeIds: EMPTY_CHILD_IDS,
        syntheticAutoClosed: Boolean(node.syntheticAutoClosed),
        completionStatus: node.completionStatus,
        executionEligibility: 'NOT_APPLICABLE',
        sourceSpan: node.sourceSpan,
      };
      this.componentInstructions.set(nodeId, inst);
      return {
        fragments: EMPTY_FRAGMENTS,
        stateDeclarations: EMPTY_STATES,
        derivedDeclarations: EMPTY_DERIVED,
        eventDescriptors: EMPTY_EVENT_DESCS,
        componentInstructions: [inst],
        resources: EMPTY_RESOURCES,
        resourceBindings: EMPTY_RES_BINDINGS,
        dependencies: EMPTY_DEPS,
        runtimeValidations: EMPTY_VALIDATIONS,
        sourceMappings: EMPTY_MAPPINGS,
        codegenBytes: 0,
        codegenFailures: EMPTY_FAILURES,
      };
    }

    if (node.type === 'Text') {
      const inst = this.registerTextNodeInstruction({
        nodeId,
        blockId,
        scopeId,
        parentNodeId,
        ordinalIndex,
        completionStatus: node.completionStatus,
        sourceSpan: node.sourceSpan,
      });
      return {
        fragments: EMPTY_FRAGMENTS,
        stateDeclarations: EMPTY_STATES,
        derivedDeclarations: EMPTY_DERIVED,
        eventDescriptors: EMPTY_EVENT_DESCS,
        componentInstructions: [inst],
        resources: EMPTY_RESOURCES,
        resourceBindings: EMPTY_RES_BINDINGS,
        dependencies: EMPTY_DEPS,
        runtimeValidations: EMPTY_VALIDATIONS,
        sourceMappings: EMPTY_MAPPINGS,
        codegenBytes: 0,
        codegenFailures: EMPTY_FAILURES,
      };
    }

    if (node.type === 'ErrorNode') {
      const inst: ComponentInstruction = {
        nodeId,
        blockId,
        scopeId,
        parentNodeId,
        ordinalIndex,
        instructionKind: 'error',
        componentType: null,
        localKey: null,
        errorCode: node.errorCode,
        props: EMPTY_PROPS,
        events: EMPTY_EVENTS,
        childNodeIds: EMPTY_CHILD_IDS,
        syntheticAutoClosed: false,
        completionStatus: node.completionStatus,
        executionEligibility: 'BLOCKED_INVALID',
        sourceSpan: node.sourceSpan,
      };
      this.componentInstructions.set(nodeId, inst);
      return {
        fragments: EMPTY_FRAGMENTS,
        stateDeclarations: EMPTY_STATES,
        derivedDeclarations: EMPTY_DERIVED,
        eventDescriptors: EMPTY_EVENT_DESCS,
        componentInstructions: [inst],
        resources: EMPTY_RESOURCES,
        resourceBindings: EMPTY_RES_BINDINGS,
        dependencies: EMPTY_DEPS,
        runtimeValidations: EMPTY_VALIDATIONS,
        sourceMappings: EMPTY_MAPPINGS,
        codegenBytes: 0,
        codegenFailures: EMPTY_FAILURES,
      };
    }

    if (node.type === 'JSXFragment') {
      const childNodeIds: string[] = [];
      for (let i = 0; i < node.children.length; i += 1) {
        const c = node.children[i];
        if (c.type !== 'PendingNode') childNodeIds.push(c.identity.nodeId);
      }
      const inst: ComponentInstruction = {
        nodeId,
        blockId,
        scopeId,
        parentNodeId,
        ordinalIndex,
        instructionKind: 'fragment',
        componentType: 'Fragment',
        localKey: null,
        props: EMPTY_PROPS,
        events: EMPTY_EVENTS,
        childNodeIds,
        syntheticAutoClosed: node.syntheticAutoClosed,
        completionStatus: node.completionStatus,
        executionEligibility: node.executionEligibility,
        sourceSpan: node.sourceSpan,
      };
      this.componentInstructions.set(nodeId, inst);
      const fragMappings: SourceMapping[] = [];
      this.upsertComponentSourceMapping(nodeId, node.sourceSpan, openingTagSpan, fragMappings);
      return {
        fragments: EMPTY_FRAGMENTS,
        stateDeclarations: EMPTY_STATES,
        derivedDeclarations: EMPTY_DERIVED,
        eventDescriptors: EMPTY_EVENT_DESCS,
        componentInstructions: [inst],
        resources: EMPTY_RESOURCES,
        resourceBindings: EMPTY_RES_BINDINGS,
        dependencies: EMPTY_DEPS,
        runtimeValidations: EMPTY_VALIDATIONS,
        sourceMappings: fragMappings,
        codegenBytes: 0,
        codegenFailures: EMPTY_FAILURES,
      };
    }

    // JSXElement — fast-path static-only elements with zero intermediate array allocations
    const hasDynamicExprOrEvent =
      node.events.length > 0 || node.attributes.some((a) => a.valueKind === 'expression');
    const t0 = hasDynamicExprOrEvent ? performance.now() : 0;
    const hasAttrsOrEvents = node.attributes.length > 0 || node.events.length > 0;
    let newFragments: ProgramFragment[] | null = null;
    let newEvents: EventFunctionDescriptor[] | null = null;
    let newDeps: ProgramDependency[] | null = null;
    let newValidations: RuntimePropValidationRequirement[] | null = null;
    const newMappings: SourceMapping[] = [];
    let updatedResources: ResourceDescriptor[] | null = null;
    let newResourceBindings: ResourceTargetBindingDelta[] | null = null;
    let failures: CodegenIsolationFailure[] | null = null;
    let bytes = 0;

    let propBindings: ComponentPropBinding[] | null = null;
    let eventRefs: ComponentEventRef[] | null = null;
    let stagedResourceTargets: Array<{ rId: string; propName: string }> | null = null;

    if (hasAttrsOrEvents && blockScope && node.completionStatus !== 'REJECTED') {
      for (let ai = 0; ai < node.attributes.length; ai += 1) {
        const a = node.attributes[ai];
        if (a.name === 'key' || a.completionStatus !== 'COMMITTED') continue;
        const propDef = contract?.propsByName.get(a.name) ?? null;

        if (a.valueKind === 'string' || a.valueKind === 'boolean_shorthand') {
          if (propBindings === null) propBindings = [];
          propBindings.push({
            kind: 'static_literal',
            propName: a.name,
            value: a.literalValue ?? null,
            staticTypeStatus: a.staticTypeStatus ?? 'NOT_APPLICABLE',
          });
          continue;
        }

        if (a.valueKind === 'expression' && a.expression && a.expression.executionEligibility === 'ELIGIBLE') {
          const trimmedIdent = a.expression.raw.trim();
          if (propDef?.valueType === 'state_signal') {
            const sym = analyzer.lookupSymbol(trimmedIdent, [], blockScope);
            if (sym && sym.info.kind === 'state') {
              const sId = sym.info.declarationId ?? buildStateDeclarationId(sym.info.scopeId, trimmedIdent);
              if (propBindings === null) propBindings = [];
              propBindings.push({
                kind: 'state_bind',
                propName: a.name,
                stateDeclarationId: sId,
                symbolName: trimmedIdent,
                bindValueType: contract?.stateBinding.bindValueType ?? null,
                staticTypeStatus: a.staticTypeStatus ?? 'STATIC_VALID',
              });
              if (newDeps === null) newDeps = [];
              this.commitUniqueDependency({ fromId: nodeId, toId: sId, kind: 'binds_state' }, newDeps);
              continue;
            }
          }

          if (propDef?.valueType === 'resource_handle') {
            const sym = analyzer.lookupSymbol(trimmedIdent, [], blockScope);
            if (sym && sym.info.kind === 'resource') {
              const rId = sym.info.declarationId ?? buildResourceDeclarationId(sym.info.scopeId, trimmedIdent);
              if (propBindings === null) propBindings = [];
              propBindings.push({
                kind: 'resource_bind',
                propName: a.name,
                resourceId: rId,
                symbolName: trimmedIdent,
                staticTypeStatus: a.staticTypeStatus ?? 'STATIC_VALID',
              });
              if (stagedResourceTargets === null) stagedResourceTargets = [];
              stagedResourceTargets.push({ rId, propName: a.name });
              if (newDeps === null) newDeps = [];
              this.commitUniqueDependency({ fromId: nodeId, toId: rId, kind: 'reads_resource' }, newDeps);
              continue;
            }
          }

          const fragId = `frag::${a.expression.identity.nodeId}`;
          let propFailed = false;
          if (!this.fragments.has(fragId)) {
            const estree = exprEstreeByNodeId?.get(a.expression.identity.nodeId);
            if (estree) {
              const built = this.compileExpressionFragment({
                fragmentId: fragId,
                targetNodeId: nodeId,
                scopeId,
                blockId: blockId ?? scopeId,
                rawExpr: a.expression.raw,
                estree,
                referencedIdentifiers: a.expression.referencedIdentifiers,
                context: 'PURE_PROP',
                parentScopePath: nodeId,
                sourceSpan: a.expression.sourceSpan,
                blockScope,
                analyzer,
                recoveryAction: 'drop_prop',
              });
              if (built.ok) {
                if (newFragments === null) newFragments = [];
                newFragments.push(built.fragment);
                if (built.dependencies.length > 0) {
                  if (newDeps === null) newDeps = [];
                  newDeps.push(...built.dependencies);
                }
                newMappings.push(...built.sourceMappings);
                bytes += built.codegenBytes;
                for (const dep of built.dependencies) {
                  if (dep.kind === 'reads_resource') {
                    if (stagedResourceTargets === null) stagedResourceTargets = [];
                    stagedResourceTargets.push({ rId: dep.toId, propName: a.name });
                  }
                }
              } else {
                if (failures === null) failures = [];
                failures.push(built.failure);
                propFailed = true;
              }
            }
          }

          if (propFailed) continue;

          if (propBindings === null) propBindings = [];
          propBindings.push({
            kind: 'expression_thunk',
            propName: a.name,
            fragmentId: fragId,
            containsJsx: a.expression.containsJsx,
            staticTypeStatus: a.staticTypeStatus ?? 'RUNTIME_VALIDATION_REQUIRED',
          });

          if (a.staticTypeStatus === 'RUNTIME_VALIDATION_REQUIRED' && propDef) {
            const rvKey = `${nodeId}::${a.name}`;
            if (!this.runtimeValidationKeys.has(rvKey)) {
              this.runtimeValidationKeys.add(rvKey);
              const rv: RuntimePropValidationRequirement = {
                nodeId,
                componentType: node.componentName,
                propName: a.name,
                expectedValueType: propDef.valueType,
                ...(propDef.enumValues ? { enumValues: propDef.enumValues } : {}),
                fragmentId: fragId,
                sourceSpan: a.sourceSpan,
              };
              this.runtimeValidations.push(rv);
              if (newValidations === null) newValidations = [];
              newValidations.push(rv);
            }
          }
        }
      }

      for (let ei = 0; ei < node.events.length; ei += 1) {
        const ev = node.events[ei];
        if (ev.completionStatus !== 'COMMITTED' || ev.executionEligibility !== 'ELIGIBLE') continue;
        if (ev.handlerKind !== 'arrow_function' && ev.handlerKind !== 'function_reference') continue;
        const evContract = contract?.eventsByName.get(ev.eventName);
        const deliveryMode: EventDeliveryMode = evContract?.deliveryMode ?? 'discrete_barrier';
        const payloadType = evContract?.payloadType ?? 'unknown';
        const eventId = ev.identity.nodeId;
        const fragId = `frag::${ev.expression.identity.nodeId}`;

        let eventFailed = false;
        if (!this.fragments.has(fragId)) {
          const estree = exprEstreeByNodeId?.get(ev.expression.identity.nodeId);
          if (estree) {
            const built = this.compileExpressionFragment({
              fragmentId: fragId,
              targetNodeId: nodeId,
              scopeId,
              blockId: blockId ?? scopeId,
              rawExpr: ev.expression.raw,
              estree,
              referencedIdentifiers: ev.expression.referencedIdentifiers,
              context: 'EVENT_HANDLER',
              deliveryMode,
              parentScopePath: nodeId,
              sourceSpan: ev.expression.sourceSpan,
              blockScope,
              analyzer,
              recoveryAction: 'disable_event',
            });
            if (built.ok) {
              if (newFragments === null) newFragments = [];
              newFragments.push(built.fragment);
              if (built.dependencies.length > 0) {
                if (newDeps === null) newDeps = [];
                newDeps.push(...built.dependencies);
              }
              newMappings.push(...built.sourceMappings);
              bytes += built.codegenBytes;
            } else {
              if (failures === null) failures = [];
              failures.push(built.failure);
              eventFailed = true;
            }
          }
        }

        if (eventFailed) continue;

        const frag = this.fragments.get(fragId);
        if (!this.eventDescs.has(eventId)) {
          const evDesc: EventFunctionDescriptor = {
            eventId,
            targetNodeId: nodeId,
            blockId: blockId ?? scopeId,
            scopeId,
            componentType: node.componentName,
            eventName: ev.eventName,
            handlerKind: ev.handlerKind,
            referencedFunctionName:
              ev.handlerKind === 'function_reference' ? ev.expression.raw.trim() : null,
            deliveryMode,
            payloadType,
            transactional: true,
            rollbackOnException: true,
            fragmentId: fragId,
            readyWhenFragmentIds: [fragId, ...(frag?.requiredFragmentIds ?? [])],
            sourceSpan: ev.sourceSpan,
          };
          this.eventDescs.set(eventId, evDesc);
          if (newEvents === null) newEvents = [];
          newEvents.push(evDesc);
          this.upsertSourceMapping(
            { targetId: eventId, targetKind: 'event', sourceSpan: ev.sourceSpan },
            newMappings,
          );
        }

        if (eventRefs === null) eventRefs = [];
        eventRefs.push({
          eventName: ev.eventName,
          eventId,
          fragmentId: fragId,
          deliveryMode,
        });
      }
    }

    const hasFailures = failures !== null && failures.length > 0;
    const effectiveStatus =
      hasFailures && node.completionStatus === 'COMMITTED'
        ? 'RECOVERABLE'
        : node.completionStatus;
    const effectiveElig = hasFailures ? 'BLOCKED_INVALID' : node.executionEligibility;

    if (effectiveStatus === 'REJECTED' || effectiveElig === 'BLOCKED_INVALID') {
      if (this.resources.size > 0) {
        if (newResourceBindings === null) newResourceBindings = [];
        this.unbindNodeFromAllResources(nodeId, newResourceBindings);
      }
    } else if (stagedResourceTargets !== null) {
      for (const st of stagedResourceTargets) {
        const existingRes = this.resources.get(st.rId);
        if (existingRes && !existingRes.targetComponentNodeIds.includes(nodeId)) {
          const updated: ResourceDescriptor = {
            ...existingRes,
            targetComponentNodeIds: [...existingRes.targetComponentNodeIds, nodeId],
          };
          this.resources.set(st.rId, updated);
          if (updatedResources === null) updatedResources = [];
          updatedResources.push(updated);
          if (newResourceBindings === null) newResourceBindings = [];
          newResourceBindings.push({
            op: 'BIND_RESOURCE_TARGET',
            resourceId: st.rId,
            declarationId: existingRes.declarationId,
            messageId: this.messageId,
            scopeId: existingRes.scopeId,
            targetComponentNodeId: nodeId,
            propName: st.propName,
            resourceRevision: existingRes.revision,
          });
        }
      }
    }

    let childNodeIds: readonly string[];
    if (node.children.length === 0) {
      childNodeIds = EMPTY_CHILD_IDS;
    } else {
      const cIds: string[] = [];
      for (let ci = 0; ci < node.children.length; ci += 1) {
        const c = node.children[ci];
        if (c.type !== 'PendingNode') cIds.push(c.identity.nodeId);
      }
      childNodeIds = cIds;
    }

    const inst: ComponentInstruction = {
      nodeId,
      blockId,
      scopeId,
      parentNodeId,
      ordinalIndex,
      instructionKind: 'element',
      componentType: node.componentName,
      localKey: node.identity.localKey,
      props: propBindings ?? EMPTY_PROPS,
      events: eventRefs ?? EMPTY_EVENTS,
      childNodeIds,
      syntheticAutoClosed: node.syntheticAutoClosed,
      completionStatus: effectiveStatus,
      executionEligibility: effectiveElig,
      sourceSpan: node.sourceSpan,
    };
    this.componentInstructions.set(nodeId, inst);
    this.upsertComponentSourceMapping(nodeId, node.sourceSpan, openingTagSpan, newMappings);

    if (hasDynamicExprOrEvent) {
      this.totalCodegenMs += performance.now() - t0;
    }
    return {
      fragments: newFragments ?? EMPTY_FRAGMENTS,
      stateDeclarations: EMPTY_STATES,
      derivedDeclarations: EMPTY_DERIVED,
      eventDescriptors: newEvents ?? EMPTY_EVENT_DESCS,
      componentInstructions: [inst],
      resources: updatedResources ?? EMPTY_RESOURCES,
      resourceBindings: newResourceBindings ?? EMPTY_RES_BINDINGS,
      dependencies: newDeps ?? EMPTY_DEPS,
      runtimeValidations: newValidations ?? EMPTY_VALIDATIONS,
      sourceMappings: newMappings,
      codegenBytes: bytes,
      codegenFailures: failures ?? EMPTY_FAILURES,
    };
  }

  compileChildRenderExpression(opts: {
    exprNodeId: string;
    rawExpr: string;
    estree: EstreeLikeNode;
    referencedIdentifiers: readonly string[];
    nestedJsxElements?: readonly JSXElementNode[];
    parentNodeId: string;
    ordinalIndex: number;
    sourceSpan: SourceSpan;
    blockScope: BlockScopeRecord;
    analyzer: IncrementalSemanticAnalyzer;
  }): GeneratedBlockProgramDelta {
    const fragId = `frag::${opts.exprNodeId}`;
    const newFrags: ProgramFragment[] = [];
    const newEvents: EventFunctionDescriptor[] = [];
    const newMappings: SourceMapping[] = [];
    const newDeps: ProgramDependency[] = [];
    let bytes = 0;

    if (!this.fragments.has(fragId)) {
      const built = this.compileExpressionFragment({
        fragmentId: fragId,
        targetNodeId: opts.exprNodeId,
        scopeId: opts.blockScope.blockId,
        blockId: opts.blockScope.blockId,
        rawExpr: opts.rawExpr,
        estree: opts.estree,
        referencedIdentifiers: opts.referencedIdentifiers,
        context: 'PURE_RENDER',
        parentScopePath: opts.parentNodeId,
        sourceSpan: opts.sourceSpan,
        blockScope: opts.blockScope,
        analyzer: opts.analyzer,
        recoveryAction: 'isolate_node',
      });
      if (!built.ok) {
        const failedInst: ComponentInstruction = {
          nodeId: opts.exprNodeId,
          blockId: opts.blockScope.blockId,
          scopeId: opts.blockScope.blockId,
          parentNodeId: opts.parentNodeId,
          ordinalIndex: opts.ordinalIndex,
          instructionKind: 'expression',
          componentType: null,
          localKey: null,
          props: EMPTY_PROPS,
          events: EMPTY_EVENTS,
          childNodeIds: EMPTY_CHILD_IDS,
          syntheticAutoClosed: false,
          completionStatus: 'REJECTED',
          executionEligibility: 'BLOCKED_INVALID',
          sourceSpan: opts.sourceSpan,
        };
        this.componentInstructions.set(opts.exprNodeId, failedInst);
        return {
          ...this.emptyDelta(),
          componentInstructions: [failedInst],
          codegenFailures: [built.failure],
        };
      }
      newFrags.push(built.fragment);
      newDeps.push(...built.dependencies);
      newMappings.push(...built.sourceMappings);
      bytes += built.codegenBytes;
    }

    const frag = this.fragments.get(fragId);
    const collectNestedEvents = (els: readonly JSXElementNode[] | undefined): void => {
      if (!els) return;
      for (const el of els) {
        const elContract = this.registry.byName.get(el.componentName) ?? null;
        for (const ev of el.events) {
          if (ev.completionStatus !== 'COMMITTED' || ev.executionEligibility !== 'ELIGIBLE') continue;
          if (ev.handlerKind !== 'arrow_function' && ev.handlerKind !== 'function_reference') continue;
          const evId = ev.identity.nodeId;
          if (this.eventDescs.has(evId)) continue;
          const evContract = elContract?.eventsByName.get(ev.eventName);
          const deliveryMode: EventDeliveryMode = evContract?.deliveryMode ?? 'discrete_barrier';
          const payloadType = evContract?.payloadType ?? 'unknown';
          const evDesc: EventFunctionDescriptor = {
            eventId: evId,
            targetNodeId: el.identity.nodeId,
            blockId: opts.blockScope.blockId,
            scopeId: opts.blockScope.blockId,
            componentType: el.componentName,
            eventName: ev.eventName,
            handlerKind: ev.handlerKind,
            referencedFunctionName:
              ev.handlerKind === 'function_reference' ? ev.expression.raw.trim() : null,
            deliveryMode,
            payloadType,
            transactional: true,
            rollbackOnException: true,
            fragmentId: fragId,
            readyWhenFragmentIds: [fragId, ...(frag?.requiredFragmentIds ?? [])],
            sourceSpan: ev.sourceSpan,
          };
          this.eventDescs.set(evId, evDesc);
          newEvents.push(evDesc);
          this.upsertSourceMapping(
            { targetId: evId, targetKind: 'event', sourceSpan: ev.sourceSpan },
            newMappings,
          );
        }
        for (const ch of el.children) {
          if (ch.type === 'JSXElement') collectNestedEvents([ch]);
          else if (ch.type === 'Expression' && ch.nestedJsxElements) collectNestedEvents(ch.nestedJsxElements);
        }
      }
    };
    collectNestedEvents(opts.nestedJsxElements);

    const inst: ComponentInstruction = {
      nodeId: opts.exprNodeId,
      blockId: opts.blockScope.blockId,
      scopeId: opts.blockScope.blockId,
      parentNodeId: opts.parentNodeId,
      ordinalIndex: opts.ordinalIndex,
      instructionKind: 'expression',
      componentType: null,
      localKey: null,
      expressionFragmentId: fragId,
      props: EMPTY_PROPS,
      events: EMPTY_EVENTS,
      childNodeIds: EMPTY_CHILD_IDS,
      syntheticAutoClosed: false,
      completionStatus: 'COMMITTED',
      executionEligibility: 'ELIGIBLE',
      sourceSpan: opts.sourceSpan,
    };
    this.componentInstructions.set(opts.exprNodeId, inst);

    return {
      fragments: newFrags,
      stateDeclarations: EMPTY_STATES,
      derivedDeclarations: EMPTY_DERIVED,
      eventDescriptors: newEvents,
      componentInstructions: [inst],
      resources: EMPTY_RESOURCES,
      resourceBindings: EMPTY_RES_BINDINGS,
      dependencies: newDeps,
      runtimeValidations: EMPTY_VALIDATIONS,
      sourceMappings: newMappings,
      codegenBytes: bytes,
      codegenFailures: EMPTY_FAILURES,
    };
  }

  recordBlockedChildExpressionInstruction(opts: {
    exprNodeId: string;
    blockId: string | null;
    scopeId: string;
    parentNodeId: string;
    ordinalIndex: number;
    completionStatus: CompletionStatus;
    executionEligibility: ExecutionEligibility;
    sourceSpan: SourceSpan;
  }): GeneratedBlockProgramDelta {
    const inst: ComponentInstruction = {
      nodeId: opts.exprNodeId,
      blockId: opts.blockId,
      scopeId: opts.scopeId,
      parentNodeId: opts.parentNodeId,
      ordinalIndex: opts.ordinalIndex,
      instructionKind: 'expression',
      componentType: null,
      localKey: null,
      props: EMPTY_PROPS,
      events: EMPTY_EVENTS,
      childNodeIds: EMPTY_CHILD_IDS,
      syntheticAutoClosed: false,
      completionStatus: opts.completionStatus,
      executionEligibility: opts.executionEligibility,
      sourceSpan: opts.sourceSpan,
    };
    this.componentInstructions.set(opts.exprNodeId, inst);
    return {
      ...this.emptyDelta(),
      componentInstructions: [inst],
    };
  }

  exportManifest(
    revision: number,
    topLevelNodeIds: readonly string[],
    analyzer: IncrementalSemanticAnalyzer,
    streamingTopNodes?: readonly TopLevelNode[],
  ): ProgramManifest {
    const liveStreamingById = new Map<
      string,
      { readonly sourceSpan: SourceSpan; readonly childNodeIds?: readonly string[] }
    >();
    if (streamingTopNodes) {
      const collectLive = (nodes: readonly (TopLevelNode | JSXChildNode)[]): void => {
        for (const n of nodes) {
          if (n.type === 'PendingNode') continue;
          if (n.type === 'JSXElement' || n.type === 'JSXFragment') {
            if (n.syntheticAutoClosed) {
              liveStreamingById.set(n.identity.nodeId, {
                sourceSpan: n.sourceSpan,
                childNodeIds: n.children
                  .filter((c: JSXChildNode) => c.type !== 'PendingNode')
                  .map((c: JSXChildNode) => c.identity.nodeId),
              });
            }
            collectLive(n.children);
          } else if (n.type === 'Markdown' || n.type === 'Text') {
            liveStreamingById.set(n.identity.nodeId, { sourceSpan: n.sourceSpan });
          }
        }
      };
      collectLive(streamingTopNodes);
    }

    const sortedComponentInstructions = Array.from(this.componentInstructions.values())
      .map((inst) => {
        const live = liveStreamingById.get(inst.nodeId);
        if (!live) return inst;
        return {
          ...inst,
          sourceSpan: live.sourceSpan,
          ...(live.childNodeIds ? { childNodeIds: live.childNodeIds } : {}),
        };
      })
      .sort(compareComponentInstructionsCanonical);

    const mergedMappings: SourceMapping[] = [];
    for (const m of this.componentSourceMappings.values()) {
      const live = liveStreamingById.get(m.targetId);
      mergedMappings.push(live ? { ...m, sourceSpan: live.sourceSpan } : m);
    }
    for (const m of this.nonComponentSourceMappings.values()) {
      mergedMappings.push(m);
    }
    const sortedSourceMappings = mergedMappings.sort(compareSourceMappingsCanonical);

    const sortedDependencies = [...this.dependencies].sort(compareProgramDependenciesCanonical);

    const sortedFragments = Array.from(this.fragments.values()).sort((a, b) =>
      compareBySpanAndIdCanonical(a.sourceSpan, a.fragmentId, b.sourceSpan, b.fragmentId),
    );
    const sortedStateDecls = Array.from(this.stateDecls.values()).sort((a, b) =>
      compareBySpanAndIdCanonical(
        a.sourceSpan,
        a.stateDeclarationId,
        b.sourceSpan,
        b.stateDeclarationId,
      ),
    );
    const sortedDerivedDecls = Array.from(this.derivedDecls.values()).sort((a, b) =>
      compareBySpanAndIdCanonical(
        a.sourceSpan,
        a.derivedDeclarationId,
        b.sourceSpan,
        b.derivedDeclarationId,
      ),
    );
    const sortedEventDescs = Array.from(this.eventDescs.values()).sort((a, b) =>
      compareBySpanAndIdCanonical(a.sourceSpan, a.eventId, b.sourceSpan, b.eventId),
    );
    const sortedResources = Array.from(this.resources.values()).sort((a, b) =>
      compareBySpanAndIdCanonical(a.sourceSpan, a.resourceId, b.sourceSpan, b.resourceId),
    );
    const sortedRuntimeValidations = [...this.runtimeValidations].sort((a, b) =>
      compareBySpanAndIdCanonical(
        a.sourceSpan,
        `${a.nodeId}::${a.propName}`,
        b.sourceSpan,
        `${b.nodeId}::${b.propName}`,
      ),
    );

    return {
      manifestVersion: PROGRAM_MANIFEST_VERSION,
      protocolIdentifier: 'iui-lang/1.0',
      languageVersion: '1.0.0',
      sessionId: this.sessionId,
      messageId: this.messageId,
      conversationId: this.conversationId,
      tenantId: this.tenantId,
      revision,
      documentScopeSymbols: Array.from(analyzer.documentSymbols.keys()),
      blockScopeIds: Array.from(analyzer.blockScopes.keys()),
      topLevelNodeIds: [...topLevelNodeIds],
      fragments: sortedFragments,
      stateDeclarations: sortedStateDecls,
      derivedDeclarations: sortedDerivedDecls,
      eventHandlers: sortedEventDescs,
      resources: sortedResources,
      componentInstructions: sortedComponentInstructions,
      dependencies: sortedDependencies,
      runtimeValidations: sortedRuntimeValidations,
      sourceMappings: sortedSourceMappings,
      hostBridgeContract: {
        allowedCapabilities: [
          'readonly_catalog_snapshot',
          'readonly_resource_prefetch',
          'commerce_draft_intent',
        ],
        directNetworkEgressAllowed: false,
        domAccessAllowed: false,
        directTransactionWriteAllowed: false,
      },
    };
  }

  private emptyDelta(): GeneratedBlockProgramDelta {
    return {
      fragments: EMPTY_FRAGMENTS,
      stateDeclarations: EMPTY_STATES,
      derivedDeclarations: EMPTY_DERIVED,
      eventDescriptors: EMPTY_EVENT_DESCS,
      componentInstructions: EMPTY_INSTS,
      resources: EMPTY_RESOURCES,
      resourceBindings: EMPTY_RES_BINDINGS,
      dependencies: EMPTY_DEPS,
      runtimeValidations: EMPTY_VALIDATIONS,
      sourceMappings: EMPTY_MAPPINGS,
      codegenBytes: 0,
      codegenFailures: EMPTY_FAILURES,
    };
  }

  dispose(): void {
    this.fragments.clear();
    this.stateDecls.clear();
    this.derivedDecls.clear();
    this.eventDescs.clear();
    this.resources.clear();
    this.componentInstructions.clear();
    this.dependencies.length = 0;
    this.dependencyKeys.clear();
    this.runtimeValidations.length = 0;
    this.runtimeValidationKeys.clear();
    this.componentSourceMappings.clear();
    this.nonComponentSourceMappings.clear();
  }
}
