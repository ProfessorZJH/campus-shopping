/**
 * Non-Executing Platform-Agnostic Versioned JavaScript Program Generator (`iui-program/1.0`).
 *
 * Strictly satisfies Phase 02 Section 14 & Section 28:
 * - Compiles verified `JavaScriptBlock`, `JSXElement` props/events, and JSX `{expression}` (including
 *   embedded `.map(it => <Row .../>)` JSX) into self-contained, platform-agnostic ES2022 JavaScript
 *   program fragments + typed descriptors (`StateDeclarationDescriptor`, `DerivedDeclarationDescriptor`,
 *   `EventFunctionDescriptor`, `ComponentInstruction`, `ResourceDescriptor`, `ProgramDependency`,
 *   `SourceMapping`).
 * - Preserves full standard JS algorithm expressiveness (custom functions, loops, conditionals,
 *   array/object transforms, proportional redistribution, Undo/Redo stacks, nonlinear solvers).
 * - Enforces `ensureStateSlot(stateId, initThunk, { initOnce: true })` so subsequent streaming deltas
 *   NEVER re-initialize or overwrite user-modified state (`userDirtyEpoch > 0`).
 * - Wraps pure derived/render/prop evaluations in `__rt.withReadOnlyBarrier(context, thunk)` and event
 *   callbacks in `__rt.createEventTransaction(deliveryMode, handler)`.
 * - Verifies EVERY generated JS fragment using standard `acorn.parse(code, { ecmaVersion: 2022 })`
 *   (WITHOUT JSX plugin and WITHOUT executing any code!).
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
  EvaluationContext,
  JavaScriptBlockNode,
  JSXElementNode,
  JSXFragmentNode,
  MarkdownNode,
  SourceSpan,
  TextNode,
  ErrorNode,
} from '../types/ast.js';
import {
  PROGRAM_MANIFEST_VERSION,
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
  type RuntimePropValidationRequirement,
  type SourceMapping,
  type StateDeclarationDescriptor,
} from '../types/program.js';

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

/**
 * Lowers an ESTree expression (potentially containing nested JSXElement / JSXFragment nodes)
 * into pure standard ES2022 JavaScript (`__rt.createElement` / `__rt.createFragment`).
 */
function lowerEstreeExpressionToEs2022(
  node: EstreeLikeNode,
  rawSlice: string,
  offsetDelta: number,
  registry: LoadedComponentRegistry,
  parentScopePath: string,
): string {
  if (node.type === 'JSXElement') {
    const opening = node.openingElement as EstreeLikeNode;
    const compName = estreeTagName(opening.name as EstreeLikeNode);
    const contract = registry.byName.get(compName) ?? null;
    let keyExpr = 'null';
    const propEntries: string[] = [];
    const eventEntries: string[] = [];

    for (const attr of (opening.attributes as EstreeLikeNode[]) ?? []) {
      if (attr.type !== 'JSXAttribute') continue;
      const pName = String((attr.name as EstreeLikeNode).name);
      const val = attr.value as EstreeLikeNode | null | undefined;
      let valCode = 'true';
      if (val) {
        if (val.type === 'Literal') {
          valCode = JSON.stringify(val.value);
        } else if (val.type === 'JSXExpressionContainer') {
          const inner = val.expression as EstreeLikeNode;
          valCode = `(${lowerEstreeExpressionToEs2022(inner, rawSlice, offsetDelta, registry, `${parentScopePath}/${compName}`)})`;
        }
      }
      if (pName === 'key') {
        keyExpr = valCode;
      } else if (/^on[A-Z]/.test(pName)) {
        const mode: EventDeliveryMode =
          contract?.eventsByName.get(pName)?.deliveryMode ?? 'discrete_barrier';
        eventEntries.push(`${JSON.stringify(pName)}: __rt.createEventTransaction(${JSON.stringify(mode)}, ${valCode})`);
      } else {
        propEntries.push(`${JSON.stringify(pName)}: ${valCode}`);
      }
    }

    const childExprs: string[] = [];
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
            `(${lowerEstreeExpressionToEs2022(inner, rawSlice, offsetDelta, registry, `${parentScopePath}/${compName}`)})`,
          );
        }
      } else if (ch.type === 'JSXElement' || ch.type === 'JSXFragment') {
        childExprs.push(
          lowerEstreeExpressionToEs2022(ch, rawSlice, offsetDelta, registry, `${parentScopePath}/${compName}`),
        );
      }
    }

    return `__rt.createElement(${JSON.stringify(compName)}, { parentScopePath: ${JSON.stringify(parentScopePath)}, key: ${keyExpr}, props: { ${propEntries.join(', ')} }, events: { ${eventEntries.join(', ')} } }, [${childExprs.join(', ')}])`;
  }

  if (node.type === 'JSXFragment') {
    const childExprs: string[] = [];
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
            `(${lowerEstreeExpressionToEs2022(inner, rawSlice, offsetDelta, registry, parentScopePath)})`,
          );
        }
      } else if (ch.type === 'JSXElement' || ch.type === 'JSXFragment') {
        childExprs.push(lowerEstreeExpressionToEs2022(ch, rawSlice, offsetDelta, registry, parentScopePath));
      }
    }
    return `__rt.createFragment([${childExprs.join(', ')}])`;
  }

  // Find direct or nested JSX subtrees and splice them cleanly
  const replacements: Array<{ start: number; end: number; code: string }> = [];
  const collectJsx = (cur: unknown): void => {
    if (!cur || typeof cur !== 'object') return;
    const en = cur as EstreeLikeNode;
    if (en !== node && (en.type === 'JSXElement' || en.type === 'JSXFragment')) {
      replacements.push({
        start: en.start + offsetDelta,
        end: en.end + offsetDelta,
        code: lowerEstreeExpressionToEs2022(en, rawSlice, offsetDelta, registry, parentScopePath),
      });
      return;
    }
    for (const [k, v] of Object.entries(en)) {
      if (k === 'type' || k === 'start' || k === 'end' || k === 'loc' || k === 'range') continue;
      if (Array.isArray(v)) v.forEach(collectJsx);
      else if (v && typeof (v as { type?: unknown }).type === 'string') collectJsx(v);
    }
  };
  collectJsx(node);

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

export interface GeneratedBlockProgramDelta {
  readonly fragments: readonly ProgramFragment[];
  readonly stateDeclarations: readonly StateDeclarationDescriptor[];
  readonly derivedDeclarations: readonly DerivedDeclarationDescriptor[];
  readonly eventDescriptors: readonly EventFunctionDescriptor[];
  readonly componentInstructions: readonly ComponentInstruction[];
  readonly resources: readonly ResourceDescriptor[];
  readonly dependencies: readonly ProgramDependency[];
  readonly runtimeValidations: readonly RuntimePropValidationRequirement[];
  readonly sourceMappings: readonly SourceMapping[];
  readonly codegenBytes: number;
}

export class IncrementalProgramGenerator {
  private readonly sessionId: string;
  private readonly messageId: string;
  private readonly conversationId: string;
  private readonly tenantId: string | null;
  private readonly registry: LoadedComponentRegistry;

  private readonly fragments = new Map<string, ProgramFragment>();
  private readonly stateDecls = new Map<string, StateDeclarationDescriptor>();
  private readonly derivedDecls = new Map<string, DerivedDeclarationDescriptor>();
  private readonly eventDescs = new Map<string, EventFunctionDescriptor>();
  private readonly resources = new Map<string, ResourceDescriptor>();
  private readonly componentInstructions = new Map<string, ComponentInstruction>();
  private readonly dependencies: ProgramDependency[] = [];
  private readonly runtimeValidations: RuntimePropValidationRequirement[] = [];
  private readonly sourceMappings: SourceMapping[] = [];

  private resourceRevisionCounter = 0;
  totalCodegenBytes = 0;
  totalCodegenMs = 0;

  constructor(opts: {
    sessionId: string;
    messageId: string;
    conversationId: string;
    tenantId: string | null;
    registry: LoadedComponentRegistry;
  }) {
    this.sessionId = opts.sessionId;
    this.messageId = opts.messageId;
    this.conversationId = opts.conversationId;
    this.tenantId = opts.tenantId;
    this.registry = opts.registry;
  }

  private buildInstanceIdentity(instanceId: string): StateIdentity {
    return createStateIdentity({
      tenantId: this.tenantId,
      conversationId: this.conversationId,
      messageId: this.messageId,
      instanceId,
    });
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
   * and emits State, Derived, and Resource descriptors. Never re-emits on future pushes!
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

    const newStates: StateDeclarationDescriptor[] = [];
    const newDerived: DerivedDeclarationDescriptor[] = [];
    const newResources: ResourceDescriptor[] = [];
    const newDeps: ProgramDependency[] = [];
    const newMappings: SourceMapping[] = [];

    const stateByName = new Map(jsNode.stateDeclarations.map((s) => [s.name, s]));
    const derivedByName = new Map(jsNode.derivedDeclarations.map((d) => [d.name, d]));
    const resourceByName = new Map(jsNode.resourceReferences.map((r) => [r.name, r]));

    // Splice state(), derived(), and resource() call expressions into platform-agnostic __rt.* slots
    const splices: Array<{ start: number; end: number; code: string }> = [];
    for (const stmt of (estree.body as EstreeLikeNode[]) ?? []) {
      if (stmt.type !== 'VariableDeclaration') continue;
      for (const decl of (stmt.declarations as EstreeLikeNode[]) ?? []) {
        const dId = decl.id as EstreeLikeNode;
        const init = decl.init as EstreeLikeNode | null | undefined;
        if (dId.type !== 'Identifier' || !init || init.type !== 'CallExpression') continue;
        const callee = init.callee as EstreeLikeNode;
        if (callee.type !== 'Identifier') continue;
        const cname = String(callee.name);
        const varName = String(dId.name);

        if (cname === 'state' && stateByName.has(varName)) {
          const sNode = stateByName.get(varName)!;
          const sId = sNode.identity.stateDeclarationId!;
          const arg0 = ((init.arguments as EstreeLikeNode[]) ?? [])[0];
          const initCode = arg0
            ? lowerEstreeExpressionToEs2022(arg0, jsNode.rawCode, 0, this.registry, scopeId)
            : 'undefined';
          splices.push({
            start: init.start,
            end: init.end,
            code: `__rt.ensureStateSlot(${JSON.stringify(sId)}, () => (${initCode}), { initOnce: true })`,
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
          this.stateDecls.set(sId, sDesc);
          newStates.push(sDesc);
          newMappings.push({ targetId: sId, targetKind: 'state', sourceSpan: sNode.sourceSpan });
        } else if (cname === 'derived' && derivedByName.has(varName)) {
          const dNode = derivedByName.get(varName)!;
          const dId = dNode.identity.stateDeclarationId!;
          const fnArg = ((init.arguments as EstreeLikeNode[]) ?? [])[0];
          const fnCode = fnArg
            ? lowerEstreeExpressionToEs2022(fnArg, jsNode.rawCode, 0, this.registry, scopeId)
            : '() => undefined';
          const resolvedDepIds: string[] = [];
          for (const depSym of dNode.dependencies) {
            const depTarget = this.resolveDependencyId(depSym, blockScope, analyzer);
            const depId = depTarget?.targetId ?? buildStateDeclarationId(scopeId, depSym);
            resolvedDepIds.push(depId);
            const edge: ProgramDependency = {
              fromId: dId,
              toId: depId,
              kind: depTarget?.kind ?? 'reads_state',
            };
            this.dependencies.push(edge);
            newDeps.push(edge);
          }
          splices.push({
            start: init.start,
            end: init.end,
            code: `__rt.defineDerivedSlot(${JSON.stringify(dId)}, ${JSON.stringify(resolvedDepIds)}, () => __rt.withReadOnlyBarrier("PURE_DERIVED", ${fnCode}))`,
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
          this.derivedDecls.set(dId, dDesc);
          newDerived.push(dDesc);
          newMappings.push({ targetId: dId, targetKind: 'derived', sourceSpan: dNode.sourceSpan });
        } else if (cname === 'resource' && resourceByName.has(varName)) {
          const rNode = resourceByName.get(varName)!;
          const rId = rNode.identity.stateDeclarationId!;
          const normParams = normalizeJsonObject(rNode.params);
          splices.push({
            start: init.start,
            end: init.end,
            code: `__rt.bindResourceSlot(${JSON.stringify(rId)}, ${JSON.stringify(rNode.resourceKind)}, ${JSON.stringify(normParams)})`,
          });

          this.resourceRevisionCounter += 1;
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
            revision: this.resourceRevisionCounter,
            sourceSpan: rNode.sourceSpan,
          };
          this.resources.set(rId, rDesc);
          newResources.push(rDesc);
          newMappings.push({ targetId: rId, targetKind: 'resource', sourceSpan: rNode.sourceSpan });
        }
      }
    }

    splices.sort((a, b) => b.start - a.start);
    let transformedBody = jsNode.rawCode;
    for (const sp of splices) {
      transformedBody = `${transformedBody.slice(0, sp.start)}${sp.code}${transformedBody.slice(sp.end)}`;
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

    const docImportLine =
      importedDocSyms.length > 0 ? `  const { ${importedDocSyms.join(', ')} } = __docScope.symbols;\n` : '';
    const blockImportLine =
      priorBlockSyms.length > 0 ? `  const { ${priorBlockSyms.join(', ')} } = __scope.symbols;\n` : '';
    const exportLine =
      jsNode.declarations.length > 0
        ? `\n  __scope.exportSymbols({ ${Array.from(declaredSet).join(', ')} });`
        : '';

    const fullCode = [
      `(function __iui_scope_logic(__rt, __docScope, __scope) {`,
      `  "use strict";`,
      `  const { batch, catalog } = __rt;`,
      docImportLine + blockImportLine + `  ${transformedBody}${exportLine}`,
      `})`,
    ].join('\n');

    const syntaxOk = verifyPureEs2022Syntax(fullCode);
    const requiredFragments = [
      ...analyzer.docLogicFragmentIds,
      ...(blockScope ? blockScope.logicFragmentIds : []),
    ];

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
      requiredFragmentIds: Array.from(new Set(requiredFragments)),
      code: fullCode,
      codeHash: computeDeterministicHash(fullCode),
      syntaxVerifiedEs2022: syntaxOk,
      sourceSpan: jsNode.sourceSpan,
    };

    this.fragments.set(fragmentId, fragment);
    if (scopeId === 'doc') {
      analyzer.docLogicFragmentIds.push(fragmentId);
    } else if (blockScope) {
      blockScope.logicFragmentIds.push(fragmentId);
    }
    newMappings.push({ targetId: fragmentId, targetKind: 'fragment', sourceSpan: jsNode.sourceSpan });
    this.sourceMappings.push(...newMappings);

    const codeBytes = Buffer.byteLength(fullCode, 'utf8');
    this.totalCodegenBytes += codeBytes;
    this.totalCodegenMs += performance.now() - t0;

    return {
      fragments: [fragment],
      stateDeclarations: newStates,
      derivedDeclarations: newDerived,
      eventDescriptors: [],
      componentInstructions: [],
      resources: newResources,
      dependencies: newDeps,
      runtimeValidations: [],
      sourceMappings: newMappings,
      codegenBytes: codeBytes,
    };
  }

  /**
   * Compiles an ELIGIBLE JSX expression or event handler into a pure ES2022 ProgramFragment.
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
  }): { fragment: ProgramFragment; dependencies: readonly ProgramDependency[]; codegenBytes: number } {
    const t0 = performance.now();
    const lowered = lowerEstreeExpressionToEs2022(
      opts.estree,
      `(${opts.rawExpr})`,
      0,
      this.registry,
      opts.parentScopePath,
    );

    const blockSyms: string[] = [];
    const docSyms: string[] = [];
    const deps: ProgramDependency[] = [];

    for (const ref of opts.referencedIdentifiers) {
      if (SAFE_BUILTINS.has(ref)) continue;
      if (opts.blockScope.symbols.has(ref)) {
        blockSyms.push(ref);
      } else if (opts.analyzer.documentSymbols.has(ref)) {
        docSyms.push(ref);
      }
      const depTarget = this.resolveDependencyId(ref, opts.blockScope, opts.analyzer);
      if (depTarget) {
        const edge: ProgramDependency = {
          fromId: opts.fragmentId,
          toId: depTarget.targetId,
          kind: depTarget.kind,
        };
        this.dependencies.push(edge);
        deps.push(edge);
      }
    }

    const docLine = docSyms.length > 0 ? `  const { ${docSyms.join(', ')} } = __docScope.symbols;\n` : '';
    const blkLine = blockSyms.length > 0 ? `  const { ${blockSyms.join(', ')} } = __blockScope.symbols;\n` : '';
    const isEvent = opts.context === 'EVENT_HANDLER';
    const returnBody = isEvent
      ? `  return __rt.createEventTransaction(${JSON.stringify(opts.deliveryMode ?? 'discrete_barrier')}, (${lowered}));`
      : `  return __rt.withReadOnlyBarrier(${JSON.stringify(opts.context)}, () => (${lowered}));`;

    const fullCode = [
      `(function __iui_unit(__rt, __docScope, __blockScope) {`,
      `  "use strict";`,
      `  const { batch, catalog } = __rt;`,
      docLine + blkLine + returnBody,
      `})`,
    ].join('\n');

    const syntaxOk = verifyPureEs2022Syntax(fullCode);
    const reqFrags = Array.from(
      new Set([...opts.analyzer.docLogicFragmentIds, ...opts.blockScope.logicFragmentIds]),
    );

    const fragment: ProgramFragment = {
      fragmentId: opts.fragmentId,
      fragmentVersion: 1,
      kind: isEvent
        ? 'event_handler'
        : opts.context === 'PURE_PROP'
          ? 'prop_expression'
          : 'render_expression',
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
      syntaxVerifiedEs2022: syntaxOk,
      sourceSpan: opts.sourceSpan,
    };

    this.fragments.set(opts.fragmentId, fragment);
    this.sourceMappings.push({
      targetId: opts.fragmentId,
      targetKind: 'fragment',
      sourceSpan: opts.sourceSpan,
    });

    const codeBytes = Buffer.byteLength(fullCode, 'utf8');
    this.totalCodegenBytes += codeBytes;
    this.totalCodegenMs += performance.now() - t0;

    return { fragment, dependencies: deps, codegenBytes: codeBytes };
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
  }): GeneratedBlockProgramDelta {
    const t0 = performance.now();
    const { node, parentNodeId, ordinalIndex, contract, blockScope, analyzer, exprEstreeByNodeId } = opts;
    const nodeId = node.identity.nodeId;
    const blockId = node.identity.blockId;
    const scopeId = node.scope.scopeId;

    const newFragments: ProgramFragment[] = [];
    const newEvents: EventFunctionDescriptor[] = [];
    const newDeps: ProgramDependency[] = [];
    const newValidations: RuntimePropValidationRequirement[] = [];
    const newMappings: SourceMapping[] = [];
    const updatedResources: ResourceDescriptor[] = [];
    let bytes = 0;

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
        props: [],
        events: [],
        childNodeIds: [],
        syntheticAutoClosed: Boolean(node.syntheticAutoClosed),
        completionStatus: node.completionStatus,
        executionEligibility: 'NOT_APPLICABLE',
        sourceSpan: node.sourceSpan,
      };
      this.componentInstructions.set(nodeId, inst);
      this.totalCodegenMs += performance.now() - t0;
      return {
        ...this.emptyDelta(),
        componentInstructions: [inst],
      };
    }

    if (node.type === 'Text') {
      const inst: ComponentInstruction = {
        nodeId,
        blockId,
        scopeId,
        parentNodeId,
        ordinalIndex,
        instructionKind: 'text',
        componentType: null,
        localKey: null,
        props: [],
        events: [],
        childNodeIds: [],
        syntheticAutoClosed: false,
        completionStatus: node.completionStatus,
        executionEligibility: 'NOT_APPLICABLE',
        sourceSpan: node.sourceSpan,
      };
      this.componentInstructions.set(nodeId, inst);
      this.totalCodegenMs += performance.now() - t0;
      return {
        ...this.emptyDelta(),
        componentInstructions: [inst],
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
        props: [],
        events: [],
        childNodeIds: [],
        syntheticAutoClosed: false,
        completionStatus: node.completionStatus,
        executionEligibility: 'BLOCKED_INVALID',
        sourceSpan: node.sourceSpan,
      };
      this.componentInstructions.set(nodeId, inst);
      this.totalCodegenMs += performance.now() - t0;
      return {
        ...this.emptyDelta(),
        componentInstructions: [inst],
      };
    }

    if (node.type === 'JSXFragment') {
      const inst: ComponentInstruction = {
        nodeId,
        blockId,
        scopeId,
        parentNodeId,
        ordinalIndex,
        instructionKind: 'fragment',
        componentType: 'Fragment',
        localKey: null,
        props: [],
        events: [],
        childNodeIds: node.children
          .filter((c) => c.type !== 'PendingNode')
          .map((c) => c.identity.nodeId),
        syntheticAutoClosed: node.syntheticAutoClosed,
        completionStatus: node.completionStatus,
        executionEligibility: node.executionEligibility,
        sourceSpan: node.sourceSpan,
      };
      this.componentInstructions.set(nodeId, inst);
      this.totalCodegenMs += performance.now() - t0;
      return {
        ...this.emptyDelta(),
        componentInstructions: [inst],
      };
    }

    // JSXElement
    const propBindings: ComponentPropBinding[] = [];
    const eventRefs: ComponentEventRef[] = [];

    if (blockScope && node.completionStatus !== 'REJECTED') {
      for (const a of node.attributes) {
        if (a.name === 'key' || a.completionStatus !== 'COMMITTED') continue;
        const propDef = contract?.propsByName.get(a.name) ?? null;

        if (a.valueKind === 'string' || a.valueKind === 'boolean_shorthand') {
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
          // Direct state signal binding: `bind={budget}`
          if (propDef?.valueType === 'state_signal') {
            const sym = analyzer.lookupSymbol(trimmedIdent, [], blockScope);
            if (sym && sym.info.kind === 'state') {
              const sId = sym.info.declarationId ?? buildStateDeclarationId(sym.info.scopeId, trimmedIdent);
              propBindings.push({
                kind: 'state_bind',
                propName: a.name,
                stateDeclarationId: sId,
                symbolName: trimmedIdent,
                bindValueType: contract?.stateBinding.bindValueType ?? null,
                staticTypeStatus: a.staticTypeStatus ?? 'STATIC_VALID',
              });
              const edge: ProgramDependency = { fromId: nodeId, toId: sId, kind: 'binds_state' };
              this.dependencies.push(edge);
              newDeps.push(edge);
              continue;
            }
          }

          // Direct resource handle binding: `resource={img}` / `skuRef={sku}` / `proposalRef={snap}`
          if (propDef?.valueType === 'resource_handle') {
            const sym = analyzer.lookupSymbol(trimmedIdent, [], blockScope);
            if (sym && sym.info.kind === 'resource') {
              const rId = sym.info.declarationId ?? buildResourceDeclarationId(sym.info.scopeId, trimmedIdent);
              propBindings.push({
                kind: 'resource_bind',
                propName: a.name,
                resourceId: rId,
                symbolName: trimmedIdent,
                staticTypeStatus: a.staticTypeStatus ?? 'STATIC_VALID',
              });
              const existingRes = this.resources.get(rId);
              if (existingRes && !existingRes.targetComponentNodeIds.includes(nodeId)) {
                const updated: ResourceDescriptor = {
                  ...existingRes,
                  targetComponentNodeIds: [...existingRes.targetComponentNodeIds, nodeId],
                };
                this.resources.set(rId, updated);
                updatedResources.push(updated);
              }
              const edge: ProgramDependency = { fromId: nodeId, toId: rId, kind: 'reads_resource' };
              this.dependencies.push(edge);
              newDeps.push(edge);
              continue;
            }
          }

          // General expression thunk
          const fragId = `frag::${a.expression.identity.nodeId}`;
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
              });
              newFragments.push(built.fragment);
              newDeps.push(...built.dependencies);
              bytes += built.codegenBytes;
            }
          }
          propBindings.push({
            kind: 'expression_thunk',
            propName: a.name,
            fragmentId: fragId,
            containsJsx: a.expression.containsJsx,
            staticTypeStatus: a.staticTypeStatus ?? 'RUNTIME_VALIDATION_REQUIRED',
          });

          if (a.staticTypeStatus === 'RUNTIME_VALIDATION_REQUIRED' && propDef) {
            const rvKey = `${nodeId}::${a.name}`;
            if (!this.runtimeValidations.some((r) => `${r.nodeId}::${r.propName}` === rvKey)) {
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
              newValidations.push(rv);
            }
          }
        }
      }

      for (const ev of node.events) {
        if (ev.completionStatus !== 'COMMITTED' || ev.executionEligibility !== 'ELIGIBLE') continue;
        if (ev.handlerKind !== 'arrow_function' && ev.handlerKind !== 'function_reference') continue;
        const evContract = contract?.eventsByName.get(ev.eventName);
        const deliveryMode: EventDeliveryMode = evContract?.deliveryMode ?? 'discrete_barrier';
        const payloadType = evContract?.payloadType ?? 'unknown';
        const eventId = ev.identity.nodeId;
        const fragId = `frag::${ev.expression.identity.nodeId}`;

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
            });
            newFragments.push(built.fragment);
            newDeps.push(...built.dependencies);
            bytes += built.codegenBytes;
          }
        }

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
          newEvents.push(evDesc);
          const sm: SourceMapping = { targetId: eventId, targetKind: 'event', sourceSpan: ev.sourceSpan };
          this.sourceMappings.push(sm);
          newMappings.push(sm);
        }

        eventRefs.push({
          eventName: ev.eventName,
          eventId,
          fragmentId: fragId,
          deliveryMode,
        });
      }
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
      props: propBindings,
      events: eventRefs,
      childNodeIds: node.children
        .filter((c) => c.type !== 'PendingNode')
        .map((c) => c.identity.nodeId),
      syntheticAutoClosed: node.syntheticAutoClosed,
      completionStatus: node.completionStatus,
      executionEligibility: node.executionEligibility,
      sourceSpan: node.sourceSpan,
    };
    const isFirstSeen = !this.componentInstructions.has(nodeId);
    this.componentInstructions.set(nodeId, inst);
    if (isFirstSeen) {
      const sm: SourceMapping = { targetId: nodeId, targetKind: 'component', sourceSpan: node.sourceSpan };
      this.sourceMappings.push(sm);
      newMappings.push(sm);
    }

    this.totalCodegenMs += performance.now() - t0;
    return {
      fragments: newFragments,
      stateDeclarations: [],
      derivedDeclarations: [],
      eventDescriptors: newEvents,
      componentInstructions: [inst],
      resources: updatedResources,
      dependencies: newDeps,
      runtimeValidations: newValidations,
      sourceMappings: newMappings,
      codegenBytes: bytes,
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
      });
      newFrags.push(built.fragment);
      newDeps.push(...built.dependencies);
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
          const sm: SourceMapping = { targetId: evId, targetKind: 'event', sourceSpan: ev.sourceSpan };
          this.sourceMappings.push(sm);
          newMappings.push(sm);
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
      props: [],
      events: [],
      childNodeIds: [],
      syntheticAutoClosed: false,
      completionStatus: 'COMMITTED',
      executionEligibility: 'ELIGIBLE',
      sourceSpan: opts.sourceSpan,
    };
    this.componentInstructions.set(opts.exprNodeId, inst);

    return {
      fragments: newFrags,
      stateDeclarations: [],
      derivedDeclarations: [],
      eventDescriptors: newEvents,
      componentInstructions: [inst],
      resources: [],
      dependencies: newDeps,
      runtimeValidations: [],
      sourceMappings: newMappings,
      codegenBytes: bytes,
    };
  }

  exportManifest(
    revision: number,
    topLevelNodeIds: readonly string[],
    analyzer: IncrementalSemanticAnalyzer,
  ): ProgramManifest {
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
      fragments: Array.from(this.fragments.values()),
      stateDeclarations: Array.from(this.stateDecls.values()),
      derivedDeclarations: Array.from(this.derivedDecls.values()),
      eventHandlers: Array.from(this.eventDescs.values()),
      resources: Array.from(this.resources.values()),
      componentInstructions: Array.from(this.componentInstructions.values()),
      dependencies: [...this.dependencies],
      runtimeValidations: [...this.runtimeValidations],
      sourceMappings: [...this.sourceMappings],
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
      fragments: [],
      stateDeclarations: [],
      derivedDeclarations: [],
      eventDescriptors: [],
      componentInstructions: [],
      resources: [],
      dependencies: [],
      runtimeValidations: [],
      sourceMappings: [],
      codegenBytes: 0,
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
    this.runtimeValidations.length = 0;
    this.sourceMappings.length = 0;
  }
}
