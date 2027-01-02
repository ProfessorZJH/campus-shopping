/**
 * Phase 03 R1/R2 ES2022 ProgramFragment Transactional Closure & Behavioral Recovery Instrumenter
 * (`closureCellInstrumenter.ts`).
 *
 * Operates STRICTLY on already-compiled ES2022 `ProgramFragment.code` wrappers emitted by Phase 02
 * (`(function(__rt, __docScope, __scope) { "use strict"; ... })`).
 * ZERO client-side Markdown / JSX / mixed-response parsing!
 *
 * R2 Unified Semantics (`P1-03` & `P1-04`):
 * 1. Preserves outer 3-parameter positional signature (`fn.length === 3`) and injects
 *    `const __iuiTx = this; __iuiRegAll();` in the wrapper prologue.
 * 2. Top-level `scope_logic` bindings:
 *    - Non-reactive `const`: wrapped in lazy `__iuiTx.wrapScope("scopeId::const::name", () => (init))`
 *      so checkpoint recovery restores committed object/closure state WITHOUT re-running `init`!
 *    - Mutable `let`: lowered to `__iuiTx.scopeCell("scopeId::let::name", () => (init))`.
 *    - Top-level `function f(...) {}`: registered via `__iuiTx.regTopFn("fragId::topfn::f", f)`.
 * 3. Unified Non-Root Captured Lexical Cell Lowering (`P1-03`):
 *    - ANY non-root binding (`param` — including numeric, string, boolean, object, array, default,
 *      object-destructured, array-destructured, and rest `...args` — plus `let`, `const`, `var`,
 *      `catch`, and inner `function` declarations) captured by an inner closure is lowered into a
 *      transactional `ClosureCellHandle` (`__iuiTx.paramCell(...)` or `__iuiTx.localCell(...)`).
 *    - Plain objects/arrays passed into captured parameters (`make({ n: 0 })`) are immediately
 *      encoded into the transactional CoW Closure Graph Heap at parameter cell creation.
 *    - Non-captured event-local temporaries remain 100% zero-overhead raw native JS bindings.
 * 4. Closure Conversion for Checkpoint Behavioral Recovery (`P1-04`):
 *    - Every eligible inner function `F` has its transitive non-root captured cells
 *      `[c_0, ..., c_k]` computed statically, registers a pure QuickJS builder
 *      `__iuiTx.regClosure("fragId::fn::K", (c_0, ..., c_k) => <transformed F>)` inside
 *      `__iuiRegAll()`, and instantiates via `__iuiTx.bindClosure("fragId::fn::K", [c_0, ..., c_k])`.
 *    - Checkpoints serialize closures as pure JSON `{ __iuiClosureFn: "fragId::fn::K", fnInstId, cellIds }`
 *      (ZERO `Function.toString()`, ZERO host JS execution, ZERO stale QuickJS C handles) and
 *      reconstruct live callable closures bound to their exact shared/isolated restored cells after
 *      Worker termination & respawn!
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
  readonly kind: 'param' | 'const' | 'let' | 'var' | 'function' | 'catch';
  readonly declScope: LexicalScope;
  readonly functionScope: LexicalScope;
  readonly isTopLevelScopeLogic: boolean;
  readonly isCompilerPrologue: boolean;
  readonly isReactivePrimitiveCall: boolean;
  readonly isSelfNamedFnExpr: boolean;
  capturedByInnerFunction: boolean;
  cellIdentifier: string | null;
  argIdentifier: string | null;
  fnDeclNode: AstNode | null;
}

class LexicalScope {
  readonly parent: LexicalScope | null;
  readonly isFunctionScope: boolean;
  readonly fnNode: AstNode | null;
  readonly bindings = new Map<string, BindingRecord>();

  constructor(parent: LexicalScope | null, isFunctionScope: boolean, fnNode: AstNode | null = null) {
    this.parent = parent;
    this.isFunctionScope = isFunctionScope;
    this.fnNode = fnNode;
  }

  nearestFunctionScope(): LexicalScope {
    let cur: LexicalScope | null = this;
    while (cur && !cur.isFunctionScope) {
      cur = cur.parent;
    }
    return cur ?? this;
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

const REACTIVE_BRIDGE_FACTORIES = new Set([
  'ensureStateSlot',
  'defineDerivedSlot',
  'bindResourceSlot',
  'createEventTransaction',
]);

function isAstNode(v: unknown): v is AstNode {
  return Boolean(v && typeof v === 'object' && typeof (v as AstNode).type === 'string');
}

function sanitizeIdent(raw: string): string {
  return raw.replace(/[^A-Za-z0-9_$]/g, '_');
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
    case 'ArrayPattern': {
      const els = pattern.elements as unknown[];
      if (Array.isArray(els)) {
        for (const el of els) {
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
    case 'RestElement':
      collectPatternIdentifiers(pattern.argument, out);
      break;
    default:
      break;
  }
}

function isPrologueBridgeDestructure(init: AstNode | null, wrapperParamNames: ReadonlySet<string>): boolean {
  if (!init) return false;
  if (init.type === 'Identifier' && wrapperParamNames.has(String(init.name))) {
    return true;
  }
  if (
    init.type === 'MemberExpression' &&
    !init.computed &&
    isAstNode(init.object) &&
    init.object.type === 'Identifier' &&
    wrapperParamNames.has(String(init.object.name)) &&
    isAstNode(init.property) &&
    init.property.type === 'Identifier' &&
    init.property.name === 'symbols'
  ) {
    return true;
  }
  return false;
}

function isReactiveFactoryCall(init: AstNode | null, rtParamName: string): boolean {
  if (!init || init.type !== 'CallExpression') return false;
  const callee = init.callee;
  if (!isAstNode(callee) || callee.type !== 'MemberExpression' || callee.computed) {
    return false;
  }
  if (
    isAstNode(callee.object) &&
    callee.object.type === 'Identifier' &&
    callee.object.name === rtParamName &&
    isAstNode(callee.property) &&
    callee.property.type === 'Identifier' &&
    REACTIVE_BRIDGE_FACTORIES.has(String(callee.property.name))
  ) {
    return true;
  }
  return false;
}

function isExportSymbolsCall(callNode: AstNode, blockParamName: string): boolean {
  const callee = callNode.callee;
  if (!isAstNode(callee) || callee.type !== 'MemberExpression' || callee.computed) {
    return false;
  }
  return (
    isAstNode(callee.object) &&
    callee.object.type === 'Identifier' &&
    callee.object.name === blockParamName &&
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
    readonly skipParamCellsForMutant?: boolean;
  },
): string {
  let program: AstNode;
  try {
    program = acorn.parse(code, {
      ecmaVersion: 2022,
      sourceType: 'script',
    }) as unknown as AstNode;
  } catch {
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
  const skipParamCells = Boolean(meta.skipParamCellsForMutant);

  // ---------------------------------------------------------------------------
  // Pass 1: Build Lexical Scope Tree & Compute Transitive Captured Bindings
  // ---------------------------------------------------------------------------
  const scopeByNode = new WeakMap<AstNode, LexicalScope>();
  const rootFnScope = new LexicalScope(null, true, outerFn);
  scopeByNode.set(outerFn, rootFnScope);
  scopeByNode.set(outerBody, rootFnScope);

  const innerFunctionNodes: AstNode[] = [];
  const capturedNonRootByFn = new Map<AstNode, Set<BindingRecord>>();
  const fnUsesDisallowedHoistSyntax = new Set<AstNode>();
  const activeFnStack: AstNode[] = [outerFn];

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
        isSelfNamedFnExpr: false,
        capturedByInnerFunction: false,
        cellIdentifier: null,
        argIdentifier: null,
        fnDeclNode: null,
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
          isSelfNamedFnExpr: false,
          capturedByInnerFunction: false,
          cellIdentifier: null,
          argIdentifier: null,
          fnDeclNode: st,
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
            isSelfNamedFnExpr: false,
            capturedByInnerFunction: false,
            cellIdentifier: null,
            argIdentifier: null,
            fnDeclNode: null,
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

  function markReference(name: string, currentScope: LexicalScope): void {
    if (name === 'arguments') {
      // If an arrow function captures enclosing `arguments`, mark enclosing arrows un-hoistable
      for (let i = activeFnStack.length - 1; i >= 1; i -= 1) {
        const fn = activeFnStack[i];
        if (fn.type === 'ArrowFunctionExpression') {
          fnUsesDisallowedHoistSyntax.add(fn);
        } else {
          break;
        }
      }
      return;
    }
    const binding = currentScope.resolve(name);
    if (!binding) return;
    const curFnScope = currentScope.nearestFunctionScope();
    if (binding.functionScope !== curFnScope) {
      binding.capturedByInnerFunction = true;
      // Record transitive capture for every inner function strictly inside `binding.declScope`!
      if (!binding.isTopLevelScopeLogic && !binding.isCompilerPrologue) {
        const ownerFn = binding.functionScope.fnNode;
        const ownerIdx = ownerFn ? activeFnStack.indexOf(ownerFn) : -1;
        const startIdx = ownerIdx >= 0 ? ownerIdx + 1 : 1;
        for (let k = startIdx; k < activeFnStack.length; k += 1) {
          const innerFn = activeFnStack[k];
          let set = capturedNonRootByFn.get(innerFn);
          if (!set) {
            set = new Set<BindingRecord>();
            capturedNonRootByFn.set(innerFn, set);
          }
          set.add(binding);
        }
      }
    }
  }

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
    innerFunctionNodes.push(fnNode);
    capturedNonRootByFn.set(fnNode, new Set<BindingRecord>());
    const fnScope = new LexicalScope(parentScope, true, fnNode);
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
        isSelfNamedFnExpr: true,
        capturedByInnerFunction: false,
        cellIdentifier: null,
        argIdentifier: null,
        fnDeclNode: null,
      });
    }

    activeFnStack.push(fnNode);
    try {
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
            isSelfNamedFnExpr: false,
            capturedByInnerFunction: false,
            cellIdentifier: null,
            argIdentifier: null,
            fnDeclNode: null,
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
    } finally {
      activeFnStack.pop();
    }
  }

  function walkPass1(node: unknown, scope: LexicalScope): void {
    if (!isAstNode(node)) return;
    switch (node.type) {
      case 'Identifier':
        markReference(String(node.name), scope);
        return;

      case 'ThisExpression':
        for (let i = activeFnStack.length - 1; i >= 1; i -= 1) {
          const fn = activeFnStack[i];
          if (fn.type === 'ArrowFunctionExpression') {
            fnUsesDisallowedHoistSyntax.add(fn);
          } else {
            break;
          }
        }
        return;

      case 'Super':
        for (let i = 1; i < activeFnStack.length; i += 1) {
          fnUsesDisallowedHoistSyntax.add(activeFnStack[i]);
        }
        return;

      case 'FunctionDeclaration':
      case 'FunctionExpression':
      case 'ArrowFunctionExpression':
        walkFunctionNodePass1(node, scope);
        return;

      case 'BlockStatement': {
        let blkScope = scopeByNode.get(node);
        if (!blkScope) {
          blkScope = new LexicalScope(scope, false, null);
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
        const loopScope = new LexicalScope(scope, false, null);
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
        const catchScope = new LexicalScope(scope, false, null);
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
              isSelfNamedFnExpr: false,
              capturedByInnerFunction: false,
              cellIdentifier: null,
              argIdentifier: null,
              fnDeclNode: null,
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

  // Assign deterministic cell identifiers:
  // - Top-level `scope_logic` `let` / `var` -> `scopeCell`
  // - ALL non-root captured bindings (`param`, `let`, `const`, `var`, `function`, `catch`) -> `paramCell` / `localCell`
  let cellUid = 0;
  const visitedScopes = new Set<LexicalScope>();
  function assignCellsInScope(sc: LexicalScope): void {
    if (visitedScopes.has(sc)) return;
    visitedScopes.add(sc);
    for (const b of sc.bindings.values()) {
      if (b.isCompilerPrologue || b.isReactivePrimitiveCall || b.isSelfNamedFnExpr) {
        continue;
      }
      if (b.isTopLevelScopeLogic) {
        if (b.kind === 'let' || b.kind === 'var') {
          const safe = sanitizeIdent(b.name);
          b.cellIdentifier = `__iuiCell$${safe}$${cellUid++}`;
        }
        continue;
      }
      if (b.capturedByInnerFunction) {
        if (b.kind === 'param' && skipParamCells) {
          continue;
        }
        const safe = sanitizeIdent(b.name);
        const idNum = cellUid++;
        b.cellIdentifier = `__iuiCell$${safe}$${idNum}`;
        if (b.kind === 'param') {
          b.argIdentifier = `__iuiArg$${safe}$${idNum}`;
        }
      }
    }
  }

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

  // Determine which inner functions can be hoisted into `__iuiRegAll()` for checkpoint recovery:
  // Every non-root captured binding of `fnNode` must have a `cellIdentifier`, and `fnNode` must not
  // capture enclosing `arguments`/`this`/`super` via arrow syntax.
  let fnDefSeq = 0;
  const fnDefIdByNode = new Map<AstNode, string>();
  const orderedCapturedCellsByFn = new Map<AstNode, BindingRecord[]>();
  const topLevelScopeFnBindings: BindingRecord[] = [];

  for (const b of rootFnScope.bindings.values()) {
    if (b.isTopLevelScopeLogic && b.kind === 'function' && b.fnDeclNode) {
      topLevelScopeFnBindings.push(b);
    }
  }

  for (const fnNode of innerFunctionNodes) {
    // Top-level FunctionDeclarations in `rootFnScope` are registered via `regTopFn` directly
    if (
      fnNode.type === 'FunctionDeclaration' &&
      isAstNode(fnNode.id) &&
      rootFnScope.bindings.get(String(fnNode.id.name))?.fnDeclNode === fnNode
    ) {
      continue;
    }
    if (fnUsesDisallowedHoistSyntax.has(fnNode)) {
      continue;
    }
    const capSet = capturedNonRootByFn.get(fnNode) ?? new Set<BindingRecord>();
    const capList = Array.from(capSet);
    if (capList.some((b) => !b.cellIdentifier)) {
      // Only occurs when `skipParamCellsForMutant` (`R2-MUT-03`) intentionally omits a param cell
      continue;
    }
    fnDefIdByNode.set(fnNode, `${meta.fragmentId}::fn::${fnDefSeq++}`);
    orderedCapturedCellsByFn.set(fnNode, capList);
  }

  // ---------------------------------------------------------------------------
  // Pass 2: Bottom-Up Recursive Source Splicing & Closure Registration Table
  // ---------------------------------------------------------------------------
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

  const regStatements: string[] = [];
  for (const topFn of topLevelScopeFnBindings) {
    const topFnId = `${meta.scopeId}::topfn::${topFn.name}`;
    regStatements.push(`__iuiTx.regTopFn(${JSON.stringify(topFnId)}, ${topFn.name});`);
  }

  let destructSeq = 0;
  let tempPatternSeq = 0;

  /**
   * Splices formal parameter patterns + parameter default expressions of `fnScope`.
   * Inside formal parameter defaults, references to earlier parameters of the SAME `fnScope`
   * resolve to `b.argIdentifier` (since body cells are created right after formal params bind).
   */
  function collectFormalParamPatternSplices(
    pattern: unknown,
    fnScope: LexicalScope,
    outSplices: TextSplice[],
  ): void {
    if (!isAstNode(pattern)) return;
    switch (pattern.type) {
      case 'Identifier': {
        const b = fnScope.bindings.get(String(pattern.name));
        if (b && b.declScope === fnScope && b.kind === 'param' && b.argIdentifier) {
          outSplices.push({
            start: pattern.start,
            end: pattern.end,
            replacement: b.argIdentifier,
          });
        }
        break;
      }
      case 'AssignmentPattern': {
        collectFormalParamPatternSplices(pattern.left, fnScope, outSplices);
        collectSplices(pattern.right, fnScope, outSplices, false, fnScope);
        break;
      }
      case 'ArrayPattern': {
        const els = pattern.elements as unknown[];
        if (Array.isArray(els)) {
          for (const el of els) if (el) collectFormalParamPatternSplices(el, fnScope, outSplices);
        }
        break;
      }
      case 'ObjectPattern': {
        const props = pattern.properties as unknown[];
        if (Array.isArray(props)) {
          for (const p of props) {
            if (!isAstNode(p)) continue;
            if (p.type === 'RestElement') {
              collectFormalParamPatternSplices(p.argument, fnScope, outSplices);
            } else {
              if (p.computed) {
                collectSplices(p.key, fnScope, outSplices, false, fnScope);
              }
              if (p.shorthand) {
                if (isAstNode(p.value) && p.value.type === 'Identifier') {
                  const b = fnScope.bindings.get(String(p.value.name));
                  if (b && b.declScope === fnScope && b.kind === 'param' && b.argIdentifier) {
                    outSplices.push({
                      start: p.start,
                      end: p.end,
                      replacement: `${b.name}: ${b.argIdentifier}`,
                    });
                    continue;
                  }
                } else if (
                  isAstNode(p.value) &&
                  p.value.type === 'AssignmentPattern' &&
                  isAstNode(p.value.left) &&
                  p.value.left.type === 'Identifier' &&
                  isAstNode(p.value.right)
                ) {
                  const b = fnScope.bindings.get(String(p.value.left.name));
                  if (b && b.declScope === fnScope && b.kind === 'param' && b.argIdentifier) {
                    const rightNode = p.value.right;
                    const defSplices: TextSplice[] = [];
                    collectSplices(rightNode, fnScope, defSplices, false, fnScope);
                    const renderedDef = renderSliceWithInnerSplices(
                      rightNode.start,
                      rightNode.end,
                      defSplices,
                    );
                    outSplices.push({
                      start: p.start,
                      end: p.end,
                      replacement: `${b.name}: ${b.argIdentifier} = ${renderedDef}`,
                    });
                    continue;
                  }
                }
              }
              collectFormalParamPatternSplices(p.value, fnScope, outSplices);
            }
          }
        }
        break;
      }
      case 'RestElement':
        collectFormalParamPatternSplices(pattern.argument, fnScope, outSplices);
        break;
      default:
        break;
    }
  }

  /**
   * Rewrites a destructuring LHS pattern (`const { a, b } = init` or `let [x, y] = init`) when one
   * or more bound identifiers are cell-backed, binding temporary raw variables first.
   */
  function rewriteDestructuringDeclaratorPattern(
    pattern: AstNode,
    scope: LexicalScope,
    paramDefaultOwnerScope: LexicalScope | null,
    tempBindingsOut: Array<{ binding: BindingRecord; rawTempName: string }>,
    localSplices: TextSplice[],
  ): void {
    switch (pattern.type) {
      case 'Identifier': {
        const b = scope.resolve(String(pattern.name));
        if (b && b.declScope === scope && b.cellIdentifier) {
          const rawTemp = `__iuiPat$${sanitizeIdent(b.name)}$${tempPatternSeq++}`;
          tempBindingsOut.push({ binding: b, rawTempName: rawTemp });
          localSplices.push({
            start: pattern.start,
            end: pattern.end,
            replacement: rawTemp,
          });
        }
        break;
      }
      case 'AssignmentPattern': {
        rewriteDestructuringDeclaratorPattern(
          pattern.left as AstNode,
          scope,
          paramDefaultOwnerScope,
          tempBindingsOut,
          localSplices,
        );
        collectSplices(pattern.right, scope, localSplices, false, paramDefaultOwnerScope);
        break;
      }
      case 'ArrayPattern': {
        const els = pattern.elements as unknown[];
        if (Array.isArray(els)) {
          for (const el of els) {
            if (isAstNode(el)) {
              rewriteDestructuringDeclaratorPattern(
                el,
                scope,
                paramDefaultOwnerScope,
                tempBindingsOut,
                localSplices,
              );
            }
          }
        }
        break;
      }
      case 'ObjectPattern': {
        const props = pattern.properties as unknown[];
        if (Array.isArray(props)) {
          for (const p of props) {
            if (!isAstNode(p)) continue;
            if (p.type === 'RestElement' && isAstNode(p.argument)) {
              rewriteDestructuringDeclaratorPattern(
                p.argument,
                scope,
                paramDefaultOwnerScope,
                tempBindingsOut,
                localSplices,
              );
            } else {
              if (p.computed) {
                collectSplices(p.key, scope, localSplices, false, paramDefaultOwnerScope);
              }
              if (p.shorthand && isAstNode(p.value) && p.value.type === 'Identifier') {
                const b = scope.resolve(String(p.value.name));
                if (b && b.declScope === scope && b.cellIdentifier) {
                  const rawTemp = `__iuiPat$${sanitizeIdent(b.name)}$${tempPatternSeq++}`;
                  tempBindingsOut.push({ binding: b, rawTempName: rawTemp });
                  localSplices.push({
                    start: p.start,
                    end: p.end,
                    replacement: `${b.name}: ${rawTemp}`,
                  });
                  continue;
                }
              } else if (
                p.shorthand &&
                isAstNode(p.value) &&
                p.value.type === 'AssignmentPattern' &&
                isAstNode(p.value.left) &&
                p.value.left.type === 'Identifier' &&
                isAstNode(p.value.right)
              ) {
                const b = scope.resolve(String(p.value.left.name));
                if (b && b.declScope === scope && b.cellIdentifier) {
                  const rightNode = p.value.right;
                  const rawTemp = `__iuiPat$${sanitizeIdent(b.name)}$${tempPatternSeq++}`;
                  tempBindingsOut.push({ binding: b, rawTempName: rawTemp });
                  const defSplices: TextSplice[] = [];
                  collectSplices(rightNode, scope, defSplices, false, paramDefaultOwnerScope);
                  const renderedDef = renderSliceWithInnerSplices(
                    rightNode.start,
                    rightNode.end,
                    defSplices,
                  );
                  localSplices.push({
                    start: p.start,
                    end: p.end,
                    replacement: `${b.name}: ${rawTemp} = ${renderedDef}`,
                  });
                  continue;
                }
              }
              if (isAstNode(p.value)) {
                rewriteDestructuringDeclaratorPattern(
                  p.value,
                  scope,
                  paramDefaultOwnerScope,
                  tempBindingsOut,
                  localSplices,
                );
              }
            }
          }
        }
        break;
      }
      case 'RestElement': {
        if (isAstNode(pattern.argument)) {
          rewriteDestructuringDeclaratorPattern(
            pattern.argument,
            scope,
            paramDefaultOwnerScope,
            tempBindingsOut,
            localSplices,
          );
        }
        break;
      }
      default:
        break;
    }
  }

  /**
   * Renders a transformed function node (`FunctionDeclaration` / `FunctionExpression` / `ArrowFunctionExpression`),
   * injecting captured `paramCell` prologues and hoisted block local `FunctionDeclaration` prologues.
   */
  function renderTransformedFunctionDefinition(fnNode: AstNode, parentScope: LexicalScope): string {
    const fnScope = scopeByNode.get(fnNode) ?? parentScope;
    const innerSplices: TextSplice[] = [];

    const fnParams = Array.isArray(fnNode.params) ? (fnNode.params as AstNode[]) : [];
    for (const p of fnParams) {
      collectFormalParamPatternSplices(p, fnScope, innerSplices);
    }

    const capturedParams = Array.from(fnScope.bindings.values()).filter(
      (b) => b.declScope === fnScope && b.kind === 'param' && b.cellIdentifier && b.argIdentifier,
    );
    const paramPrologue = capturedParams
      .map((b) => `const ${b.cellIdentifier} = __iuiTx.paramCell(${b.argIdentifier});`)
      .join(' ');

    const bodyNode = fnNode.body;
    if (isAstNode(bodyNode) && bodyNode.type === 'BlockStatement') {
      collectBlockStatementSplices(bodyNode, fnScope, innerSplices, paramPrologue);
    } else if (isAstNode(bodyNode)) {
      const exprSplices: TextSplice[] = [];
      collectSplices(bodyNode, fnScope, exprSplices, false, null);
      const renderedExpr = renderSliceWithInnerSplices(bodyNode.start, bodyNode.end, exprSplices);
      if (paramPrologue.length > 0) {
        const searchFrom = fnParams.length > 0 ? fnParams[fnParams.length - 1]!.end : fnNode.start;
        let conciseStart = bodyNode.start;
        for (let i = searchFrom; i <= bodyNode.start - 2; i += 1) {
          const ch = code[i];
          const next = code[i + 1];
          if (ch === '/' && next === '/') {
            i += 2;
            while (i < bodyNode.start && code[i] !== '\n' && code[i] !== '\r') i += 1;
            continue;
          }
          if (ch === '/' && next === '*') {
            i += 2;
            while (i <= bodyNode.start - 2 && !(code[i] === '*' && code[i + 1] === '/')) i += 1;
            i += 1;
            continue;
          }
          if (ch === '=' && next === '>') {
            conciseStart = i + 2;
            break;
          }
        }
        innerSplices.push({
          start: conciseStart,
          end: fnNode.end,
          replacement: ` { ${paramPrologue} return (${renderedExpr}); }`,
        });
      } else if (exprSplices.length > 0) {
        innerSplices.push(...exprSplices);
      }
    }

    let rendered = renderSliceWithInnerSplices(fnNode.start, fnNode.end, innerSplices);
    // If a `FunctionDeclaration` is being registered as an expression inside `regClosure(...)`,
    // `function foo(...) {}` is already a valid JS `FunctionExpression` when placed in expression position!
    return rendered;
  }

  /**
   * Processes a `BlockStatement`, hoisting any local non-root `FunctionDeclaration`s that have
   * closure registrations or cells to the top of the block (right after `extraPrologue`).
   */
  function collectBlockStatementSplices(
    blockNode: AstNode,
    fallbackScope: LexicalScope,
    outSplices: TextSplice[],
    extraPrologue = '',
  ): void {
    const blkScope = scopeByNode.get(blockNode) ?? fallbackScope;
    const stmts = Array.isArray(blockNode.body) ? (blockNode.body as AstNode[]) : [];

    const hoistedCellDecls: string[] = [];
    const hoistedFnAssigns: string[] = [];
    const skippedHoistedStmts = new Set<AstNode>();

    if (blkScope !== rootFnScope) {
      for (const st of stmts) {
        if (st.type === 'FunctionDeclaration' && isAstNode(st.id) && st.id.type === 'Identifier') {
          const fnName = String(st.id.name);
          const b = blkScope.bindings.get(fnName);
          const fnDefId = fnDefIdByNode.get(st);
          if (b && b.fnDeclNode === st && fnDefId) {
            const capCells = orderedCapturedCellsByFn.get(st) ?? [];
            const cellParamNames = capCells.map((c) => c.cellIdentifier!).join(', ');
            const renderedFn = renderTransformedFunctionDefinition(st, blkScope);
            regStatements.push(
              `__iuiTx.regClosure(${JSON.stringify(fnDefId)}, (${cellParamNames}) => (${renderedFn}));`,
            );
            const bindExpr = `__iuiTx.bindClosure(${JSON.stringify(fnDefId)}, [${cellParamNames}])`;
            if (b.cellIdentifier) {
              hoistedCellDecls.push(`const ${b.cellIdentifier} = __iuiTx.localCell(undefined, false);`);
              hoistedFnAssigns.push(`${b.cellIdentifier}.v = ${bindExpr};`);
            } else {
              hoistedCellDecls.push(`const ${fnName} = ${bindExpr};`);
            }
            skippedHoistedStmts.add(st);
            outSplices.push({
              start: st.start,
              end: st.end,
              replacement: '',
            });
          }
        }
      }
    }

    const combinedPrologue = [extraPrologue, ...hoistedCellDecls, ...hoistedFnAssigns]
      .filter((s) => s.length > 0)
      .join(' ');
    if (combinedPrologue.length > 0) {
      outSplices.push({
        start: blockNode.start + 1,
        end: blockNode.start + 1,
        replacement: ` ${combinedPrologue}`,
      });
    }

    for (const st of stmts) {
      if (skippedHoistedStmts.has(st)) continue;
      collectSplices(st, blkScope, outSplices, false, null);
    }
  }

  function collectSplices(
    node: unknown,
    scope: LexicalScope,
    outSplices: TextSplice[],
    insideExportSymbolsObject = false,
    paramDefaultOwnerScope: LexicalScope | null = null,
  ): void {
    if (!isAstNode(node)) return;

    switch (node.type) {
      case 'Identifier': {
        const b = scope.resolve(String(node.name));
        if (!b) return;
        if (
          paramDefaultOwnerScope &&
          b.declScope === paramDefaultOwnerScope &&
          b.kind === 'param' &&
          b.argIdentifier
        ) {
          outSplices.push({
            start: node.start,
            end: node.end,
            replacement: b.argIdentifier,
          });
          return;
        }
        if (b.cellIdentifier) {
          outSplices.push({
            start: node.start,
            end: node.end,
            replacement: `${b.cellIdentifier}.v`,
          });
        }
        return;
      }

      case 'FunctionDeclaration': {
        // Top-level FunctionDeclarations in `rootFnScope` (or un-hoisted fallback local functions)
        const rendered = renderTransformedFunctionDefinition(node, scope);
        if (rendered !== code.slice(node.start, node.end)) {
          outSplices.push({
            start: node.start,
            end: node.end,
            replacement: rendered,
          });
        }
        return;
      }

      case 'FunctionExpression':
      case 'ArrowFunctionExpression': {
        const renderedFn = renderTransformedFunctionDefinition(node, scope);
        const fnDefId = fnDefIdByNode.get(node);
        if (fnDefId) {
          const capCells = orderedCapturedCellsByFn.get(node) ?? [];
          const cellParamNames = capCells.map((c) => c.cellIdentifier!).join(', ');
          regStatements.push(
            `__iuiTx.regClosure(${JSON.stringify(fnDefId)}, (${cellParamNames}) => (${renderedFn}));`,
          );
          outSplices.push({
            start: node.start,
            end: node.end,
            replacement: `__iuiTx.bindClosure(${JSON.stringify(fnDefId)}, [${cellParamNames}])`,
          });
        } else if (renderedFn !== code.slice(node.start, node.end)) {
          outSplices.push({
            start: node.start,
            end: node.end,
            replacement: renderedFn,
          });
        }
        return;
      }

      case 'BlockStatement': {
        collectBlockStatementSplices(node, scope, outSplices, '');
        return;
      }

      case 'ForStatement':
      case 'ForInStatement':
      case 'ForOfStatement': {
        const loopScope = scopeByNode.get(node) ?? scope;
        // Check if loop header declares any captured lexical binding (`for (let i = 0; ...)` or `for (const x of list)`)
        const headerDecl = node.type === 'ForStatement' ? node.init : node.left;
        const capturedLoopBindings: Array<{ binding: BindingRecord; loopVarName: string }> = [];
        if (isAstNode(headerDecl) && headerDecl.type === 'VariableDeclaration') {
          const ids: AstNode[] = [];
          const decls = Array.isArray(headerDecl.declarations)
            ? (headerDecl.declarations as AstNode[])
            : [];
          for (const d of decls) collectPatternIdentifiers(d.id, ids);
          for (const id of ids) {
            const b = loopScope.bindings.get(String(id.name));
            if (b && b.declScope === loopScope && b.cellIdentifier) {
              capturedLoopBindings.push({
                binding: b,
                loopVarName: `__iuiLoop$${sanitizeIdent(b.name)}$${tempPatternSeq++}`,
              });
            }
          }
        }

        if (capturedLoopBindings.length > 0 && isAstNode(headerDecl)) {
          const loopVarByBinding = new Map<BindingRecord, string>();
          for (const item of capturedLoopBindings) {
            loopVarByBinding.set(item.binding, item.loopVarName);
          }

          // Rewrite header binding identifiers to `loopVarName`
          const hdrSplices: TextSplice[] = [];
          const decls = Array.isArray(headerDecl.declarations)
            ? (headerDecl.declarations as AstNode[])
            : [];
          for (const d of decls) {
            const ids: AstNode[] = [];
            collectPatternIdentifiers(d.id, ids);
            for (const id of ids) {
              const b = loopScope.bindings.get(String(id.name));
              const lv = b ? loopVarByBinding.get(b) : undefined;
              if (lv) {
                hdrSplices.push({ start: id.start, end: id.end, replacement: lv });
              }
            }
            if (d.init) collectSplices(d.init, loopScope, hdrSplices, false, null);
          }
          outSplices.push(...hdrSplices);

          if (node.type === 'ForStatement') {
            // In `test` and `update`, rewrite captured loop bindings to `loopVarName`
            const rewriteLoopHeaderExpr = (exprNode: unknown): void => {
              if (!isAstNode(exprNode)) return;
              const exprSplices: TextSplice[] = [];
              collectSplices(exprNode, loopScope, exprSplices, false, null);
              // Replace any `.v` references to this loop's own captured bindings in header test/update with `loopVarName`
              for (let i = 0; i < exprSplices.length; i += 1) {
                for (const { binding, loopVarName } of capturedLoopBindings) {
                  if (exprSplices[i].replacement === `${binding.cellIdentifier}.v`) {
                    exprSplices[i] = {
                      start: exprSplices[i].start,
                      end: exprSplices[i].end,
                      replacement: loopVarName,
                    };
                  }
                }
              }
              outSplices.push(...exprSplices);
            };
            rewriteLoopHeaderExpr(node.test);
            rewriteLoopHeaderExpr(node.update);
          } else {
            collectSplices(node.right, loopScope, outSplices, false, null);
          }

          // Wrap loop body so each iteration allocates its own fresh per-iteration cell (and syncs back on `for` update!)
          const bodyNode = node.body as AstNode;
          const bodySplices: TextSplice[] = [];
          collectSplices(bodyNode, loopScope, bodySplices, false, null);
          const renderedBody = renderSliceWithInnerSplices(bodyNode.start, bodyNode.end, bodySplices);
          const initCellsCode = capturedLoopBindings
            .map(
              ({ binding, loopVarName }) =>
                `const ${binding.cellIdentifier} = __iuiTx.localCell(${loopVarName}, ${
                  binding.kind === 'const' ? 'true' : 'false'
                });`,
            )
            .join(' ');
          const syncBackCode =
            node.type === 'ForStatement'
              ? capturedLoopBindings
                  .filter(({ binding }) => binding.kind !== 'const')
                  .map(({ binding, loopVarName }) => `${loopVarName} = ${binding.cellIdentifier}.v;`)
                  .join(' ')
              : '';
          outSplices.push({
            start: bodyNode.start,
            end: bodyNode.end,
            replacement:
              syncBackCode.length > 0
                ? `{ ${initCellsCode} try ${
                    bodyNode.type === 'BlockStatement' ? renderedBody : `{ ${renderedBody} }`
                  } finally { ${syncBackCode} } }`
                : `{ ${initCellsCode} ${
                    bodyNode.type === 'BlockStatement' ? renderedBody.slice(1, -1) : renderedBody
                  } }`,
          });
          return;
        }

        if (node.type === 'ForStatement') {
          if (isAstNode(node.init)) {
            if (node.init.type === 'VariableDeclaration') {
              collectVarDeclSplices(node.init, loopScope, outSplices, true);
            } else {
              collectSplices(node.init, loopScope, outSplices, false, null);
            }
          }
          collectSplices(node.test, loopScope, outSplices, false, null);
          collectSplices(node.update, loopScope, outSplices, false, null);
          collectSplices(node.body, loopScope, outSplices, false, null);
        } else {
          if (isAstNode(node.left)) {
            if (node.left.type === 'VariableDeclaration') {
              collectVarDeclSplices(node.left, loopScope, outSplices, true);
            } else {
              collectAssignmentTargetSplices(node.left, loopScope, outSplices, null);
            }
          }
          collectSplices(node.right, loopScope, outSplices, false, null);
          collectSplices(node.body, loopScope, outSplices, false, null);
        }
        return;
      }

      case 'CatchClause': {
        const catchScope = scopeByNode.get(node) ?? scope;
        const capturedCatchBindings = Array.from(catchScope.bindings.values()).filter(
          (b) => b.declScope === catchScope && b.cellIdentifier !== null,
        );
        if (capturedCatchBindings.length > 0 && isAstNode(node.param) && isAstNode(node.body)) {
          const tempBindings: Array<{ binding: BindingRecord; rawTempName: string }> = [];
          const patSplices: TextSplice[] = [];
          rewriteDestructuringDeclaratorPattern(node.param, catchScope, null, tempBindings, patSplices);
          outSplices.push(...patSplices);
          const catchPrologue = tempBindings
            .map(({ binding, rawTempName }) => `const ${binding.cellIdentifier} = __iuiTx.localCell(${rawTempName}, false);`)
            .join(' ');
          collectBlockStatementSplices(node.body, catchScope, outSplices, catchPrologue);
          return;
        }
        if (isAstNode(node.param)) {
          collectPatternDefaultSplices(node.param, catchScope, outSplices, null);
        }
        collectSplices(node.body, catchScope, outSplices, false, null);
        return;
      }

      case 'VariableDeclaration':
        collectVarDeclSplices(node, scope, outSplices, false);
        return;

      case 'AssignmentExpression':
        collectAssignmentTargetSplices(node.left, scope, outSplices, paramDefaultOwnerScope);
        collectSplices(node.right, scope, outSplices, false, paramDefaultOwnerScope);
        return;

      case 'UpdateExpression':
        collectAssignmentTargetSplices(node.argument, scope, outSplices, paramDefaultOwnerScope);
        return;

      case 'MemberExpression':
        collectSplices(node.object, scope, outSplices, false, paramDefaultOwnerScope);
        if (node.computed) {
          collectSplices(node.property, scope, outSplices, false, paramDefaultOwnerScope);
        }
        return;

      case 'CallExpression': {
        collectSplices(node.callee, scope, outSplices, false, paramDefaultOwnerScope);
        const isExportCall = isExportSymbolsCall(node, blockParamName);
        const args = Array.isArray(node.arguments) ? (node.arguments as AstNode[]) : [];
        for (let i = 0; i < args.length; i += 1) {
          collectSplices(
            args[i],
            scope,
            outSplices,
            isExportCall && i === 0 && args[i].type === 'ObjectExpression',
            paramDefaultOwnerScope,
          );
        }
        return;
      }

      case 'ObjectExpression': {
        const props = Array.isArray(node.properties) ? (node.properties as AstNode[]) : [];
        for (const p of props) {
          if (!isAstNode(p)) continue;
          if (p.type === 'SpreadElement') {
            collectSplices(p.argument, scope, outSplices, false, paramDefaultOwnerScope);
          } else if (p.type === 'Property') {
            if (p.computed) {
              collectSplices(p.key, scope, outSplices, false, paramDefaultOwnerScope);
            }
            if (p.shorthand && isAstNode(p.value) && p.value.type === 'Identifier') {
              const b = scope.resolve(String(p.value.name));
              if (
                b &&
                paramDefaultOwnerScope &&
                b.declScope === paramDefaultOwnerScope &&
                b.kind === 'param' &&
                b.argIdentifier
              ) {
                outSplices.push({
                  start: p.start,
                  end: p.end,
                  replacement: `${b.name}: ${b.argIdentifier}`,
                });
                continue;
              }
              if (b && b.cellIdentifier) {
                const keyName = String(p.value.name);
                outSplices.push({
                  start: p.start,
                  end: p.end,
                  replacement: insideExportSymbolsObject
                    ? `${keyName}: ${b.cellIdentifier}`
                    : `${keyName}: ${b.cellIdentifier}.v`,
                });
                continue;
              }
            }
            collectSplices(p.value, scope, outSplices, false, paramDefaultOwnerScope);
          }
        }
        return;
      }

      case 'Property':
        if (node.computed) collectSplices(node.key, scope, outSplices, false, paramDefaultOwnerScope);
        collectSplices(node.value, scope, outSplices, false, paramDefaultOwnerScope);
        return;

      case 'LabeledStatement':
        collectSplices(node.body, scope, outSplices, false, paramDefaultOwnerScope);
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
              if (isAstNode(item)) {
                collectSplices(item, scope, outSplices, false, paramDefaultOwnerScope);
              }
            }
          } else if (isAstNode(val)) {
            collectSplices(val, scope, outSplices, false, paramDefaultOwnerScope);
          }
        }
      }
    }
  }

  function collectPatternDefaultSplices(
    pattern: unknown,
    scope: LexicalScope,
    outSplices: TextSplice[],
    paramDefaultOwnerScope: LexicalScope | null,
  ): void {
    if (!isAstNode(pattern)) return;
    switch (pattern.type) {
      case 'AssignmentPattern':
        collectPatternDefaultSplices(pattern.left, scope, outSplices, paramDefaultOwnerScope);
        collectSplices(pattern.right, scope, outSplices, false, paramDefaultOwnerScope);
        break;
      case 'ArrayPattern': {
        const els = pattern.elements as unknown[];
        if (Array.isArray(els)) {
          for (const el of els) {
            if (el) collectPatternDefaultSplices(el, scope, outSplices, paramDefaultOwnerScope);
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
              collectPatternDefaultSplices(p.argument, scope, outSplices, paramDefaultOwnerScope);
            } else {
              if (p.computed) {
                collectSplices(p.key, scope, outSplices, false, paramDefaultOwnerScope);
              }
              collectPatternDefaultSplices(p.value, scope, outSplices, paramDefaultOwnerScope);
            }
          }
        }
        break;
      }
      case 'RestElement':
        collectPatternDefaultSplices(pattern.argument, scope, outSplices, paramDefaultOwnerScope);
        break;
      default:
        break;
    }
  }

  function collectAssignmentTargetSplices(
    pattern: unknown,
    scope: LexicalScope,
    outSplices: TextSplice[],
    paramDefaultOwnerScope: LexicalScope | null,
  ): void {
    if (!isAstNode(pattern)) return;
    switch (pattern.type) {
      case 'Identifier': {
        const b = scope.resolve(String(pattern.name));
        if (
          b &&
          paramDefaultOwnerScope &&
          b.declScope === paramDefaultOwnerScope &&
          b.kind === 'param' &&
          b.argIdentifier
        ) {
          outSplices.push({
            start: pattern.start,
            end: pattern.end,
            replacement: b.argIdentifier,
          });
          break;
        }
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
        collectSplices(pattern.object, scope, outSplices, false, paramDefaultOwnerScope);
        if (pattern.computed) {
          collectSplices(pattern.property, scope, outSplices, false, paramDefaultOwnerScope);
        }
        break;
      case 'AssignmentPattern':
        collectAssignmentTargetSplices(pattern.left, scope, outSplices, paramDefaultOwnerScope);
        collectSplices(pattern.right, scope, outSplices, false, paramDefaultOwnerScope);
        break;
      case 'ArrayPattern': {
        const els = pattern.elements as unknown[];
        if (Array.isArray(els)) {
          for (const el of els) {
            if (el) collectAssignmentTargetSplices(el, scope, outSplices, paramDefaultOwnerScope);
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
              collectAssignmentTargetSplices(p.argument, scope, outSplices, paramDefaultOwnerScope);
            } else {
              if (p.computed) {
                collectSplices(p.key, scope, outSplices, false, paramDefaultOwnerScope);
              }
              collectAssignmentTargetSplices(p.value, scope, outSplices, paramDefaultOwnerScope);
            }
          }
        }
        break;
      }
      case 'RestElement':
        collectAssignmentTargetSplices(pattern.argument, scope, outSplices, paramDefaultOwnerScope);
        break;
      default:
        collectSplices(pattern, scope, outSplices, false, paramDefaultOwnerScope);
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

    const hasCellDeclarator =
      !inForHeader &&
      decls.some((d) => {
        if (!isAstNode(d.id)) return false;
        const ids: AstNode[] = [];
        collectPatternIdentifiers(d.id, ids);
        return ids.some((id) => {
          const b = scope.resolve(String(id.name));
          return Boolean(b && b.declScope === scope && b.cellIdentifier);
        });
      });

    if (hasCellDeclarator) {
      const isConstFlag = vKind === 'const' ? 'true' : 'false';
      const renderedParts: string[] = [];
      for (const d of decls) {
        const initNode = isAstNode(d.init) ? d.init : null;
        let renderedInit = 'undefined';
        if (initNode) {
          const innerInitSplices: TextSplice[] = [];
          collectSplices(initNode, scope, innerInitSplices, false, null);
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
                `const ${b.cellIdentifier} = __iuiTx.localCell((${renderedInit}), ${isConstFlag});`,
              );
            }
            continue;
          }
        }

        // Destructuring declarator (`const { a, b } = init` or `let [x, y] = init`) with >= 1 cell binding
        if (isAstNode(d.id)) {
          const tempBindings: Array<{ binding: BindingRecord; rawTempName: string }> = [];
          const patSplices: TextSplice[] = [];
          rewriteDestructuringDeclaratorPattern(d.id, scope, null, tempBindings, patSplices);
          const renderedPat = renderSliceWithInnerSplices(d.id.start, d.id.end, patSplices);
          renderedParts.push(`${vKind} ${renderedPat} = (${renderedInit});`);
          for (const { binding, rawTempName } of tempBindings) {
            if (binding.isTopLevelScopeLogic) {
              const cellKey = `${meta.scopeId}::let::${binding.name}`;
              renderedParts.push(
                `const ${binding.cellIdentifier} = __iuiTx.scopeCell(${JSON.stringify(cellKey)}, () => (${rawTempName}));`,
              );
            } else {
              renderedParts.push(
                `const ${binding.cellIdentifier} = __iuiTx.localCell(${rawTempName}, ${isConstFlag});`,
              );
            }
          }
        }
      }

      outSplices.push({
        start: declNode.start,
        end: declNode.end,
        replacement: renderedParts.join(' '),
      });
      return;
    }

    // Standard `const` (top-level `scope_logic` lazy `wrapScope`) or non-captured local bindings
    for (const d of decls) {
      collectPatternDefaultSplices(d.id, scope, outSplices, null);
      const initNode = isAstNode(d.init) ? d.init : null;
      if (!initNode) continue;

      const innerInitSplices: TextSplice[] = [];
      collectSplices(initNode, scope, innerInitSplices, false, null);

      let shouldWrapScope = false;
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
        if (!anyPrologueOrReactive && bindings.length > 0 && bindings.some((b) => b.isTopLevelScopeLogic)) {
          shouldWrapScope = true;
          const label =
            isAstNode(d.id) && d.id.type === 'Identifier'
              ? String(d.id.name)
              : `destruct_${destructSeq++}`;
          scopeKey = `${meta.scopeId}::const::${label}`;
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
          replacement: `__iuiTx.wrapScope(${JSON.stringify(scopeKey)}, () => (${renderedInit}))`,
        });
      } else {
        outSplices.push(...innerInitSplices);
      }
    }
  }

  const splices: TextSplice[] = [];
  for (const st of outerStmts) {
    collectSplices(st, rootFnScope, splices, false, null);
  }

  // Inject `const __iuiTx = this;` (+ `__iuiRegAll();` if any closure/top-fn builders were emitted)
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

  const hasRegs = regStatements.length > 0;
  splices.push({
    start: insertProloguePos,
    end: insertProloguePos,
    replacement: hasRegs ? ' const __iuiTx = this; __iuiRegAll();' : ' const __iuiTx = this;',
  });

  if (hasRegs) {
    const regFnCode = ` function __iuiRegAll() { ${regStatements.join(' ')} }`;
    splices.push({
      start: outerBody.end - 1,
      end: outerBody.end - 1,
      replacement: regFnCode,
    });
  }

  splices.sort((a, b) => b.start - a.start);
  let instrumented = code;
  for (const sp of splices) {
    instrumented = `${instrumented.slice(0, sp.start)}${sp.replacement}${instrumented.slice(sp.end)}`;
  }
  return instrumented;
}
