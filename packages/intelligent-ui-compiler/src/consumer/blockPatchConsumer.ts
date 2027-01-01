/**
 * Platform-Agnostic Non-Executing BlockPatchEnvelope Replay Consumer (`BlockPatchConsumer`).
 *
 * Strict Architectural Boundaries (Phase 02 Section 15 & Section 16):
 * - ZERO raw model response parsing (does NOT import lexer, UTF-8 decoder, semantic analyzer, or Acorn).
 * - ZERO server compiler calls (`exportAstSnapshot` is never referenced or invoked).
 * - ZERO JavaScript execution (`eval`, `new Function`, `vm` strictly absent).
 * - Reconstructs full normative `DocumentNode` and `ProgramManifest` SOLELY from `BlockPatchEnvelope` streams.
 * - Preserves live in-place node object references across `INSERT_NODE -> APPEND_TEXT / UPDATE_ATTRIBUTES -> CONFIRM_CLOSE`
 *   so client-attached state markers (`attachClientStateMarker`) survive real tag closure and subsequent blocks intact.
 */

import {
  compareBySpanAndIdCanonical,
  compareComponentInstructionsCanonical,
  compareProgramDependenciesCanonical,
  compareSourceMappingsCanonical,
} from '../codegen/programGenerator.js';
import {
  isolateKeyOf,
  isSameStateIdentity,
  type StateIdentity,
} from '../identity/stateIdentity.js';
import { computeEnvelopeHash } from '../patch/patchEmitter.js';
import type {
  AttributeNode,
  CompletionStatus,
  DerivedDeclarationNode,
  Diagnostic,
  DocumentNode,
  ErrorNode,
  EventBindingNode,
  ExecutionEligibility,
  ExpressionNode,
  JSXChildNode,
  JSXElementNode,
  JSXFragmentNode,
  JavaScriptBlockNode,
  LexicalBoundaryState,
  LineEndingStyle,
  MarkdownNode,
  PendingNode,
  PendingNodeKind,
  PendingTailKind,
  ResourcePrefetchEntry,
  ResourceReferenceNode,
  SourceSpan,
  StateDeclarationNode,
  StreamTermination,
  TopLevelNode,
} from '../types/ast.js';
import {
  PATCH_PROTOCOL_VERSION,
  type BlockPatchEnvelope,
  type PatchNodePayload,
} from '../types/patch.js';
import {
  PROGRAM_MANIFEST_VERSION,
  type ComponentInstruction,
  type DerivedDeclarationDescriptor,
  type EventFunctionDescriptor,
  type ProgramDependency,
  type ProgramFragment,
  type ProgramManifest,
  type ResourceDescriptor,
  type RuntimePropValidationRequirement,
  type SourceMapping,
  type StateDeclarationDescriptor,
} from '../types/program.js';

export type PatchConsumerErrorCode =
  | 'PATCH_INCOMPATIBLE_VERSION'
  | 'PATCH_CROSS_SESSION_VIOLATION'
  | 'PATCH_CROSS_MESSAGE_VIOLATION'
  | 'PATCH_INTEGRITY_HASH_MISMATCH'
  | 'PATCH_SEQUENCE_GAP'
  | 'PATCH_REVISION_CONFLICT'
  | 'PATCH_AFTER_TERMINATION'
  | 'PATCH_MISSING_TARGET_NODE'
  | 'PATCH_DUPLICATE_STATE_INIT'
  | 'PATCH_DUPLICATE_RESOURCE_PREFETCH'
  | 'PATCH_UNKNOWN_RESOURCE_BINDING'
  | 'PATCH_RESOURCE_VERSION_OR_IDENTITY_MISMATCH';

export class PatchConsumerError extends Error {
  readonly code: PatchConsumerErrorCode;

  constructor(code: PatchConsumerErrorCode, message: string) {
    super(message);
    this.name = 'PatchConsumerError';
    this.code = code;
  }
}

export interface PatchApplyResult {
  readonly status: 'APPLIED' | 'DUPLICATE_IGNORED';
  readonly sequence: number;
  readonly revision: number;
  readonly appliedOperations: number;
}

export interface BlockPatchConsumerOptions {
  readonly expectedSessionId?: string;
  readonly expectedMessageId?: string;
  readonly expectedStateIdentity?: StateIdentity;
}

interface ConsumerNodeRecord {
  slotKey: string;
  nodeId: string;
  nodeType: PatchNodePayload['nodeType'];
  parentNodeId: string | null;
  index: number;
  blockId: string | null;
  scopeKind: 'document' | 'block' | 'jsx_local' | 'function_local';
  scopeId: string;
  parentScopeId: string | null;
  parentScopePath: string;
  localKey: string | null;
  componentName: string | null;
  selfClosing: boolean;
  synthetic: boolean;
  syntheticAutoClosed: boolean;
  isOpenStreamingContainer: boolean;
  completionStatus: CompletionStatus;
  executionEligibility: ExecutionEligibility;
  sourceSpan: SourceSpan;
  textBuffer: string;
  containsFencedCode: boolean;
  containsInlineCode: boolean;
  escapedRawHtmlCount: number;
  jsBlockMeta?: PatchNodePayload['jsBlockMeta'];
  expressionMeta?: PatchNodePayload['expressionMeta'];
  attributes: AttributeNode[];
  events: EventBindingNode[];
  errorMeta?: PatchNodePayload['errorMeta'];
  pendingMeta?: {
    pendingKind: PendingNodeKind;
    lexicalBoundaryState?: LexicalBoundaryState;
  };
  childIds: string[];
  diagnosticIds: number[];
}

function remapIds(ids: readonly number[], idToIndex: ReadonlyMap<number, number>): number[] {
  const out: number[] = [];
  for (const id of ids) {
    const idx = idToIndex.get(id);
    if (idx !== undefined) out.push(idx);
  }
  return out;
}

function remapExpr(expr: ExpressionNode, idToIndex: ReadonlyMap<number, number>): ExpressionNode {
  return {
    ...expr,
    diagnosticRefs: remapIds(expr.diagnosticRefs, idToIndex),
    ...(expr.nestedJsxElements
      ? {
          nestedJsxElements: expr.nestedJsxElements.map((el) => remapNestedJsx(el, idToIndex)),
        }
      : {}),
  };
}

function remapNestedJsx(el: JSXElementNode, idToIndex: ReadonlyMap<number, number>): JSXElementNode {
  return {
    ...el,
    diagnosticRefs: remapIds(el.diagnosticRefs, idToIndex),
    attributes: el.attributes.map((a) => ({
      ...a,
      diagnosticRefs: remapIds(a.diagnosticRefs, idToIndex),
      ...(a.expression ? { expression: remapExpr(a.expression, idToIndex) } : {}),
    })),
    events: el.events.map((e) => ({
      ...e,
      diagnosticRefs: remapIds(e.diagnosticRefs, idToIndex),
      expression: remapExpr(e.expression, idToIndex),
    })),
    children: el.children.map((ch): JSXChildNode => {
      if (ch.type === 'JSXElement') return remapNestedJsx(ch, idToIndex);
      if (ch.type === 'JSXFragment') {
        return {
          ...ch,
          diagnosticRefs: remapIds(ch.diagnosticRefs, idToIndex),
        };
      }
      if (ch.type === 'Expression') return remapExpr(ch, idToIndex);
      return { ...ch, diagnosticRefs: remapIds(ch.diagnosticRefs, idToIndex) };
    }),
  };
}

export class BlockPatchConsumer {
  private lockedSessionId: string | null;
  private lockedMessageId: string | null;
  private lockedStateIdentity: StateIdentity | null;

  private lastSequence = 0;
  private currentRevision = 0;
  private isTerminated = false;
  private rejectAllChildrenFlag = false;

  private readonly appliedHashesBySeq = new Map<number, string>();
  private readonly nodesById = new Map<string, ConsumerNodeRecord>();
  private readonly latestSlotByNodeId = new Map<string, string>();
  private dupSlotCounter = 0;
  private topLevelIds: string[] = [];

  // Diagnostics tracking
  private readonly activeDiagnosticsById = new Map<number, Diagnostic>();

  // Client state preservation verification hooks (non-executing markers attached to live node objects!)
  private readonly clientStateMarkers = new WeakMap<ConsumerNodeRecord, unknown>();
  private readonly nodeCreationCountById = new Map<string, number>();
  private readonly nodeDeletionCountById = new Map<string, number>();

  // Program state
  private readonly fragmentsById = new Map<string, ProgramFragment>();
  private readonly stateDeclsById = new Map<string, StateDeclarationDescriptor>();
  private readonly stateInitCountById = new Map<string, number>();
  private readonly derivedDeclsById = new Map<string, DerivedDeclarationDescriptor>();
  private readonly eventsById = new Map<string, EventFunctionDescriptor>();
  private readonly instructionsByNodeId = new Map<string, ComponentInstruction>();
  private readonly dependencies: ProgramDependency[] = [];
  private readonly dependencyKeys = new Set<string>();
  private readonly runtimeValidations: RuntimePropValidationRequirement[] = [];
  private readonly sourceMappingsByKey = new Map<string, SourceMapping>();
  private readonly resourcesById = new Map<string, ResourceDescriptor>();
  private readonly resourcePrefetchPlan: ResourcePrefetchEntry[] = [];

  // Document-level boundary & metadata updated exclusively via structured patch operations
  private totalBytes = 0;
  private hasBom = false;
  private lineEndingStyle: LineEndingStyle = 'none';
  private streamTermination: StreamTermination = 'STREAMING';
  private documentSpan: SourceSpan = {
    startByte: 0,
    endByte: 0,
    startLine: 1,
    startColumn: 1,
    endLine: 1,
    endColumn: 1,
  };
  private documentCompletionStatus: CompletionStatus = 'PENDING';
  private documentExecutionEligibility: ExecutionEligibility = 'NOT_APPLICABLE';
  private readonly declaredDocumentSymbols: string[] = [];
  private committedByteOffset = 0;
  private pendingTailStartByte = 0;
  private pendingTailKind: PendingTailKind = 'NONE';

  constructor(options: BlockPatchConsumerOptions = {}) {
    this.lockedSessionId = options.expectedSessionId ?? null;
    this.lockedMessageId = options.expectedMessageId ?? null;
    this.lockedStateIdentity = options.expectedStateIdentity ?? null;
  }

  get revision(): number {
    return this.currentRevision;
  }

  get sequence(): number {
    return this.lastSequence;
  }

  get terminated(): boolean {
    return this.isTerminated;
  }

  applyEnvelope(envelope: BlockPatchEnvelope): PatchApplyResult {
    // 1. Strict version check
    if (
      envelope.protocolVersion !== PATCH_PROTOCOL_VERSION ||
      envelope.languageVersion !== '1.0.0' ||
      envelope.protocolIdentifier !== 'iui-lang/1.0'
    ) {
      throw new PatchConsumerError(
        'PATCH_INCOMPATIBLE_VERSION',
        `Unsupported patch envelope protocol="${String(envelope.protocolVersion)}" lang="${String(envelope.languageVersion)}"`,
      );
    }

    // 2. Session & Message 5-tuple identity isolation
    if (this.lockedSessionId === null) {
      this.lockedSessionId = envelope.sessionId;
    } else if (envelope.sessionId !== this.lockedSessionId) {
      throw new PatchConsumerError(
        'PATCH_CROSS_SESSION_VIOLATION',
        `Cross-session patch rejected: consumer bound to "${this.lockedSessionId}", received "${envelope.sessionId}"`,
      );
    }

    if (this.lockedMessageId === null) {
      this.lockedMessageId = envelope.messageId;
    } else if (envelope.messageId !== this.lockedMessageId) {
      throw new PatchConsumerError(
        'PATCH_CROSS_MESSAGE_VIOLATION',
        `Cross-message patch rejected: consumer bound to "${this.lockedMessageId}", received "${envelope.messageId}"`,
      );
    }

    if (this.lockedStateIdentity === null) {
      this.lockedStateIdentity = envelope.stateIdentity;
    } else if (!isSameStateIdentity(this.lockedStateIdentity, envelope.stateIdentity)) {
      throw new PatchConsumerError(
        'PATCH_CROSS_MESSAGE_VIOLATION',
        `StateIdentity 5-tuple mismatch: expected "${isolateKeyOf(this.lockedStateIdentity)}", received "${isolateKeyOf(envelope.stateIdentity)}"`,
      );
    }

    // 3. Envelope deterministic hash verification
    const expectedHash = computeEnvelopeHash(envelope);
    if (expectedHash !== envelope.envelopeHash) {
      throw new PatchConsumerError(
        'PATCH_INTEGRITY_HASH_MISMATCH',
        `Envelope hash mismatch at seq=${envelope.sequence}: expected ${expectedHash}, received ${envelope.envelopeHash}`,
      );
    }

    // 4. Duplicate idempotency vs conflicting replay
    if (envelope.sequence <= this.lastSequence) {
      const priorHash = this.appliedHashesBySeq.get(envelope.sequence);
      if (priorHash === envelope.envelopeHash && envelope.revision <= this.currentRevision) {
        return {
          status: 'DUPLICATE_IGNORED',
          sequence: envelope.sequence,
          revision: this.currentRevision,
          appliedOperations: 0,
        };
      }
      throw new PatchConsumerError(
        'PATCH_REVISION_CONFLICT',
        `Conflicting envelope at already-applied sequence ${envelope.sequence}`,
      );
    }

    if (this.isTerminated) {
      throw new PatchConsumerError(
        'PATCH_AFTER_TERMINATION',
        `Cannot apply sequence ${envelope.sequence} after terminal stream envelope`,
      );
    }

    // 5. Strict monotonic sequence & causal baseRevision -> revision chaining
    if (envelope.sequence !== this.lastSequence + 1) {
      throw new PatchConsumerError(
        'PATCH_SEQUENCE_GAP',
        `Missing patch sequence: expected ${this.lastSequence + 1}, received ${envelope.sequence}`,
      );
    }
    if (
      envelope.baseRevision !== this.currentRevision ||
      envelope.revision !== this.currentRevision + 1
    ) {
      throw new PatchConsumerError(
        'PATCH_REVISION_CONFLICT',
        `Revision chain mismatch at seq=${envelope.sequence}: expected baseRevision=${this.currentRevision}->${this.currentRevision + 1}, got ${envelope.baseRevision}->${envelope.revision}`,
      );
    }

    // 6. Apply structured operations in order
    for (const op of envelope.operations) {
      this.applyOperation(op);
    }

    // 7. Apply diagnosticsDelta
    for (const retiredId of envelope.diagnosticsDelta.retiredIds) {
      this.activeDiagnosticsById.delete(retiredId);
    }
    for (const item of envelope.diagnosticsDelta.added) {
      this.activeDiagnosticsById.set(item.id, { ...item.diagnostic });
    }
    for (const binding of envelope.diagnosticsDelta.nodeBindings) {
      const slotKey = this.latestSlotByNodeId.get(binding.nodeId) ?? binding.nodeId;
      const target = this.nodesById.get(slotKey);
      if (target) {
        target.diagnosticIds = [...binding.diagnosticIds];
      }
    }

    // 8. Apply programDelta (enforcing single-init-intent invariant on StateDeclarations!)
    for (const retiredFragId of envelope.programDelta.retireFragmentIds) {
      this.fragmentsById.delete(retiredFragId);
      this.sourceMappingsByKey.delete(`fragment::${retiredFragId}`);
    }
    for (const frag of envelope.programDelta.commitFragments) {
      this.fragmentsById.set(frag.fragmentId, frag);
    }
    for (const st of envelope.programDelta.stateDeclarations) {
      if (this.stateDeclsById.has(st.stateDeclarationId)) {
        throw new PatchConsumerError(
          'PATCH_DUPLICATE_STATE_INIT',
          `Duplicate state initialization intent detected for "${st.stateDeclarationId}" — violates user-state preservation invariant`,
        );
      }
      this.stateDeclsById.set(st.stateDeclarationId, st);
      this.stateInitCountById.set(
        st.stateDeclarationId,
        (this.stateInitCountById.get(st.stateDeclarationId) ?? 0) + 1,
      );
    }
    for (const dv of envelope.programDelta.derivedDeclarations) {
      this.derivedDeclsById.set(dv.derivedDeclarationId, dv);
    }
    for (const ev of envelope.programDelta.eventDescriptors) {
      this.eventsById.set(ev.eventId, ev);
    }
    for (const inst of envelope.programDelta.componentInstructions) {
      this.instructionsByNodeId.set(inst.nodeId, inst);
    }
    for (const dep of envelope.programDelta.dependencies) {
      const dk = `${dep.fromId}::${dep.toId}::${dep.kind}`;
      if (!this.dependencyKeys.has(dk)) {
        this.dependencyKeys.add(dk);
        this.dependencies.push(dep);
      }
    }
    for (const rv of envelope.programDelta.runtimeValidations) {
      this.runtimeValidations.push(rv);
    }
    for (const sm of envelope.programDelta.sourceMappings) {
      const sk = `${sm.targetKind}::${sm.targetId}`;
      const prev = this.sourceMappingsByKey.get(sk);
      this.sourceMappingsByKey.set(
        sk,
        sm.openingTagSpan === undefined && prev?.openingTagSpan !== undefined
          ? {
              targetId: sm.targetId,
              targetKind: sm.targetKind,
              sourceSpan: sm.sourceSpan,
              openingTagSpan: prev.openingTagSpan,
            }
          : sm,
      );
    }

    // 9. Apply resourcePrefetchDelta (enforcing non-duplicate prefetch registration)
    for (const rp of envelope.resourcePrefetchDelta) {
      if (this.resourcesById.has(rp.resourceId)) {
        throw new PatchConsumerError(
          'PATCH_DUPLICATE_RESOURCE_PREFETCH',
          `Duplicate resourcePrefetchDelta emitted for resourceId "${rp.resourceId}"`,
        );
      }
      this.resourcesById.set(rp.resourceId, {
        resourceId: rp.resourceId,
        declarationId: rp.declarationId,
        nodeId: rp.nodeId,
        messageId: rp.messageId,
        blockId: rp.blockId,
        scopeId: rp.scopeId ?? rp.blockId,
        name: rp.name ?? rp.declarationId.split('::').pop() ?? rp.resourceId,
        kind: rp.kind,
        normalizedParameters: rp.normalizedParameters,
        authoritative: rp.authoritative,
        readOnly: true,
        targetComponentNodeIds: rp.targetComponentNodeIds ? [...rp.targetComponentNodeIds] : [],
        readyForPrefetch: rp.readyForPrefetch,
        revision: rp.revision,
        sourceSpan: rp.sourceSpan ? { ...rp.sourceSpan } : { ...this.documentSpan },
      });
      this.resourcePrefetchPlan.push({
        declarationId: rp.declarationId,
        resourceKind: rp.kind,
        params: rp.normalizedParameters,
        blockId: rp.blockId,
        readyForPrefetch: rp.readyForPrefetch,
      });
    }

    // 9b. Apply incremental resource target bindings (zero duplicate prefetch!)
    if (envelope.programDelta.resourceBindings) {
      for (const rb of envelope.programDelta.resourceBindings) {
        if (rb.messageId !== this.lockedMessageId) {
          throw new PatchConsumerError(
            'PATCH_CROSS_MESSAGE_VIOLATION',
            `Resource binding messageId "${rb.messageId}" does not match locked message "${this.lockedMessageId}"`,
          );
        }
        const existingRes = this.resourcesById.get(rb.resourceId);
        if (!existingRes) {
          throw new PatchConsumerError(
            'PATCH_UNKNOWN_RESOURCE_BINDING',
            `Resource binding references undeclared resourceId "${rb.resourceId}"`,
          );
        }
        if (
          existingRes.declarationId !== rb.declarationId ||
          existingRes.scopeId !== rb.scopeId ||
          existingRes.revision !== rb.resourceRevision
        ) {
          throw new PatchConsumerError(
            'PATCH_RESOURCE_VERSION_OR_IDENTITY_MISMATCH',
            `Resource binding identity/revision mismatch for "${rb.resourceId}": expected (${existingRes.declarationId}, scope=${existingRes.scopeId}, rev=${existingRes.revision}), got (${rb.declarationId}, scope=${rb.scopeId}, rev=${rb.resourceRevision})`,
          );
        }
        if (rb.op === 'BIND_RESOURCE_TARGET') {
          if (!existingRes.targetComponentNodeIds.includes(rb.targetComponentNodeId)) {
            this.resourcesById.set(rb.resourceId, {
              ...existingRes,
              targetComponentNodeIds: [
                ...existingRes.targetComponentNodeIds,
                rb.targetComponentNodeId,
              ],
            });
          }
        } else if (rb.op === 'UNBIND_RESOURCE_TARGET') {
          if (existingRes.targetComponentNodeIds.includes(rb.targetComponentNodeId)) {
            this.resourcesById.set(rb.resourceId, {
              ...existingRes,
              targetComponentNodeIds: existingRes.targetComponentNodeIds.filter(
                (id) => id !== rb.targetComponentNodeId,
              ),
            });
          }
        }
      }
    }

    // 10. Advance monotonic cursors & termination state
    this.lastSequence = envelope.sequence;
    this.currentRevision = envelope.revision;
    this.appliedHashesBySeq.set(envelope.sequence, envelope.envelopeHash);
    this.streamTermination = envelope.termination.state;
    if (envelope.termination.isFinal) {
      this.isTerminated = true;
    }

    return {
      status: 'APPLIED',
      sequence: envelope.sequence,
      revision: envelope.revision,
      appliedOperations: envelope.operations.length,
    };
  }

  private applyOperation(op: BlockPatchEnvelope['operations'][number]): void {
    switch (op.op) {
      case 'INSERT_NODE': {
        const p = op.node;
        const isOpenJsxContainer =
          (p.nodeType === 'JSXElement' || p.nodeType === 'JSXFragment') &&
          Boolean(p.syntheticAutoClosed);
        let slotKey = p.nodeId;
        if (this.nodesById.has(slotKey)) {
          this.dupSlotCounter += 1;
          slotKey = `${p.nodeId}#dup:${this.dupSlotCounter}`;
        }
        const rec: ConsumerNodeRecord = {
          slotKey,
          nodeId: p.nodeId,
          nodeType: p.nodeType,
          parentNodeId: p.parentNodeId,
          index: p.index,
          blockId: p.blockId,
          scopeKind: p.scopeKind,
          scopeId: p.scopeId,
          parentScopeId: p.parentScopeId,
          parentScopePath: p.parentScopePath,
          localKey: p.localKey,
          componentName: p.componentName,
          selfClosing: Boolean(p.selfClosing),
          synthetic: p.synthetic,
          syntheticAutoClosed: Boolean(p.syntheticAutoClosed),
          isOpenStreamingContainer: isOpenJsxContainer,
          completionStatus: p.completionStatus,
          executionEligibility: p.executionEligibility,
          sourceSpan: { ...p.sourceSpan },
          textBuffer: p.initialText ?? p.jsBlockMeta?.rawCode ?? '',
          containsFencedCode: Boolean(p.containsFencedCode),
          containsInlineCode: Boolean(p.containsInlineCode),
          escapedRawHtmlCount: p.escapedRawHtmlCount ?? 0,
          jsBlockMeta: p.jsBlockMeta,
          expressionMeta: p.expressionMeta,
          attributes: p.attributes ? [...p.attributes] : [],
          events: p.events ? [...p.events] : [],
          errorMeta: p.errorMeta,
          pendingMeta: p.pendingMeta ? { ...p.pendingMeta } : undefined,
          childIds: [],
          diagnosticIds: [],
        };

        this.nodesById.set(slotKey, rec);
        this.latestSlotByNodeId.set(p.nodeId, slotKey);
        this.nodeCreationCountById.set(
          p.nodeId,
          (this.nodeCreationCountById.get(p.nodeId) ?? 0) + 1,
        );

        if (p.parentNodeId === null) {
          if (!this.topLevelIds.includes(slotKey)) {
            this.topLevelIds.push(slotKey);
          }
        } else {
          const parentSlot = this.latestSlotByNodeId.get(p.parentNodeId) ?? p.parentNodeId;
          const parent = this.nodesById.get(parentSlot);
          if (!parent) {
            throw new PatchConsumerError(
              'PATCH_MISSING_TARGET_NODE',
              `Parent node "${p.parentNodeId}" not found when inserting "${p.nodeId}"`,
            );
          }
          if (!parent.childIds.includes(slotKey)) {
            parent.childIds.push(slotKey);
          }
        }
        break;
      }

      case 'UPDATE_ATTRIBUTES': {
        const rec = this.requireNode(op.nodeId, 'UPDATE_ATTRIBUTES');
        if (op.attributes !== undefined) rec.attributes = [...op.attributes];
        if (op.events !== undefined) rec.events = [...op.events];
        if (op.completionStatus !== undefined) rec.completionStatus = op.completionStatus;
        if (op.executionEligibility !== undefined) rec.executionEligibility = op.executionEligibility;
        if (op.syntheticAutoClosed !== undefined) rec.syntheticAutoClosed = op.syntheticAutoClosed;
        if (op.sourceSpan !== undefined) rec.sourceSpan = { ...op.sourceSpan };
        if (op.containsFencedCode !== undefined) rec.containsFencedCode = op.containsFencedCode;
        if (op.containsInlineCode !== undefined) rec.containsInlineCode = op.containsInlineCode;
        if (op.escapedRawHtmlCount !== undefined) rec.escapedRawHtmlCount = op.escapedRawHtmlCount;
        break;
      }

      case 'APPEND_TEXT': {
        const rec = this.requireNode(op.nodeId, 'APPEND_TEXT');
        rec.textBuffer += op.deltaText;
        rec.sourceSpan = { ...op.sourceSpan };
        if (op.completionStatus !== undefined) rec.completionStatus = op.completionStatus;
        if (op.syntheticAutoClosed !== undefined) rec.syntheticAutoClosed = op.syntheticAutoClosed;
        if (op.containsFencedCode !== undefined) rec.containsFencedCode = op.containsFencedCode;
        if (op.containsInlineCode !== undefined) rec.containsInlineCode = op.containsInlineCode;
        if (op.escapedRawHtmlCount !== undefined) rec.escapedRawHtmlCount = op.escapedRawHtmlCount;
        if (rec.nodeType === 'JavaScriptBlock' && rec.jsBlockMeta) {
          rec.jsBlockMeta = {
            ...rec.jsBlockMeta,
            rawCode: rec.textBuffer,
          };
        } else if (rec.nodeType === 'Text') {
          const prevTextInst = this.instructionsByNodeId.get(op.nodeId);
          if (prevTextInst && prevTextInst.instructionKind === 'text') {
            this.instructionsByNodeId.set(op.nodeId, {
              ...prevTextInst,
              ...(op.completionStatus !== undefined ? { completionStatus: op.completionStatus } : {}),
              sourceSpan: { ...op.sourceSpan },
            });
          }
        }
        break;
      }

      case 'REPLACE_EPHEMERAL': {
        const existing = this.requireNode(op.targetNodeId, 'REPLACE_EPHEMERAL');
        this.removeNodeFromTree(existing);
        this.applyOperation({ op: 'INSERT_NODE', node: op.replacement });
        break;
      }

      case 'CONFIRM_CLOSE': {
        // IN-PLACE mutation ONLY: preserves live object reference and attached client state markers!
        const rec = this.requireNode(op.nodeId, 'CONFIRM_CLOSE');
        rec.isOpenStreamingContainer = false;
        if (rec.nodeType === 'Markdown') {
          // Markdown keeps syntheticAutoClosed=true only when an unclosed fenced code block auto-closed at EOF (RECOVERABLE)
          rec.syntheticAutoClosed = op.completionStatus === 'RECOVERABLE' && rec.syntheticAutoClosed;
        } else {
          rec.syntheticAutoClosed = false;
        }
        if (op.selfClosing !== undefined) rec.selfClosing = op.selfClosing;
        rec.completionStatus = op.completionStatus;
        rec.executionEligibility = op.executionEligibility;
        rec.sourceSpan = { ...op.sourceSpan };
        if (op.truncateTextToLength !== undefined) {
          rec.textBuffer = rec.textBuffer.slice(0, op.truncateTextToLength);
        }
        if (op.jsBlockMeta !== undefined) {
          if (op.jsBlockMeta.rawCode.length > 0) {
            rec.textBuffer = op.jsBlockMeta.rawCode;
          }
          rec.jsBlockMeta = {
            ...op.jsBlockMeta,
            rawCode: rec.textBuffer,
          };
        }
        break;
      }

      case 'REMOVE_EPHEMERAL': {
        const slotKey = this.latestSlotByNodeId.get(op.nodeId) ?? op.nodeId;
        const rec = this.nodesById.get(slotKey);
        if (rec) {
          this.removeNodeFromTree(rec);
        }
        this.instructionsByNodeId.delete(op.nodeId);
        this.sourceMappingsByKey.delete(`component::${op.nodeId}`);
        for (const [rId, res] of this.resourcesById.entries()) {
          if (res.targetComponentNodeIds.includes(op.nodeId)) {
            this.resourcesById.set(rId, {
              ...res,
              targetComponentNodeIds: res.targetComponentNodeIds.filter((id) => id !== op.nodeId),
            });
          }
        }
        break;
      }

      case 'ISOLATE_ERROR': {
        const rec = this.requireNode(op.nodeId, 'ISOLATE_ERROR');
        rec.isOpenStreamingContainer = false;
        rec.completionStatus = op.completionStatus;
        rec.executionEligibility = 'BLOCKED_INVALID';
        if (op.sourceSpan !== undefined) {
          rec.sourceSpan = { ...op.sourceSpan };
        }
        if (op.truncateTextToLength !== undefined) {
          rec.textBuffer = rec.textBuffer.slice(0, op.truncateTextToLength);
        }
        if (op.convertToErrorNode) {
          rec.nodeType = 'ErrorNode';
          rec.errorMeta = { ...op.convertToErrorNode };
        }
        if (rec.nodeType === 'JavaScriptBlock' && rec.jsBlockMeta) {
          rec.jsBlockMeta = {
            ...rec.jsBlockMeta,
            rawCode: rec.textBuffer,
          };
        }
        break;
      }

      case 'UPDATE_COMMIT_BOUNDARY': {
        this.totalBytes = op.totalBytes;
        this.hasBom = op.hasBom;
        this.lineEndingStyle = op.lineEndingStyle;
        this.documentSpan = { ...op.documentSpan };
        this.documentCompletionStatus = op.documentCompletionStatus;
        this.documentExecutionEligibility = op.documentExecutionEligibility;
        for (const sym of op.newlyDeclaredDocumentSymbols) {
          if (!this.declaredDocumentSymbols.includes(sym)) {
            this.declaredDocumentSymbols.push(sym);
          }
        }
        this.committedByteOffset = op.committedByteOffset;
        this.pendingTailStartByte = op.pendingTailStartByte;
        this.pendingTailKind = op.pendingTailKind;
        break;
      }

      case 'STREAM_COMPLETE': {
        this.totalBytes = op.totalBytes;
        this.streamTermination = 'EOF_NORMAL';
        this.documentCompletionStatus = op.finalDocumentStatus;
        this.documentExecutionEligibility = op.finalExecutionEligibility;
        this.pendingTailKind = 'NONE';
        this.pendingTailStartByte = op.totalBytes;
        break;
      }

      case 'STREAM_TERMINATED_ABNORMAL': {
        this.totalBytes = op.totalBytes;
        if (op.reason !== 'REJECTED_LIMIT') {
          this.streamTermination = op.reason;
        }
        this.documentCompletionStatus = op.finalDocumentStatus;
        this.documentExecutionEligibility = op.finalExecutionEligibility;
        this.pendingTailKind = 'NONE';
        this.pendingTailStartByte = op.rejectAllChildren ? 0 : op.totalBytes;
        if (op.rejectAllChildren) {
          this.rejectAllChildrenFlag = true;
          this.topLevelIds = [];
          this.nodesById.clear();
          this.latestSlotByNodeId.clear();
          this.declaredDocumentSymbols.length = 0;
          this.resourcePrefetchPlan.length = 0;
          this.resourcesById.clear();
          this.fragmentsById.clear();
          this.stateDeclsById.clear();
          this.derivedDeclsById.clear();
          this.eventsById.clear();
          this.instructionsByNodeId.clear();
          this.dependencies.length = 0;
          this.dependencyKeys.clear();
          this.runtimeValidations.length = 0;
          this.sourceMappingsByKey.clear();
        }
        break;
      }
    }
  }

  private requireNode(nodeId: string, opName: string): ConsumerNodeRecord {
    const slotKey = this.latestSlotByNodeId.get(nodeId) ?? nodeId;
    const rec = this.nodesById.get(slotKey);
    if (!rec) {
      throw new PatchConsumerError(
        'PATCH_MISSING_TARGET_NODE',
        `Target node "${nodeId}" not found while applying ${opName}`,
      );
    }
    return rec;
  }

  private removeNodeFromTree(rec: ConsumerNodeRecord): void {
    this.nodesById.delete(rec.slotKey);
    if (this.latestSlotByNodeId.get(rec.nodeId) === rec.slotKey) {
      this.latestSlotByNodeId.delete(rec.nodeId);
    }
    this.nodeDeletionCountById.set(
      rec.nodeId,
      (this.nodeDeletionCountById.get(rec.nodeId) ?? 0) + 1,
    );
    if (rec.parentNodeId === null) {
      this.topLevelIds = this.topLevelIds.filter((id) => id !== rec.slotKey);
    } else {
      const parentSlot = this.latestSlotByNodeId.get(rec.parentNodeId) ?? rec.parentNodeId;
      const parent = this.nodesById.get(parentSlot);
      if (parent) {
        parent.childIds = parent.childIds.filter((id) => id !== rec.slotKey);
      }
    }
  }

  // -------------------- Non-Executing Client State Preservation Inspection API --------------------

  attachClientStateMarker(nodeId: string, marker: unknown): void {
    const rec = this.requireNode(nodeId, 'attachClientStateMarker');
    this.clientStateMarkers.set(rec, marker);
  }

  getClientStateMarker(nodeId: string): unknown {
    const slotKey = this.latestSlotByNodeId.get(nodeId) ?? nodeId;
    const rec = this.nodesById.get(slotKey);
    return rec ? this.clientStateMarkers.get(rec) : undefined;
  }

  getNodeLifecycleStats(nodeId: string): {
    exists: boolean;
    creationCount: number;
    deletionCount: number;
  } {
    const slotKey = this.latestSlotByNodeId.get(nodeId) ?? nodeId;
    return {
      exists: this.nodesById.has(slotKey),
      creationCount: this.nodeCreationCountById.get(nodeId) ?? 0,
      deletionCount: this.nodeDeletionCountById.get(nodeId) ?? 0,
    };
  }

  getStateInitIntentCount(stateDeclarationId: string): number {
    return this.stateInitCountById.get(stateDeclarationId) ?? 0;
  }

  // -------------------- Canonical Snapshot Export for Differential & Replay Verification --------------------

  exportCanonicalAst(): DocumentNode {
    // Compact active diagnostics sorted by monotonic ID
    const sortedDiagEntries = Array.from(this.activeDiagnosticsById.entries()).sort(
      (a, b) => a[0] - b[0],
    );
    const diagnostics: Diagnostic[] = [];
    const idToIndex = new Map<number, number>();
    for (const [id, diag] of sortedDiagEntries) {
      idToIndex.set(id, diagnostics.length);
      diagnostics.push({ ...diag });
    }

    if (this.rejectAllChildrenFlag) {
      return {
        type: 'Document',
        specVersion: '1.0.0',
        astSchemaVersion: '1.0.0',
        sourceMeta: {
          totalBytes: this.totalBytes,
          hasBom: this.hasBom,
          lineEndingStyle: this.lineEndingStyle,
          streamTermination: this.streamTermination,
        },
        sourceSpan: { ...this.documentSpan },
        completionStatus: 'REJECTED',
        executionEligibility: 'BLOCKED_INVALID',
        synthetic: false,
        scope: {
          scopeKind: 'document',
          scopeId: 'doc',
          parentScopeId: null,
          declaredSymbols: [],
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
          committedByteOffset: 0,
          committedNodeIds: [],
          pendingTailStartByte: 0,
          pendingTailKind: 'NONE',
        },
        children: [],
        diagnostics,
        diagnosticRefs: diagnostics.map((_, i) => i),
        resourcePrefetchPlan: [],
      };
    }

    const children: TopLevelNode[] = [];
    for (const topId of this.topLevelIds) {
      const rec = this.nodesById.get(topId);
      if (!rec) continue;
      const built = this.materializeNode(rec, idToIndex) as TopLevelNode;
      children.push(built);
    }

    const committedNodeIds: string[] = [];
    for (const ch of children) {
      if (ch.completionStatus === 'COMMITTED') {
        committedNodeIds.push(ch.identity.nodeId);
      }
    }

    return {
      type: 'Document',
      specVersion: '1.0.0',
      astSchemaVersion: '1.0.0',
      sourceMeta: {
        totalBytes: this.totalBytes,
        hasBom: this.hasBom,
        lineEndingStyle: this.lineEndingStyle,
        streamTermination: this.streamTermination,
      },
      sourceSpan: { ...this.documentSpan },
      completionStatus: this.documentCompletionStatus,
      executionEligibility: this.documentExecutionEligibility,
      synthetic: false,
      scope: {
        scopeKind: 'document',
        scopeId: 'doc',
        parentScopeId: null,
        declaredSymbols: [...this.declaredDocumentSymbols],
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
        committedByteOffset: this.committedByteOffset,
        committedNodeIds,
        pendingTailStartByte: this.pendingTailStartByte,
        pendingTailKind: this.pendingTailKind,
      },
      children,
      diagnostics,
      diagnosticRefs: diagnostics.map((_, i) => i),
      resourcePrefetchPlan: [...this.resourcePrefetchPlan],
    };
  }

  private materializeNode(
    rec: ConsumerNodeRecord,
    idToIndex: ReadonlyMap<number, number>,
  ): TopLevelNode | JSXChildNode {
    const diagRefs = remapIds(rec.diagnosticIds, idToIndex);
    const effectiveSpan: SourceSpan =
      rec.isOpenStreamingContainer && this.streamTermination === 'STREAMING'
        ? {
            startByte: rec.sourceSpan.startByte,
            endByte: this.documentSpan.endByte,
            startLine: rec.sourceSpan.startLine,
            startColumn: rec.sourceSpan.startColumn,
            endLine: this.documentSpan.endLine,
            endColumn: this.documentSpan.endColumn,
          }
        : { ...rec.sourceSpan };

    switch (rec.nodeType) {
      case 'Markdown': {
        const md: MarkdownNode = {
          type: 'Markdown',
          sourceSpan: effectiveSpan,
          completionStatus: rec.completionStatus,
          executionEligibility: 'NOT_APPLICABLE',
          synthetic: false,
          ...(rec.syntheticAutoClosed ? { syntheticAutoClosed: true } : {}),
          scope: {
            scopeKind: 'document',
            scopeId: 'doc',
            parentScopeId: null,
          },
          identity: {
            nodeId: rec.nodeId,
            blockId: null,
            parentScopePath: 'doc',
            localKey: null,
            componentType: null,
            stateDeclarationId: null,
          },
          diagnosticRefs: diagRefs,
          raw: rec.textBuffer,
          containsFencedCode: rec.containsFencedCode,
          containsInlineCode: rec.containsInlineCode,
          escapedRawHtmlCount: rec.escapedRawHtmlCount,
        };
        return md;
      }

      case 'JavaScriptBlock': {
        const meta = rec.jsBlockMeta;
        const js: JavaScriptBlockNode = {
          type: 'JavaScriptBlock',
          sourceSpan: effectiveSpan,
          completionStatus: rec.completionStatus,
          executionEligibility: rec.executionEligibility,
          synthetic: false,
          scope: {
            scopeKind: rec.scopeKind,
            scopeId: rec.scopeId,
            parentScopeId: rec.parentScopeId,
            declaredSymbols: meta ? [...meta.declarations] : [],
          },
          identity: {
            nodeId: rec.nodeId,
            blockId: rec.blockId,
            parentScopePath: rec.parentScopePath,
            localKey: null,
            componentType: null,
            stateDeclarationId: null,
          },
          diagnosticRefs: diagRefs,
          blockScopeMode: meta ? meta.blockScopeMode : 'block',
          explicitBlockName: meta ? meta.explicitBlockName : null,
          closed: meta ? meta.closed : false,
          rawCode: rec.textBuffer,
          declarations: meta ? [...meta.declarations] : [],
          stateDeclarations: meta
            ? meta.stateDeclarations.map(
                (s): StateDeclarationNode => ({
                  ...s,
                  diagnosticRefs: remapIds(s.diagnosticRefs, idToIndex),
                }),
              )
            : [],
          derivedDeclarations: meta
            ? meta.derivedDeclarations.map(
                (d): DerivedDeclarationNode => ({
                  ...d,
                  diagnosticRefs: remapIds(d.diagnosticRefs, idToIndex),
                }),
              )
            : [],
          resourceReferences: meta
            ? meta.resourceReferences.map(
                (r): ResourceReferenceNode => ({
                  ...r,
                  diagnosticRefs: remapIds(r.diagnosticRefs, idToIndex),
                }),
              )
            : [],
          helperFunctions: meta ? [...meta.helperFunctions] : [],
        };
        return js;
      }

      case 'JSXFragment': {
        const children = rec.childIds
          .map((cid) => this.nodesById.get(cid))
          .filter((c): c is ConsumerNodeRecord => Boolean(c))
          .map((c) => this.materializeNode(c, idToIndex) as JSXChildNode);
        const frag: JSXFragmentNode = {
          type: 'JSXFragment',
          syntheticAutoClosed: rec.syntheticAutoClosed,
          children,
          sourceSpan: effectiveSpan,
          completionStatus: rec.completionStatus,
          executionEligibility: rec.executionEligibility,
          synthetic: false,
          scope: {
            scopeKind: 'jsx_local',
            scopeId: rec.scopeId,
            parentScopeId: rec.parentScopeId,
          },
          identity: {
            nodeId: rec.nodeId,
            blockId: rec.blockId,
            parentScopePath: rec.parentScopePath,
            localKey: null,
            componentType: 'Fragment',
            stateDeclarationId: null,
          },
          diagnosticRefs: diagRefs,
        };
        return frag;
      }

      case 'JSXElement': {
        const children = rec.childIds
          .map((cid) => this.nodesById.get(cid))
          .filter((c): c is ConsumerNodeRecord => Boolean(c))
          .map((c) => this.materializeNode(c, idToIndex) as JSXChildNode);
        const attrs = rec.attributes.map(
          (a): AttributeNode => ({
            ...a,
            diagnosticRefs: remapIds(a.diagnosticRefs, idToIndex),
            ...(a.expression ? { expression: remapExpr(a.expression, idToIndex) } : {}),
          }),
        );
        const evs = rec.events.map(
          (e): EventBindingNode => ({
            ...e,
            diagnosticRefs: remapIds(e.diagnosticRefs, idToIndex),
            expression: remapExpr(e.expression, idToIndex),
          }),
        );
        let elExec = rec.executionEligibility;
        if (
          rec.isOpenStreamingContainer &&
          this.streamTermination === 'STREAMING' &&
          elExec === 'ELIGIBLE' &&
          (attrs.some((a) => a.executionEligibility === 'DEFERRED_INCOMPLETE') ||
            evs.some((e) => e.executionEligibility === 'DEFERRED_INCOMPLETE') ||
            children.some((c) => c.executionEligibility === 'DEFERRED_INCOMPLETE'))
        ) {
          elExec = 'DEFERRED_INCOMPLETE';
        }
        const el: JSXElementNode = {
          type: 'JSXElement',
          componentName: rec.componentName ?? '',
          selfClosing: rec.selfClosing,
          syntheticAutoClosed: rec.syntheticAutoClosed,
          attributes: attrs,
          events: evs,
          children,
          sourceSpan: effectiveSpan,
          completionStatus: rec.completionStatus,
          executionEligibility: elExec,
          synthetic: false,
          scope: {
            scopeKind: 'jsx_local',
            scopeId: rec.scopeId,
            parentScopeId: rec.parentScopeId,
          },
          identity: {
            nodeId: rec.nodeId,
            blockId: rec.blockId,
            parentScopePath: rec.parentScopePath,
            localKey: rec.localKey,
            componentType: rec.componentName,
            stateDeclarationId: null,
            stateIdentityTemplate: {
              instanceId: rec.scopeId,
              stateNamespaceSuffix: rec.nodeId,
            },
          },
          diagnosticRefs: diagRefs,
        };
        return el;
      }

      case 'Text': {
        return {
          type: 'Text',
          value: rec.textBuffer,
          sourceSpan: effectiveSpan,
          completionStatus: 'COMMITTED',
          executionEligibility: 'NOT_APPLICABLE',
          synthetic: false,
          scope: {
            scopeKind: 'jsx_local',
            scopeId: rec.scopeId,
            parentScopeId: rec.parentScopeId,
          },
          identity: {
            nodeId: rec.nodeId,
            blockId: rec.blockId,
            parentScopePath: rec.parentScopePath,
            localKey: null,
            componentType: null,
            stateDeclarationId: null,
          },
          diagnosticRefs: diagRefs,
        };
      }

      case 'Expression': {
        const em = rec.expressionMeta;
        const expr: ExpressionNode = {
          type: 'Expression',
          raw: em ? em.raw : rec.textBuffer,
          estreeKind: em ? em.estreeKind : 'Invalid',
          referencedIdentifiers: em ? [...em.referencedIdentifiers] : [],
          containsJsx: em ? em.containsJsx : false,
          ...(em?.nestedJsxElements
            ? {
                nestedJsxElements: em.nestedJsxElements.map((n) => remapNestedJsx(n, idToIndex)),
              }
            : {}),
          sourceSpan: effectiveSpan,
          completionStatus: rec.completionStatus,
          executionEligibility: rec.executionEligibility,
          synthetic: false,
          scope: {
            scopeKind: 'jsx_local',
            scopeId: rec.scopeId,
            parentScopeId: rec.parentScopeId,
          },
          identity: {
            nodeId: rec.nodeId,
            blockId: rec.blockId,
            parentScopePath: rec.parentScopePath,
            localKey: null,
            componentType: null,
            stateDeclarationId: null,
          },
          diagnosticRefs: diagRefs,
        };
        return expr;
      }

      case 'ErrorNode': {
        const errMeta = rec.errorMeta;
        const err: ErrorNode = {
          type: 'ErrorNode',
          errorCode: errMeta ? errMeta.errorCode : 'IUI-E201',
          recoveryAction: errMeta ? errMeta.recoveryAction : 'isolate_node',
          rawSnippetRedacted: errMeta
            ? errMeta.rawSnippetRedacted
            : `[redacted:${effectiveSpan.endByte - effectiveSpan.startByte}B]`,
          sourceSpan: effectiveSpan,
          completionStatus:
            rec.completionStatus === 'REJECTED' ? 'REJECTED' : 'RECOVERABLE',
          executionEligibility: 'BLOCKED_INVALID',
          synthetic: false,
          scope: {
            scopeKind: rec.scopeKind,
            scopeId: rec.scopeId,
            parentScopeId: rec.parentScopeId,
          },
          identity: {
            nodeId: rec.nodeId,
            blockId: rec.blockId,
            parentScopePath: rec.parentScopePath,
            localKey: null,
            componentType: null,
            stateDeclarationId: null,
          },
          diagnosticRefs: diagRefs,
        };
        return err;
      }

      case 'PendingNode': {
        const pm = rec.pendingMeta;
        const pend: PendingNode = {
          type: 'PendingNode',
          pendingKind: pm ? pm.pendingKind : 'DELIMITER_PREFIX',
          ...(pm?.lexicalBoundaryState
            ? { lexicalBoundaryState: pm.lexicalBoundaryState }
            : {}),
          sourceSpan: effectiveSpan,
          completionStatus: 'PENDING',
          executionEligibility: 'DEFERRED_INCOMPLETE',
          synthetic: true,
          scope: {
            scopeKind: rec.scopeKind,
            scopeId: rec.scopeId,
            parentScopeId: rec.parentScopeId,
          },
          identity: {
            nodeId: rec.nodeId,
            blockId: rec.blockId,
            parentScopePath: rec.parentScopePath,
            localKey: null,
            componentType: null,
            stateDeclarationId: null,
          },
          diagnosticRefs: diagRefs,
        };
        return pend;
      }
    }
  }

  exportProgramManifest(): ProgramManifest {
    const blockScopeIds = new Set<string>();
    for (const rec of this.nodesById.values()) {
      if (rec.scopeId && rec.scopeId !== 'doc' && rec.scopeId !== 'pending') {
        blockScopeIds.add(rec.scopeId);
      }
    }

    const isStreaming = this.streamTermination === 'STREAMING';
    const liveStreamingById = new Map<
      string,
      { readonly sourceSpan: SourceSpan; readonly childNodeIds?: readonly string[] }
    >();
    if (isStreaming) {
      for (const rec of this.nodesById.values()) {
        if (rec.isOpenStreamingContainer) {
          const effectiveSpan: SourceSpan = {
            startByte: rec.sourceSpan.startByte,
            endByte: this.documentSpan.endByte,
            startLine: rec.sourceSpan.startLine,
            startColumn: rec.sourceSpan.startColumn,
            endLine: this.documentSpan.endLine,
            endColumn: this.documentSpan.endColumn,
          };
          const childNodeIds: string[] = [];
          for (const sk of rec.childIds) {
            const childRec = this.nodesById.get(sk);
            if (childRec && childRec.nodeType !== 'PendingNode') {
              childNodeIds.push(childRec.nodeId);
            }
          }
          liveStreamingById.set(rec.nodeId, { sourceSpan: effectiveSpan, childNodeIds });
        } else if (rec.nodeType === 'Markdown' || rec.nodeType === 'Text') {
          liveStreamingById.set(rec.nodeId, { sourceSpan: { ...rec.sourceSpan } });
        }
      }
    }

    const sortedComponentInstructions = Array.from(this.instructionsByNodeId.values())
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
    const sortedSourceMappings = Array.from(this.sourceMappingsByKey.values())
      .map((m) => {
        if (m.targetKind === 'component') {
          const live = liveStreamingById.get(m.targetId);
          if (live) {
            return {
              ...m,
              sourceSpan: live.sourceSpan,
            };
          }
        }
        return m;
      })
      .sort(compareSourceMappingsCanonical);
    const sortedDependencies = [...this.dependencies].sort(compareProgramDependenciesCanonical);

    const sortedFragments = Array.from(this.fragmentsById.values()).sort((a, b) =>
      compareBySpanAndIdCanonical(a.sourceSpan, a.fragmentId, b.sourceSpan, b.fragmentId),
    );
    const sortedStateDecls = Array.from(this.stateDeclsById.values()).sort((a, b) =>
      compareBySpanAndIdCanonical(
        a.sourceSpan,
        a.stateDeclarationId,
        b.sourceSpan,
        b.stateDeclarationId,
      ),
    );
    const sortedDerivedDecls = Array.from(this.derivedDeclsById.values()).sort((a, b) =>
      compareBySpanAndIdCanonical(
        a.sourceSpan,
        a.derivedDeclarationId,
        b.sourceSpan,
        b.derivedDeclarationId,
      ),
    );
    const sortedEventDescs = Array.from(this.eventsById.values()).sort((a, b) =>
      compareBySpanAndIdCanonical(a.sourceSpan, a.eventId, b.sourceSpan, b.eventId),
    );
    const sortedResources = Array.from(this.resourcesById.values()).sort((a, b) =>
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
      sessionId: this.lockedSessionId ?? '',
      messageId: this.lockedMessageId ?? '',
      conversationId: this.lockedStateIdentity?.conversationId ?? '',
      tenantId: this.lockedStateIdentity?.tenantId ?? null,
      revision: this.currentRevision,
      documentScopeSymbols: [...this.declaredDocumentSymbols],
      blockScopeIds: Array.from(blockScopeIds),
      topLevelNodeIds: [...this.topLevelIds],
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
}
