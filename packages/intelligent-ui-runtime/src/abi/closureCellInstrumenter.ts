/**
 * Phase 03 R1 Browser-Safe ES2022 `ProgramFragment` Transactional Closure Instrumenter
 * (`closureCellInstrumenter.ts`).
 *
 * Operates strictly on already-compiled `iui-program/1.0` ES2022 `ProgramFragment.code` wrappers
 * `(function __iui_*(runtime_bridge, doc_scope, block_scope) { "use strict"; ... })` —
 * ZERO raw Markdown/JSX parsing, ZERO `node:*` imports, ZERO changes to the 15-method
 * `iui-runtime-abi/1.0` surface or positional 3-argument wrapper signature (`fn.length === 3`).
 *
 * Ensures that after ANY `ROLLED_BACK` event transaction (thrown exception, 150ms CPU timeout,
 * call-stack overflow, read-only barrier violation, or dynamic prop validation failure):
 *   1. Top-level `scope_logic` plain objects, arrays, nested objects, and multi-alias references
 *      (`const tmp = { n: 0 }`, `const a = shared; const b = shared;`) are backed by the
 *      in-QuickJS identity-preserving transactional CoW closure heap (`__iuiTx.wrapScope`).
 *   2. Top-level `scope_logic` mutable `let` bindings (`let x = 0`) are backed by transactional
 *      lexical cells (`__iuiTx.scopeCell`).
 *   3. Inner function/render local `const` objects/arrays and `let` variables that are lexically
 *      captured by a nested closure (such as `.map((row) => { const meta = { c: 0 }; let hits = 0;
 *      return <Button onClick={() => ...} />; })`) are backed by region-epoch transactional
 *      closure values/cells (`__iuiTx.wrapLocal` / `__iuiTx.localCell`), while non-captured
 *      event-local stack temporaries (`const arr = [3,1,2]; arr.sort(...)`) remain 100% raw JS.
 */

import * as acorn from 'acorn';

interface AstNode {
  readonly type: string;
  readonly start: number;
  readonly end: number;
  readonly [key: string]: unknown;
}

interface TextSplice {
  readonly start: number;
  readonly end: number;
  readonly replacement: string;
}

interface BindingRecord {
  readonly name: string;
  readonly kind: 'const' | 'let' | 'var' | 'param' | 'function' | 'catch';
  readonly declScope: LexicalScope;
  readonly functionScope: LexicalScope;
  readonly isTopLevelScopeLogic: boolean;
  readonly isCompilerPrologue: boolean;
  readonly isReactivePrimitiveCall: boolean;
  capturedByInnerFunction: boolean;
  cellIdentifier: string | null;
}

class LexicalScope {
  readonly parent: LexicalScope | null;
  readonly isFunctionScope: boolean;
  readonly bindings = new Map<string, BindingRecord>();

  constructor(parent: LexicalScope | null, isFunctionScope: boolean) {
    this.parent = parent;
    this.isFunctionScope = isFunctionScope;
  }

  nearestFunctionScope(): LexicalScope {
    let cur: LexicalScope = this;
    while (!cur.isFunctionScope && cur.parent) {
      cur = cur.parent;
    }
    return cur;
  }

  resolve(name: string): BindingRecord | null {
    let cur: LexicalScope | null = this;
    while (cur) {
      const hit = cur.bindings.get(name);
      if (hit) return hit;
      cur = cur.parent;
    }
    return null;
  }
}

const REACTIVE_BRIDGE_FACTORY_METHODS = new Set([
  'ensureStateSlot',
  'defineDerivedSlot',
  'bindResourceSlot',
  'createEventTransaction',
]);

function isAstNode(v: unknown): v is AstNode {
  return Boolean(v) && typeof v === 'object' && typeof (v as AstNode).type === 'string';
}

function collectPatternIdentifiers(pattern: unknown, out: AstNode[]): void {
  if (!isAstNode(pattern)) return;
  switch (pattern.type) {
    case 'Identifier':
      out.push(pattern);
      break;
    case 'AssignmentPattern':
      collectPatternIdentifiers(pattern.left, out);
      break;
    case 'RestElement':
      collectPatternIdentifiers(pattern.argument, out);
      break;
    case 'ArrayPattern': {
      const elements = pattern.elements as unknown[];
      if (Array.isArray(elements)) {
        for (const el of elements) {
          if (el) collectPatternIdentifiers(el, out);
        }
      }
      break;
    }
    case 'ObjectPattern': {
      const props = pattern.properties as unknown[];
      if (Array.isArray(props)) {
        for (const p of props) {
          if (!isAstNode(p)) continue;
          if (p.type === 'RestElement') {
            collectPatternIdentifiers(p.argument, out);
          } else {
            collectPatternIdentifiers(p.value, out);
          }
        }
      }
      break;
    }
    default:
      break;
  }
}

function isPrologueBridgeDestructure(
  initNode: AstNode | null,
  wrapperParamNames: ReadonlySet<string>,
): boolean {
  if (!initNode) return false;
  if (initNode.type === 'Identifier' && wrapperParamNames.has(String(initNode.name))) {
    return true;
  }
  if (
    initNode.type === 'MemberExpression' &&
    isAstNode(initNode.object) &&
    initNode.object.type === 'Identifier' &&
    wrapperParamNames.has(String(initNode.object.name)) &&
    isAstNode(initNode.property) &&
    initNode.property.type === 'Identifier' &&
    initNode.property.name === 'symbols'
  ) {
    return true;
  }
  return false;
}

function isReactiveFactoryCall(
  initNode: AstNode | null,
  rtParamName: string,
): boolean {
  if (!initNode || initNode.type !== 'CallExpression') return false;
  const callee = initNode.callee;
  if (
    isAstNode(callee) &&
    callee.type === 'MemberExpression' &&
    !callee.computed &&
    isAstNode(callee.object) &&
    callee.object.type === 'Identifier' &&
    callee.object.name === rtParamName &&
    isAstNode(callee.property) &&
    callee.property.type === 'Identifier' &&
    REACTIVE_BRIDGE_FACTORY_METHODS.has(String(callee.property.name))
  ) {
    return true;
  }
  return false;
}

function isExportSymbolsCall(node: AstNode, blockScopeParamName: string): boolean {
  if (node.type !== 'CallExpression') return false;
  const callee = node.callee;
  return (
    isAstNode(callee) &&
    callee.type === 'MemberExpression' &&
    !callee.computed &&
    isAstNode(callee.object) &&
    callee.object.type === 'Identifier' &&
    callee.object.name === blockScopeParamName &&
    isAstNode(callee.property) &&
    callee.property.type === 'Identifier' &&
    callee.property.name === 'exportSymbols'
  );
}

export function instrumentFragmentForTransactionalClosures(
  code: string,
  meta: {
    readonly fragmentId: string;
    readonly kind: string;
    readonly scopeId: string;
  },
): string {
  let program: AstNode;
  try {
    program = acorn.parse(code, {
      ecmaVersion: 2022,
      sourceType: 'script',
    }) as unknown as AstNode;
  } catch {
    // Let QuickJS itself report syntax diagnostics if malformed code was injected in negative tests
    return code;
  }

  const bodyStmts = program.body as unknown[];
  if (!Array.isArray(bodyStmts) || bodyStmts.length !== 1) return code;
  const firstStmt = bodyStmts[0];
  if (!isAstNode(firstStmt) || firstStmt.type !== 'ExpressionStatement') return code;
  const outerFn = firstStmt.expression;
  if (
    !isAstNode(outerFn) ||
    (outerFn.type !== 'FunctionExpression' && outerFn.type !== 'ArrowFunctionExpression')
  ) {
    return code;
  }
  const outerBody = outerFn.body;
  if (!isAstNode(outerBody) || outerBody.type !== 'BlockStatement') return code;

  const params = Array.isArray(outerFn.params) ? (outerFn.params as AstNode[]) : [];
  if (params.length !== 3) return code;
  const rtParamName = params[0]?.type === 'Identifier' ? String(params[0].name) : '__rt';
  const docParamName = params[1]?.type === 'Identifier' ? String(params[1].name) : '__docScope';
  const blockParamName = params[2]?.type === 'Identifier' ? String(params[2].name) : '__scope';
  const wrapperParams = new Set<string>([rtParamName, docParamName, blockParamName]);

  const isScopeLogic = meta.kind === 'scope_logic';

  // ---------------------------------------------------------------------------
  // Pass 1: Build Lexical Scope Tree & Detect Closure-Captured Bindings
  // ---------------------------------------------------------------------------
  const scopeByNode = new WeakMap<AstNode, LexicalScope>();
  const rootFnScope = new LexicalScope(null, true);
  scopeByNode.set(outerFn, rootFnScope);
  scopeByNode.set(outerBody, rootFnScope);

  for (const p of params) {
    const ids: AstNode[] = [];
    collectPatternIdentifiers(p, ids);
    for (const id of ids) {
      const name = String(id.name);
      rootFnScope.bindings.set(name, {
        name,
        kind: 'param',
        declScope: rootFnScope,
        functionScope: rootFnScope,
        isTopLevelScopeLogic: false,
        isCompilerPrologue: true,
        isReactivePrimitiveCall: false,
        capturedByInnerFunction: false,
        cellIdentifier: null,
      });
    }
  }

  function predeclareHoistedFunctions(stmts: unknown[], targetScope: LexicalScope): void {
    const fnScope = targetScope.nearestFunctionScope();
    for (const st of stmts) {
      if (!isAstNode(st)) continue;
      if (st.type === 'FunctionDeclaration' && isAstNode(st.id) && st.id.type === 'Identifier') {
        const name = String(st.id.name);
        targetScope.bindings.set(name, {
          name,
          kind: 'function',
          declScope: targetScope,
          functionScope: fnScope,
          isTopLevelScopeLogic: isScopeLogic && targetScope === rootFnScope,
          isCompilerPrologue: false,
          isReactivePrimitiveCall: false,
          capturedByInnerFunction: false,
          cellIdentifier: null,
        });
      }
    }
  }

  function registerBlockLexicalDeclarations(
    stmts: unknown[],
    blockScope: LexicalScope,
    isOuterTopBlock: boolean,
  ): void {
    predeclareHoistedFunctions(stmts, blockScope);
    const fnScope = blockScope.nearestFunctionScope();
    for (const st of stmts) {
      if (!isAstNode(st) || st.type !== 'VariableDeclaration') continue;
      const vKind = String(st.kind) as 'const' | 'let' | 'var';
      const decls = Array.isArray(st.declarations) ? (st.declarations as AstNode[]) : [];
      for (const d of decls) {
        const initNode = isAstNode(d.init) ? d.init : null;
        const prologue = isOuterTopBlock && isPrologueBridgeDestructure(initNode, wrapperParams);
        const reactiveCall = isOuterTopBlock && isReactiveFactoryCall(initNode, rtParamName);
        const ids: AstNode[] = [];
        collectPatternIdentifiers(d.id, ids);
        for (const id of ids) {
          const name = String(id.name);
          const ownerScope = vKind === 'var' ? fnScope : blockScope;
          ownerScope.bindings.set(name, {
            name,
            kind: vKind,
            declScope: ownerScope,
            functionScope: fnScope,
            isTopLevelScopeLogic: isScopeLogic && isOuterTopBlock,
            isCompilerPrologue: prologue,
            isReactivePrimitiveCall: reactiveCall,
            capturedByInnerFunction: false,
            cellIdentifier: null,
          });
        }
      }
    }
  }

  registerBlockLexicalDeclarations(
    Array.isArray(outerBody.body) ? (outerBody.body as unknown[]) : [],
    rootFnScope,
    true,
  );

  function walkPatternDefaults(pattern: unknown, scope: LexicalScope): void {
    if (!isAstNode(pattern)) return;
    switch (pattern.type) {
      case 'AssignmentPattern':
        walkPatternDefaults(pattern.left, scope);
        walkPass1(pattern.right, scope);
        break;
      case 'ArrayPattern': {
        const els = pattern.elements as unknown[];
        if (Array.isArray(els)) {
          for (const el of els) if (el) walkPatternDefaults(el, scope);
        }
        break;
      }
      case 'ObjectPattern': {
        const props = pattern.properties as unknown[];
        if (Array.isArray(props)) {
          for (const p of props) {
            if (!isAstNode(p)) continue;
            if (p.type === 'RestElement') {
              walkPatternDefaults(p.argument, scope);
            } else {
              if (p.computed) walkPass1(p.key, scope);
              walkPatternDefaults(p.value, scope);
            }
          }
        }
        break;
      }
      case 'RestElement':
        walkPatternDefaults(pattern.argument, scope);
        break;
      default:
        break;
    }
  }

  function markReference(name: string, currentScope: LexicalScope): void {
    const binding = currentScope.resolve(name);
    if (!binding) return;
    const curFnScope = currentScope.nearestFunctionScope();
    if (binding.functionScope !== curFnScope) {
      binding.capturedByInnerFunction = true;
    }
  }

  function walkAssignmentTargetPass1(pattern: unknown, scope: LexicalScope): void {
    if (!isAstNode(pattern)) return;
    switch (pattern.type) {
      case 'Identifier':
        markReference(String(pattern.name), scope);
        break;
      case 'MemberExpression':
        walkPass1(pattern.object, scope);
        if (pattern.computed) walkPass1(pattern.property, scope);
        break;
      case 'AssignmentPattern':
        walkAssignmentTargetPass1(pattern.left, scope);
        walkPass1(pattern.right, scope);
        break;
      case 'ArrayPattern': {
        const els = pattern.elements as unknown[];
        if (Array.isArray(els)) {
          for (const el of els) if (el) walkAssignmentTargetPass1(el, scope);
        }
        break;
      }
      case 'ObjectPattern': {
        const props = pattern.properties as unknown[];
        if (Array.isArray(props)) {
          for (const p of props) {
            if (!isAstNode(p)) continue;
            if (p.type === 'RestElement') {
              walkAssignmentTargetPass1(p.argument, scope);
            } else {
              if (p.computed) walkPass1(p.key, scope);
              walkAssignmentTargetPass1(p.value, scope);
            }
          }
        }
        break;
      }
      case 'RestElement':
        walkAssignmentTargetPass1(pattern.argument, scope);
        break;
      default:
        walkPass1(pattern, scope);
        break;
    }
  }

  function walkFunctionNodePass1(fnNode: AstNode, parentScope: LexicalScope): void {
    const fnScope = new LexicalScope(parentScope, true);
    scopeByNode.set(fnNode, fnScope);
    if (fnNode.type === 'FunctionExpression' && isAstNode(fnNode.id) && fnNode.id.type === 'Identifier') {
      const fnName = String(fnNode.id.name);
      fnScope.bindings.set(fnName, {
        name: fnName,
        kind: 'function',
        declScope: fnScope,
        functionScope: fnScope,
        isTopLevelScopeLogic: false,
        isCompilerPrologue: false,
        isReactivePrimitiveCall: false,
        capturedByInnerFunction: false,
        cellIdentifier: null,
      });
    }
    const fnParams = Array.isArray(fnNode.params) ? (fnNode.params as AstNode[]) : [];
    for (const p of fnParams) {
      const ids: AstNode[] = [];
      collectPatternIdentifiers(p, ids);
      for (const id of ids) {
        const name = String(id.name);
        fnScope.bindings.set(name, {
          name,
          kind: 'param',
          declScope: fnScope,
          functionScope: fnScope,
          isTopLevelScopeLogic: false,
          isCompilerPrologue: false,
          isReactivePrimitiveCall: false,
          capturedByInnerFunction: false,
          cellIdentifier: null,
        });
      }
      walkPatternDefaults(p, fnScope);
    }
    const b = fnNode.body;
    if (isAstNode(b) && b.type === 'BlockStatement') {
      scopeByNode.set(b, fnScope);
      const stmts = Array.isArray(b.body) ? (b.body as unknown[]) : [];
      registerBlockLexicalDeclarations(stmts, fnScope, false);
      for (const st of stmts) walkPass1(st, fnScope);
    } else {
      walkPass1(b, fnScope);
    }
  }

  function walkPass1(node: unknown, scope: LexicalScope): void {
    if (!isAstNode(node)) return;
    switch (node.type) {
      case 'Identifier':
        markReference(String(node.name), scope);
        return;

      case 'FunctionDeclaration':
      case 'FunctionExpression':
      case 'ArrowFunctionExpression':
        walkFunctionNodePass1(node, scope);
        return;

      case 'BlockStatement': {
        let blkScope = scopeByNode.get(node);
        if (!blkScope) {
          blkScope = new LexicalScope(scope, false);
          scopeByNode.set(node, blkScope);
          const stmts = Array.isArray(node.body) ? (node.body as unknown[]) : [];
          registerBlockLexicalDeclarations(stmts, blkScope, false);
        }
        const stmts = Array.isArray(node.body) ? (node.body as unknown[]) : [];
        for (const st of stmts) walkPass1(st, blkScope);
        return;
      }

      case 'ForStatement':
      case 'ForInStatement':
      case 'ForOfStatement': {
        const loopScope = new LexicalScope(scope, false);
        scopeByNode.set(node, loopScope);
        const initField = node.type === 'ForStatement' ? node.init : node.left;
        if (isAstNode(initField) && initField.type === 'VariableDeclaration') {
          registerBlockLexicalDeclarations([initField], loopScope, false);
        }
        if (node.type === 'ForStatement') {
          walkPass1(node.init, loopScope);
          walkPass1(node.test, loopScope);
          walkPass1(node.update, loopScope);
          walkPass1(node.body, loopScope);
        } else {
          if (isAstNode(node.left) && node.left.type !== 'VariableDeclaration') {
            walkAssignmentTargetPass1(node.left, loopScope);
          } else {
            walkPass1(node.left, loopScope);
          }
          walkPass1(node.right, loopScope);
          walkPass1(node.body, loopScope);
        }
        return;
      }

      case 'CatchClause': {
        const catchScope = new LexicalScope(scope, false);
        scopeByNode.set(node, catchScope);
        if (isAstNode(node.param)) {
          const ids: AstNode[] = [];
          collectPatternIdentifiers(node.param, ids);
          const fnScope = catchScope.nearestFunctionScope();
          for (const id of ids) {
            const name = String(id.name);
            catchScope.bindings.set(name, {
              name,
              kind: 'catch',
              declScope: catchScope,
              functionScope: fnScope,
              isTopLevelScopeLogic: false,
              isCompilerPrologue: false,
              isReactivePrimitiveCall: false,
              capturedByInnerFunction: false,
              cellIdentifier: null,
            });
          }
          walkPatternDefaults(node.param, catchScope);
        }
        walkPass1(node.body, catchScope);
        return;
      }

      case 'VariableDeclaration': {
        const decls = Array.isArray(node.declarations) ? (node.declarations as AstNode[]) : [];
        for (const d of decls) {
          walkPatternDefaults(d.id, scope);
          if (d.init) walkPass1(d.init, scope);
        }
        return;
      }

      case 'AssignmentExpression':
        walkAssignmentTargetPass1(node.left, scope);
        walkPass1(node.right, scope);
        return;

      case 'UpdateExpression':
        walkAssignmentTargetPass1(node.argument, scope);
        return;

      case 'MemberExpression':
        walkPass1(node.object, scope);
        if (node.computed) walkPass1(node.property, scope);
        return;

      case 'Property':
        if (node.computed) walkPass1(node.key, scope);
        walkPass1(node.value, scope);
        return;

      case 'LabeledStatement':
        walkPass1(node.body, scope);
        return;

      case 'BreakStatement':
      case 'ContinueStatement':
      case 'Literal':
      case 'ThisExpression':
      case 'EmptyStatement':
      case 'DebuggerStatement':
        return;

      default: {
        for (const key of Object.keys(node)) {
          if (key === 'type' || key === 'start' || key === 'end') continue;
          const val = node[key];
          if (Array.isArray(val)) {
            for (const item of val) {
              if (isAstNode(item)) walkPass1(item, scope);
            }
          } else if (isAstNode(val)) {
            walkPass1(val, scope);
          }
        }
      }
    }
  }

  const outerStmts = Array.isArray(outerBody.body) ? (outerBody.body as AstNode[]) : [];
  for (const st of outerStmts) {
    walkPass1(st, rootFnScope);
  }

  // Assign deterministic cell identifiers to `let` bindings that are either top-level `scope_logic`
  // or captured by a nested closure!
  let cellUid = 0;
  function assignCellsInScope(sc: LexicalScope): void {
    for (const b of sc.bindings.values()) {
      if (
        b.kind === 'let' &&
        !b.isCompilerPrologue &&
        (b.isTopLevelScopeLogic || b.capturedByInnerFunction)
      ) {
        b.cellIdentifier = `__iuiCell$${b.name}$${cellUid++}`;
      }
    }
  }

  // Walk scopes via AST to assign cells
  function assignAllScopeCells(node: unknown): void {
    if (!isAstNode(node)) return;
    const sc = scopeByNode.get(node);
    if (sc) assignCellsInScope(sc);
    for (const key of Object.keys(node)) {
      if (key === 'type' || key === 'start' || key === 'end') continue;
      const val = node[key];
      if (Array.isArray(val)) {
        for (const item of val) if (isAstNode(item)) assignAllScopeCells(item);
      } else if (isAstNode(val)) {
        assignAllScopeCells(val);
      }
    }
  }
  assignAllScopeCells(outerFn);

  // ---------------------------------------------------------------------------
  // Pass 2: Collect Non-Overlapping Source Splices (Bottom-Up Recursive Render)
  // ---------------------------------------------------------------------------
  const splices: TextSplice[] = [];

  // Inject `const __iuiTx = this;` immediately after `"use strict";` (or right after `{`)
  let insertProloguePos = outerBody.start + 1;
  if (
    outerStmts.length > 0 &&
    outerStmts[0].type === 'ExpressionStatement' &&
    isAstNode(outerStmts[0].expression) &&
    outerStmts[0].expression.type === 'Literal' &&
    outerStmts[0].expression.value === 'use strict'
  ) {
    insertProloguePos = outerStmts[0].end;
  }
  splices.push({
    start: insertProloguePos,
    end: insertProloguePos,
    replacement: ' const __iuiTx = this;',
  });

  /**
   * Renders an AST slice `[node.start, node.end)` after applying any inner splices inside that span.
   */
  function renderSliceWithInnerSplices(
    start: number,
    end: number,
    localSplices: readonly TextSplice[],
  ): string {
    if (localSplices.length === 0) {
      return code.slice(start, end);
    }
    const sorted = [...localSplices].sort((a, b) => b.start - a.start);
    let out = code.slice(start, end);
    for (const sp of sorted) {
      const relStart = sp.start - start;
      const relEnd = sp.end - start;
      out = `${out.slice(0, relStart)}${sp.replacement}${out.slice(relEnd)}`;
    }
    return out;
  }

  let destructSeq = 0;

  function collectSplices(
    node: unknown,
    scope: LexicalScope,
    outSplices: TextSplice[],
    insideExportSymbolsObject = false,
  ): void {
    if (!isAstNode(node)) return;

    switch (node.type) {
      case 'Identifier': {
        const b = scope.resolve(String(node.name));
        if (b && b.cellIdentifier) {
          outSplices.push({
            start: node.start,
            end: node.end,
            replacement: `${b.cellIdentifier}.v`,
          });
        }
        return;
      }

      case 'FunctionDeclaration':
      case 'FunctionExpression':
      case 'ArrowFunctionExpression': {
        const fnScope = scopeByNode.get(node) ?? scope;
        const fnParams = Array.isArray(node.params) ? (node.params as AstNode[]) : [];
        for (const p of fnParams) {
          collectPatternDefaultSplices(p, fnScope, outSplices);
        }
        const b = node.body;
        if (isAstNode(b) && b.type === 'BlockStatement') {
          const stmts = Array.isArray(b.body) ? (b.body as AstNode[]) : [];
          for (const st of stmts) collectSplices(st, fnScope, outSplices, false);
        } else {
          collectSplices(b, fnScope, outSplices, false);
        }
        return;
      }

      case 'BlockStatement': {
        const blkScope = scopeByNode.get(node) ?? scope;
        const stmts = Array.isArray(node.body) ? (node.body as AstNode[]) : [];
        for (const st of stmts) collectSplices(st, blkScope, outSplices, false);
        return;
      }

      case 'ForStatement':
      case 'ForInStatement':
      case 'ForOfStatement': {
        const loopScope = scopeByNode.get(node) ?? scope;
        if (node.type === 'ForStatement') {
          if (isAstNode(node.init)) {
            if (node.init.type === 'VariableDeclaration') {
              collectVarDeclSplices(node.init, loopScope, outSplices, true);
            } else {
              collectSplices(node.init, loopScope, outSplices, false);
            }
          }
          collectSplices(node.test, loopScope, outSplices, false);
          collectSplices(node.update, loopScope, outSplices, false);
          collectSplices(node.body, loopScope, outSplices, false);
        } else {
          if (isAstNode(node.left)) {
            if (node.left.type === 'VariableDeclaration') {
              collectVarDeclSplices(node.left, loopScope, outSplices, true);
            } else {
              collectAssignmentTargetSplices(node.left, loopScope, outSplices);
            }
          }
          collectSplices(node.right, loopScope, outSplices, false);
          collectSplices(node.body, loopScope, outSplices, false);
        }
        return;
      }

      case 'CatchClause': {
        const catchScope = scopeByNode.get(node) ?? scope;
        if (isAstNode(node.param)) {
          collectPatternDefaultSplices(node.param, catchScope, outSplices);
        }
        collectSplices(node.body, catchScope, outSplices, false);
        return;
      }

      case 'VariableDeclaration':
        collectVarDeclSplices(node, scope, outSplices, false);
        return;

      case 'AssignmentExpression':
        collectAssignmentTargetSplices(node.left, scope, outSplices);
        collectSplices(node.right, scope, outSplices, false);
        return;

      case 'UpdateExpression':
        collectAssignmentTargetSplices(node.argument, scope, outSplices);
        return;

      case 'MemberExpression':
        collectSplices(node.object, scope, outSplices, false);
        if (node.computed) collectSplices(node.property, scope, outSplices, false);
        return;

      case 'CallExpression': {
        collectSplices(node.callee, scope, outSplices, false);
        const isExportCall = isExportSymbolsCall(node, blockParamName);
        const args = Array.isArray(node.arguments) ? (node.arguments as AstNode[]) : [];
        for (let i = 0; i < args.length; i += 1) {
          collectSplices(
            args[i],
            scope,
            outSplices,
            isExportCall && i === 0 && args[i].type === 'ObjectExpression',
          );
        }
        return;
      }

      case 'ObjectExpression': {
        const props = Array.isArray(node.properties) ? (node.properties as AstNode[]) : [];
        for (const p of props) {
          if (!isAstNode(p)) continue;
          if (p.type === 'SpreadElement') {
            collectSplices(p.argument, scope, outSplices, false);
          } else if (p.type === 'Property') {
            if (p.computed) {
              collectSplices(p.key, scope, outSplices, false);
            }
            if (p.shorthand && isAstNode(p.value) && p.value.type === 'Identifier') {
              const b = scope.resolve(String(p.value.name));
              if (b && b.cellIdentifier) {
                const keyName = String(p.value.name);
                outSplices.push({
                  start: p.start,
                  end: p.end,
                  // For `exportSymbols({ x })`, export the live cell handle so `symbolsProxy` reads `.v` dynamically!
                  replacement: insideExportSymbolsObject
                    ? `${keyName}: ${b.cellIdentifier}`
                    : `${keyName}: ${b.cellIdentifier}.v`,
                });
                continue;
              }
            }
            collectSplices(p.value, scope, outSplices, false);
          }
        }
        return;
      }

      case 'Property':
        if (node.computed) collectSplices(node.key, scope, outSplices, false);
        collectSplices(node.value, scope, outSplices, false);
        return;

      case 'LabeledStatement':
        collectSplices(node.body, scope, outSplices, false);
        return;

      case 'BreakStatement':
      case 'ContinueStatement':
      case 'Literal':
      case 'ThisExpression':
      case 'EmptyStatement':
      case 'DebuggerStatement':
        return;

      default: {
        for (const key of Object.keys(node)) {
          if (key === 'type' || key === 'start' || key === 'end') continue;
          const val = node[key];
          if (Array.isArray(val)) {
            for (const item of val) if (isAstNode(item)) collectSplices(item, scope, outSplices, false);
          } else if (isAstNode(val)) {
            collectSplices(val, scope, outSplices, false);
          }
        }
      }
    }
  }

  function collectPatternDefaultSplices(
    pattern: unknown,
    scope: LexicalScope,
    outSplices: TextSplice[],
  ): void {
    if (!isAstNode(pattern)) return;
    switch (pattern.type) {
      case 'AssignmentPattern':
        collectPatternDefaultSplices(pattern.left, scope, outSplices);
        collectSplices(pattern.right, scope, outSplices, false);
        break;
      case 'ArrayPattern': {
        const els = pattern.elements as unknown[];
        if (Array.isArray(els)) {
          for (const el of els) if (el) collectPatternDefaultSplices(el, scope, outSplices);
        }
        break;
      }
      case 'ObjectPattern': {
        const props = pattern.properties as unknown[];
        if (Array.isArray(props)) {
          for (const p of props) {
            if (!isAstNode(p)) continue;
            if (p.type === 'RestElement') {
              collectPatternDefaultSplices(p.argument, scope, outSplices);
            } else {
              if (p.computed) collectSplices(p.key, scope, outSplices, false);
              collectPatternDefaultSplices(p.value, scope, outSplices);
            }
          }
        }
        break;
      }
      case 'RestElement':
        collectPatternDefaultSplices(pattern.argument, scope, outSplices);
        break;
      default:
        break;
    }
  }

  function collectAssignmentTargetSplices(
    pattern: unknown,
    scope: LexicalScope,
    outSplices: TextSplice[],
  ): void {
    if (!isAstNode(pattern)) return;
    switch (pattern.type) {
      case 'Identifier': {
        const b = scope.resolve(String(pattern.name));
        if (b && b.cellIdentifier) {
          outSplices.push({
            start: pattern.start,
            end: pattern.end,
            replacement: `${b.cellIdentifier}.v`,
          });
        }
        break;
      }
      case 'MemberExpression':
        collectSplices(pattern.object, scope, outSplices, false);
        if (pattern.computed) collectSplices(pattern.property, scope, outSplices, false);
        break;
      case 'AssignmentPattern':
        collectAssignmentTargetSplices(pattern.left, scope, outSplices);
        collectSplices(pattern.right, scope, outSplices, false);
        break;
      case 'ArrayPattern': {
        const els = pattern.elements as unknown[];
        if (Array.isArray(els)) {
          for (const el of els) if (el) collectAssignmentTargetSplices(el, scope, outSplices);
        }
        break;
      }
      case 'ObjectPattern': {
        const props = pattern.properties as unknown[];
        if (Array.isArray(props)) {
          for (const p of props) {
            if (!isAstNode(p)) continue;
            if (p.type === 'RestElement') {
              collectAssignmentTargetSplices(p.argument, scope, outSplices);
            } else {
              if (p.computed) collectSplices(p.key, scope, outSplices, false);
              collectAssignmentTargetSplices(p.value, scope, outSplices);
            }
          }
        }
        break;
      }
      case 'RestElement':
        collectAssignmentTargetSplices(pattern.argument, scope, outSplices);
        break;
      default:
        collectSplices(pattern, scope, outSplices, false);
        break;
    }
  }

  function collectVarDeclSplices(
    declNode: AstNode,
    scope: LexicalScope,
    outSplices: TextSplice[],
    inForHeader: boolean,
  ): void {
    const vKind = String(declNode.kind) as 'const' | 'let' | 'var';
    const decls = Array.isArray(declNode.declarations) ? (declNode.declarations as AstNode[]) : [];

    // Check if any declarator in this VariableDeclaration is a `cellIdentifier` `let` binding
    const hasCellDeclarator =
      !inForHeader &&
      decls.some((d) => {
        if (!isAstNode(d.id) || d.id.type !== 'Identifier') return false;
        const b = scope.resolve(String(d.id.name));
        return Boolean(b && b.declScope === scope && b.cellIdentifier);
      });

    if (hasCellDeclarator) {
      const renderedParts: string[] = [];
      for (const d of decls) {
        const initNode = isAstNode(d.init) ? d.init : null;
        let renderedInit = 'undefined';
        if (initNode) {
          const innerInitSplices: TextSplice[] = [];
          collectSplices(initNode, scope, innerInitSplices, false);
          renderedInit = renderSliceWithInnerSplices(initNode.start, initNode.end, innerInitSplices);
        }

        if (isAstNode(d.id) && d.id.type === 'Identifier') {
          const b = scope.resolve(String(d.id.name));
          if (b && b.declScope === scope && b.cellIdentifier) {
            if (b.isTopLevelScopeLogic) {
              const cellKey = `${meta.scopeId}::let::${b.name}`;
              renderedParts.push(
                `const ${b.cellIdentifier} = __iuiTx.scopeCell(${JSON.stringify(cellKey)}, () => (${renderedInit}));`,
              );
            } else {
              renderedParts.push(
                `const ${b.cellIdentifier} = __iuiTx.localCell(${renderedInit});`,
              );
            }
            continue;
          }
        }

        const patSplices: TextSplice[] = [];
        collectPatternDefaultSplices(d.id, scope, patSplices);
        const renderedId = isAstNode(d.id)
          ? renderSliceWithInnerSplices(d.id.start, d.id.end, patSplices)
          : '';
        renderedParts.push(
          initNode
            ? `${vKind} ${renderedId} = ${renderedInit};`
            : `${vKind} ${renderedId};`,
        );
      }

      outSplices.push({
        start: declNode.start,
        end: declNode.end,
        replacement: renderedParts.join(' '),
      });
      return;
    }

    // Standard `const` / non-cell `let` declarations
    for (const d of decls) {
      collectPatternDefaultSplices(d.id, scope, outSplices);
      const initNode = isAstNode(d.init) ? d.init : null;
      if (!initNode) continue;

      const innerInitSplices: TextSplice[] = [];
      collectSplices(initNode, scope, innerInitSplices, false);

      let shouldWrapScope = false;
      let shouldWrapLocal = false;
      let scopeKey = '';

      if (vKind === 'const') {
        const ids: AstNode[] = [];
        collectPatternIdentifiers(d.id, ids);
        const bindings = ids
          .map((id) => scope.resolve(String(id.name)))
          .filter((b): b is BindingRecord => Boolean(b && b.declScope === scope));

        const anyPrologueOrReactive = bindings.some(
          (b) => b.isCompilerPrologue || b.isReactivePrimitiveCall,
        );
        if (!anyPrologueOrReactive && bindings.length > 0) {
          if (bindings.some((b) => b.isTopLevelScopeLogic)) {
            shouldWrapScope = true;
            const label =
              isAstNode(d.id) && d.id.type === 'Identifier'
                ? String(d.id.name)
                : `destruct_${destructSeq++}`;
            scopeKey = `${meta.scopeId}::const::${label}`;
          } else if (bindings.some((b) => b.capturedByInnerFunction)) {
            shouldWrapLocal = true;
          }
        }
      }

      if (shouldWrapScope) {
        const renderedInit = renderSliceWithInnerSplices(
          initNode.start,
          initNode.end,
          innerInitSplices,
        );
        outSplices.push({
          start: initNode.start,
          end: initNode.end,
          replacement: `__iuiTx.wrapScope(${JSON.stringify(scopeKey)}, (${renderedInit}))`,
        });
      } else if (shouldWrapLocal) {
        const renderedInit = renderSliceWithInnerSplices(
          initNode.start,
          initNode.end,
          innerInitSplices,
        );
        outSplices.push({
          start: initNode.start,
          end: initNode.end,
          replacement: `__iuiTx.wrapLocal((${renderedInit}))`,
        });
      } else {
        outSplices.push(...innerInitSplices);
      }
    }
  }

  for (const st of outerStmts) {
    collectSplices(st, rootFnScope, splices, false);
  }

  // Apply top-level splices in descending offset order
  splices.sort((a, b) => b.start - a.start);
  let instrumented = code;
  for (const sp of splices) {
    instrumented = `${instrumented.slice(0, sp.start)}${sp.replacement}${instrumented.slice(sp.end)}`;
  }
  return instrumented;
}
