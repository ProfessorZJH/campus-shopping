/**
 * Persistent 18-Mode Resumable Lexical & Incremental JSX Stack Engine (`iui-lang/1.0`).
 *
 * Strictly satisfies Phase 02 Sections 8, 9, 10, 11, 18, 19:
 * - Explicit persistent lexical state machine across `advance(isStreaming, termination)` calls:
 *   `MARKDOWN`, `MARKDOWN_INLINE_CODE`, `MARKDOWN_FENCED_CODE`, `JS_BLOCK_HEADER`, `JS_BLOCK`,
 *   `JS_SINGLE_QUOTE`, `JS_DOUBLE_QUOTE`, `JS_TEMPLATE`, `JS_TEMPLATE_EXPRESSION`, `JS_LINE_COMMENT`,
 *   `JS_BLOCK_COMMENT`, `JSX_OPEN_TAG`, `JSX_ATTRIBUTE`, `JSX_ATTRIBUTE_STRING`, `JSX_EXPRESSION`,
 *   `JSX_CHILDREN`, `JSX_CLOSE_TAG`, `PENDING_DELIMITER`, `PENDING_SELF_CLOSE`
 *   (+ bounded sync modes `RAW_HTML_ISOLATION` and `JSX_DEPTH_OVERFLOW_SYNC`).
 * - ZERO full-document re-lexing, ZERO root `<Stack>` re-parsing on new tokens, ZERO waiting for `\n`.
 * - Exact byte-level `lexicalBytesVisited` & `historicalBytesRevisited` accounting from real cursor steps.
 * - Direct emission of incremental AST nodes and `BlockPatchEnvelope` operations (`INSERT_NODE`,
 *   `APPEND_TEXT`, `UPDATE_ATTRIBUTES`, `REPLACE_EPHEMERAL`, `CONFIRM_CLOSE`, `REMOVE_EPHEMERAL`,
 *   `ISOLATE_ERROR`).
 */

import type {
  GeneratedBlockProgramDelta,
  IncrementalProgramGenerator,
} from '../codegen/programGenerator.js';
import type { CodegenIsolationFailure } from '../types/program.js';
import type { ComponentContract } from '../registry/componentRegistry.js';
import {
  hasForbiddenExternalUrl,
  type BlockScopeRecord,
  type IncrementalSemanticAnalyzer,
} from '../semantics/incrementalAnalyzer.js';
import {
  inferStaticExprType,
  validatePropStaticType,
  type EstreeLikeNode,
  type InferredStaticType,
} from '../semantics/propTypeChecker.js';
import type { BlockPatchStepCollector, IncrementalDiagnosticTable } from '../patch/patchEmitter.js';
import type { IncrementalUtf8Decoder } from '../utf8/incrementalDecoder.js';
import type {
  AttributeNode,
  CompletionStatus,
  Diagnostic,
  EventBindingNode,
  ExecutionEligibility,
  JSXChildNode,
  JSXElementNode,
  JSXFragmentNode,
  LexicalBoundaryState,
  MarkdownNode,
  PendingNode,
  PendingNodeKind,
  PendingTailKind,
  SourceSpan,
  StaticTypeStatus,
  StreamTermination,
  TextNode,
  TopLevelNode,
  ErrorNode,
  JavaScriptBlockNode,
} from '../types/ast.js';
import type { PatchNodePayload } from '../types/patch.js';
import type { ResourceLimits } from '../types/session.js';

export type LexerMode =
  | 'MARKDOWN'
  | 'MARKDOWN_INLINE_CODE'
  | 'MARKDOWN_FENCED_CODE'
  | 'JS_BLOCK_HEADER'
  | 'JS_BLOCK'
  | 'JS_SINGLE_QUOTE'
  | 'JS_DOUBLE_QUOTE'
  | 'JS_TEMPLATE'
  | 'JS_TEMPLATE_EXPRESSION'
  | 'JS_LINE_COMMENT'
  | 'JS_BLOCK_COMMENT'
  | 'JSX_OPEN_TAG'
  | 'JSX_ATTRIBUTE'
  | 'JSX_ATTRIBUTE_STRING'
  | 'JSX_EXPRESSION'
  | 'JSX_CHILDREN'
  | 'JSX_CLOSE_TAG'
  | 'PENDING_DELIMITER'
  | 'PENDING_SELF_CLOSE'
  | 'RAW_HTML_ISOLATION'
  | 'JSX_DEPTH_OVERFLOW_SYNC';

const ACTIVE_DANGEROUS_HTML_TAGS = new Set([
  'script',
  'iframe',
  'object',
  'embed',
  'style',
  'form',
  'meta',
  'link',
  'base',
]);

const EMPTY_NUM_REFS: readonly number[] = Object.freeze([]);

function isUpperAscii(ch: string): boolean {
  return ch.length === 1 && ch >= 'A' && ch <= 'Z';
}

function isLowerAscii(ch: string): boolean {
  return ch.length === 1 && ch >= 'a' && ch <= 'z';
}

function isDigit(ch: string): boolean {
  return ch.length === 1 && ch >= '0' && ch <= '9';
}

function isIdentStart(ch: string): boolean {
  return isUpperAscii(ch) || isLowerAscii(ch) || ch === '_' || ch === '$';
}

function isIdentPart(ch: string): boolean {
  return isIdentStart(ch) || isDigit(ch);
}

function isPropNameChar(ch: string): boolean {
  return isIdentPart(ch) || ch === '-';
}

function isHSpace(ch: string): boolean {
  return ch === ' ' || ch === '\t';
}

function isLineBreak(ch: string): boolean {
  return ch === '\n' || ch === '\r';
}

function isWhitespace(ch: string): boolean {
  return isHSpace(ch) || isLineBreak(ch);
}

interface ActiveMarkdownState {
  active: boolean;
  startIdx: number;
  checkedTriviaIdx: number;
  firstNonTriviaIdx: number;
  milestoneReported: boolean;
  emittedNodeId: string | null;
  flushedEndIdx: number;
  flushedChunks: string[];
  topIndex: number;
  containsFencedCode: boolean;
  containsInlineCode: boolean;
  escapedRawHtmlCount: number;
  syntheticAutoClosed: boolean;
  lastEmittedStatus: CompletionStatus | null;
  diagIds: number[];
}

interface ActiveJsBlockState {
  topIndex: number;
  startIdx: number;
  bodyStartIdx: number;
  scopeMode: 'block' | 'document';
  explicitBlockName: string | null;
  scopeId: string;
  parentScopeId: string | null;
  targetBlock: BlockScopeRecord | null;
  nodeId: string;
  headerInvalid: boolean;
  diagIds: number[];
  escaped: boolean;
  templateBraceStack: number[];
  emittedOpenPatch: boolean;
  emittedPatchNodeId: string | null;
  flushedRawEndIdx: number;
  flushedChunks: string[];
  milestoneReported: boolean;
  transientStreamingDiagId: number | null;
  provisionalCloseAtIdx: number; // >= 0 when `:::` is right at stream end awaiting 4th-char confirmation
}

interface ActiveJsxExpressionState {
  owner: 'attr' | 'child' | 'spread';
  propName: string;
  propStartIdx: number;
  openBraceIdx: number;
  braceDepth: number;
  subMode: 'CODE' | 'SINGLE' | 'DOUBLE' | 'TEMPLATE' | 'LINE_COMMENT' | 'BLOCK_COMMENT';
  escaped: boolean;
  tmplBraceStack: number[];
  flushedExprIdx: number;
  flushedExprChunks: string[];
}

interface ActiveJsxAttrStringState {
  propName: string;
  propStartIdx: number;
  quoteChar: '"' | "'";
  strStartIdx: number;
  escaped: boolean;
}

interface RawHtmlIsolationState {
  startIdx: number;
  tagEndIdx: number;
  closeSeqLower: string;
  errorCode: 'IUI-E405' | 'IUI-E203';
  message: string;
  context: 'markdown' | 'jsx_child';
}

export interface OpenJsxFrame {
  readonly isFragment: boolean;
  readonly componentName: string;
  readonly contract: ComponentContract | null;
  readonly blockScope: BlockScopeRecord;
  readonly scopeId: string;
  readonly jsxLocalScope: {
    readonly scopeKind: 'jsx_local';
    readonly scopeId: string;
    readonly parentScopeId: 'doc';
  };
  readonly parentScopePath: string;
  readonly ordinalIdx: number;
  readonly startIdx: number;
  localKey: string | null;
  nodeId: string;
  emittedNodeId: string | null;
  emittedOpenTagProgram: boolean;
  openTagClosed: boolean;
  openTagEndIdx: number;
  openingTagSpanCache: SourceSpan | undefined;
  selfClosing: boolean;
  hadMismatch: boolean;
  readonly attributes: AttributeNode[];
  readonly events: EventBindingNode[];
  exprEstreeMap: Map<string, EstreeLikeNode> | null;
  seenPropNames: Set<string> | null;
  seenLiteralSiblingKeys: Set<string> | null;
  readonly committedChildren: JSXChildNode[];
  childOrdinalCounter: number;
  readonly diagIds: number[];
  readonly headComponentDiagIds: number[];
  transientAutoCloseDiagId: number | null;
  // Incremental O(1) rollups so we NEVER re-walk committedChildren!
  childRejectedOrErrorCount: number;
  childDeferredExprCount: number;
  hasInteractiveSubtree: boolean;
  // Active JSXText run inside JSX_CHILDREN
  textRunStartIdx: number;
  textRunAllWhitespace: boolean;
  textRunFirstVisibleIdx: number;
  textRunHasLineBreak: boolean;
  textRunEmittedNodeId: string | null;
  textRunOrdinalIdx: number;
  textRunFlushedEndIdx: number;
  textRunChunks: string[];
  milestoneEvaluatedStageMask: number;
}

interface EphemeralTailRecord {
  nodeId: string;
  parentNodeId: string | null;
  diagIds: number[];
  kind: 'pending_node' | 'pending_attr';
  ownerNodeId?: string;
}

export class PersistentIncrementalEngine {
  private readonly decoder: IncrementalUtf8Decoder;
  private readonly limits: ResourceLimits;
  private readonly diagTable: IncrementalDiagnosticTable;
  private readonly analyzer: IncrementalSemanticAnalyzer;
  private readonly codegen: IncrementalProgramGenerator;
  private readonly collector: BlockPatchStepCollector;

  mode: LexerMode = 'MARKDOWN';
  private cursor = 0;
  private maxVisitedScalar = 0;
  private bomChecked = false;

  // Accounting metrics (strictly measured from actual path)
  lexicalBytesVisited = 0;
  historicalBytesRevisited = 0;
  assembledTextJoinBytes = 0;
  frontierCandidateTextBytes = 0;
  astNodesCreated = 0;
  astNodesUpdated = 0;
  astNodesReused = 0;
  lexicalScanMs = 0;
  syntaxProcessMs = 0;
  astBuildUpdateMs = 0;

  private astNodeBudgetCounter = 0;
  private astNodeLimitHit = false;
  private topLevelLimitHit = false;

  // Committed top-level AST nodes (immutable once pushed here, except active Markdown/JS/JSX tail)
  readonly committedTopNodes: TopLevelNode[] = [];
  readonly openTagClosedNodeIds = new Set<string>();

  // Active constructs at the streaming frontier
  private md: ActiveMarkdownState = this.createEmptyMd();
  private fenceChar: '`' | '~' = '`';
  private fenceLen = 0;
  private fenceOpenStartIdx = -1;
  private inlineTickLen = 0;
  private inlineOpenStartIdx = -1;

  private activeJs: ActiveJsBlockState | null = null;
  private readonly jsxStack: OpenJsxFrame[] = [];
  private activePropStartIdx = -1;
  private activeAttrStr: ActiveJsxAttrStringState | null = null;
  private activeExpr: ActiveJsxExpressionState | null = null;
  private closeTagStartIdx = -1;
  private rawHtmlIso: RawHtmlIsolationState | null = null;
  private depthOverflowStartIdx = -1;

  // Current chunk's ephemeral tail state (retired cleanly at start of next chunk)
  private activeEphemerals: EphemeralTailRecord[] = [];
  private currentPendingTailKind: PendingTailKind = 'NONE';
  private currentPendingTailStartByte = 0;
  private stepFrontierMilestoneCandidates: TopLevelNode[] = [];
  private stepFrontierInteractiveFlags: boolean[] = [];
  hasSeenInteractiveSubtree = false;
  private readonly plainTextScanScratch = {
    bytesVisited: 0,
    hasLineBreak: false,
    firstVisibleIdx: -1,
  };

  constructor(opts: {
    decoder: IncrementalUtf8Decoder;
    limits: ResourceLimits;
    diagTable: IncrementalDiagnosticTable;
    analyzer: IncrementalSemanticAnalyzer;
    codegen: IncrementalProgramGenerator;
    collector: BlockPatchStepCollector;
  }) {
    this.decoder = opts.decoder;
    this.limits = opts.limits;
    this.diagTable = opts.diagTable;
    this.analyzer = opts.analyzer;
    this.codegen = opts.codegen;
    this.collector = opts.collector;
  }

  private emitCodegenFailureDiagnostics(failures: readonly CodegenIsolationFailure[]): number[] {
    const ids: number[] = [];
    for (const f of failures) {
      ids.push(
        this.diagTable.emit({
          code: f.diagnosticCode,
          severity: 'error',
          category: 'syntax',
          sourceSpan: f.sourceSpan,
          message: f.message,
          recoveryAction: f.recoveryAction,
          affectedBlock: f.affectedBlock,
          recoverable: true,
          detail: {
            failureCategory: f.failureCategory,
            diagnosticCode: f.diagnosticCode,
            sourceSpan: f.sourceSpan,
            affectedBlock: f.affectedBlock,
            fragmentId: f.fragmentId,
            targetNodeId: f.targetNodeId,
            compilationStage: f.compilationStage,
            recoveryAction: f.recoveryAction,
            ...(f.observableInternalReason
              ? { observableInternalReason: f.observableInternalReason }
              : {}),
          },
        }),
      );
    }
    return ids;
  }

  private createEmptyMd(): ActiveMarkdownState {
    return {
      active: false,
      startIdx: -1,
      checkedTriviaIdx: -1,
      firstNonTriviaIdx: -1,
      milestoneReported: false,
      emittedNodeId: null,
      flushedEndIdx: -1,
      flushedChunks: [],
      topIndex: -1,
      containsFencedCode: false,
      containsInlineCode: false,
      escapedRawHtmlCount: 0,
      syntheticAutoClosed: false,
      lastEmittedStatus: null,
      diagIds: [],
    };
  }

  private hasCharInRange(startIdx: number, endIdx: number, ch: string): boolean {
    for (let k = startIdx; k < endIdx; k += 1) {
      if (this.decoder.charAt(k) === ch) return true;
    }
    return false;
  }

  private advanceMdNonTriviaCheck(upToIdx: number): boolean {
    if (!this.md.active || upToIdx <= this.md.startIdx) return false;
    if (this.md.firstNonTriviaIdx !== -1) {
      return this.md.firstNonTriviaIdx < upToIdx;
    }
    let k = Math.max(this.md.startIdx, this.md.checkedTriviaIdx);
    while (k < upToIdx) {
      if (!isWhitespace(this.decoder.charAt(k))) {
        this.md.firstNonTriviaIdx = k;
        this.md.checkedTriviaIdx = k + 1;
        return true;
      }
      k += 1;
    }
    this.md.checkedTriviaIdx = upToIdx;
    return false;
  }

  get provisionalStreamingCommittedByteOffset(): number {
    if (
      this.mode === 'PENDING_DELIMITER' &&
      this.jsxStack.length === 0 &&
      this.md.active &&
      this.cursor > this.md.startIdx &&
      ((this.md.firstNonTriviaIdx !== -1 && this.md.firstNonTriviaIdx < this.cursor) ||
        this.md.containsFencedCode ||
        this.md.containsInlineCode ||
        this.md.escapedRawHtmlCount > 0 ||
        this.md.diagIds.length > 0)
    ) {
      return this.decoder.endByteOf(this.cursor);
    }
    return -1;
  }

  get pendingTailKind(): PendingTailKind {
    return this.currentPendingTailKind;
  }

  get pendingTailStartByte(): number {
    return this.currentPendingTailKind === 'NONE'
      ? this.decoder.totalBytes
      : this.currentPendingTailStartByte;
  }

  get openStackDepth(): number {
    return this.jsxStack.length;
  }

  private visitScalar(idx: number): string {
    const ch = this.decoder.charAndRecordLenAt(idx);
    if (ch === '') return '';
    const byteLen = this.decoder.lastScalarByteLen;
    this.lexicalBytesVisited += byteLen;
    if (idx < this.maxVisitedScalar) {
      this.historicalBytesRevisited += byteLen;
    } else {
      this.maxVisitedScalar = idx + 1;
    }
    return ch;
  }

  private atLineStart(idx: number): boolean {
    const minStart = this.decoder.hasBom ? 1 : 0;
    if (idx <= minStart) return true;
    const prev = this.decoder.charAt(idx - 1);
    return prev === '\n' || prev === '\r';
  }

  private checkNodeBudget(span: SourceSpan, blockHint: string | null = null): boolean {
    this.astNodeBudgetCounter += 1;
    if (this.astNodeBudgetCounter > this.limits.maxAstNodes && !this.astNodeLimitHit) {
      this.astNodeLimitHit = true;
      this.diagTable.emit({
        code: 'IUI-E503',
        severity: 'error',
        category: 'limits',
        sourceSpan: span,
        message: `AST node count exceeded maxAstNodes (${this.limits.maxAstNodes})`,
        recoveryAction: 'isolate_block',
        affectedBlock: blockHint,
        recoverable: true,
      });
      return false;
    }
    return !this.astNodeLimitHit;
  }

  private checkTopLevelBudget(): void {
    const totalTop = this.committedTopNodes.length + (this.hasActiveTopConstruct() ? 1 : 0);
    if (totalTop > this.limits.maxTopLevelBlocks && !this.topLevelLimitHit) {
      this.topLevelLimitHit = true;
      this.diagTable.emit({
        code: 'IUI-E503',
        severity: 'error',
        category: 'limits',
        sourceSpan: this.decoder.spanFromBytes(0, this.decoder.totalBytes),
        message: `Top-level block count ${totalTop} exceeds maxTopLevelBlocks (${this.limits.maxTopLevelBlocks})`,
        recoveryAction: 'isolate_block',
        affectedBlock: null,
        recoverable: true,
      });
    }
  }

  private hasActiveTopConstruct(): boolean {
    return (
      (this.md.active && this.md.firstNonTriviaIdx !== -1) ||
      this.activeJs !== null ||
      this.jsxStack.length > 0
    );
  }

  private nextTopIndex(): number {
    return this.committedTopNodes.length;
  }

  private retirePreviousChunkEphemerals(): void {
    if (this.activeEphemerals.length === 0) return;
    for (const eph of this.activeEphemerals) {
      this.diagTable.retireMany(eph.diagIds);
      if (eph.kind === 'pending_node') {
        this.collector.addOp({
          op: 'REMOVE_EPHEMERAL',
          nodeId: eph.nodeId,
          parentNodeId: eph.parentNodeId,
          reason: 'resolved_by_subsequent_stream_bytes',
        });
      }
    }
    this.activeEphemerals = [];
  }

  private ensureMdStarted(idx: number): void {
    if (!this.md.active) {
      this.md.active = true;
      this.md.startIdx = idx;
      this.md.checkedTriviaIdx = idx;
      this.md.flushedEndIdx = idx;
    }
  }

  private markMdNonTrivia(atIdx: number): void {
    this.ensureMdStarted(atIdx);
    if (this.md.firstNonTriviaIdx === -1 || atIdx < this.md.firstNonTriviaIdx) {
      this.md.firstNonTriviaIdx = atIdx;
    }
  }

  private flushAndCommitMd(endIdx: number, isFinal: boolean): void {
    if (!this.md.active || endIdx <= this.md.startIdx) {
      if (this.md.emittedNodeId !== null) {
        this.collector.addOp({
          op: 'REMOVE_EPHEMERAL',
          nodeId: this.md.emittedNodeId,
          parentNodeId: null,
          reason: 'rolled_back_empty_markdown_prefix',
        });
      }
      this.md = this.createEmptyMd();
      return;
    }
    const hasNonWs = this.advanceMdNonTriviaCheck(endIdx);
    if (
      !hasNonWs &&
      !this.md.containsFencedCode &&
      !this.md.containsInlineCode &&
      this.md.escapedRawHtmlCount === 0 &&
      this.md.diagIds.length === 0
    ) {
      if (this.md.emittedNodeId !== null) {
        this.collector.addOp({
          op: 'REMOVE_EPHEMERAL',
          nodeId: this.md.emittedNodeId,
          parentNodeId: null,
          reason: 'rolled_back_whitespace_markdown_prefix',
        });
      }
      this.md = this.createEmptyMd();
      return;
    }

    const tAst = performance.now();
    const span = this.decoder.spanFromIndices(this.md.startIdx, endIdx);
    let raw: string;
    let trailingDeltaText: string | null = null;

    if (!this.md.emittedNodeId || endIdx < this.md.flushedEndIdx) {
      raw = this.decoder.sliceText(this.md.startIdx, endIdx);
    } else {
      if (endIdx > this.md.flushedEndIdx) {
        trailingDeltaText = this.decoder.sliceText(this.md.flushedEndIdx, endIdx);
        this.md.flushedChunks.push(trailingDeltaText);
        this.md.flushedEndIdx = endIdx;
      }
      if (this.md.flushedChunks.length <= 1) {
        raw = this.md.flushedChunks[0] ?? '';
      } else {
        raw = this.md.flushedChunks.join('');
        this.assembledTextJoinBytes += Math.max(0, span.endByte - span.startByte);
      }
    }

    if (hasNonWs) {
      this.analyzer.closeActiveBlockScopeOnProse();
    }
    const topIdx = this.md.emittedNodeId ? this.md.topIndex : this.nextTopIndex();
    const nodeId = this.md.emittedNodeId ?? `doc/md:${topIdx}`;
    if (!this.md.emittedNodeId) {
      this.checkNodeBudget(span);
      this.astNodesCreated += 1;
    } else {
      this.astNodesUpdated += 1;
    }

    const status: CompletionStatus = this.md.syntheticAutoClosed && isFinal ? 'RECOVERABLE' : 'COMMITTED';
    const mdNode: MarkdownNode = {
      type: 'Markdown',
      sourceSpan: span,
      completionStatus: status,
      executionEligibility: 'NOT_APPLICABLE',
      synthetic: false,
      ...(this.md.syntheticAutoClosed ? { syntheticAutoClosed: true } : {}),
      scope: { scopeKind: 'document', scopeId: 'doc', parentScopeId: null },
      identity: {
        nodeId,
        blockId: null,
        parentScopePath: 'doc',
        localKey: null,
        componentType: null,
        stateDeclarationId: null,
      },
      diagnosticRefs: [...this.md.diagIds],
      raw,
      containsFencedCode: this.md.containsFencedCode,
      containsInlineCode: this.md.containsInlineCode,
      escapedRawHtmlCount: this.md.escapedRawHtmlCount,
    };

    this.committedTopNodes.push(mdNode);
    this.checkTopLevelBudget();
    this.diagTable.bindNodeDiagnostics(nodeId, mdNode.diagnosticRefs);

    if (!this.md.emittedNodeId) {
      this.collector.addOp({
        op: 'INSERT_NODE',
        node: {
          nodeId,
          nodeType: 'Markdown',
          parentNodeId: null,
          index: topIdx,
          blockId: null,
          scopeKind: 'document',
          scopeId: 'doc',
          parentScopeId: null,
          parentScopePath: 'doc',
          localKey: null,
          componentName: null,
          synthetic: false,
          ...(this.md.syntheticAutoClosed ? { syntheticAutoClosed: true } : {}),
          completionStatus: status,
          executionEligibility: 'NOT_APPLICABLE',
          sourceSpan: span,
          initialText: raw,
          containsFencedCode: mdNode.containsFencedCode,
          containsInlineCode: mdNode.containsInlineCode,
          escapedRawHtmlCount: mdNode.escapedRawHtmlCount,
        },
      });
    } else {
      // Handle case where dangerous `<script>` truncated trailing `<scr` that was previously previewed, OR append new delta!
      if (endIdx < this.md.flushedEndIdx) {
        this.collector.addOp({
          op: 'REPLACE_EPHEMERAL',
          targetNodeId: nodeId,
          replacement: {
            nodeId,
            nodeType: 'Markdown',
            parentNodeId: null,
            index: topIdx,
            blockId: null,
            scopeKind: 'document',
            scopeId: 'doc',
            parentScopeId: null,
            parentScopePath: 'doc',
            localKey: null,
            componentName: null,
            synthetic: false,
            ...(this.md.syntheticAutoClosed ? { syntheticAutoClosed: true } : {}),
            completionStatus: status,
            executionEligibility: 'NOT_APPLICABLE',
            sourceSpan: span,
            initialText: raw,
            containsFencedCode: mdNode.containsFencedCode,
            containsInlineCode: mdNode.containsInlineCode,
            escapedRawHtmlCount: mdNode.escapedRawHtmlCount,
          },
        });
      } else {
        if (trailingDeltaText !== null && trailingDeltaText.length > 0) {
          this.collector.addOp({
            op: 'APPEND_TEXT',
            nodeId,
            deltaText: trailingDeltaText,
            sourceSpan: span,
            completionStatus: status,
            syntheticAutoClosed: this.md.syntheticAutoClosed,
            containsFencedCode: mdNode.containsFencedCode,
            containsInlineCode: mdNode.containsInlineCode,
            escapedRawHtmlCount: mdNode.escapedRawHtmlCount,
          });
        }
        this.collector.addOp({
          op: 'CONFIRM_CLOSE',
          nodeId,
          completionStatus: status,
          executionEligibility: 'NOT_APPLICABLE',
          sourceSpan: span,
        });
      }
    }

    const progDelta = this.codegen.upsertComponentNodeInstruction({
      node: mdNode,
      parentNodeId: null,
      ordinalIndex: topIdx,
      contract: null,
      blockScope: null,
      analyzer: this.analyzer,
    });
    this.collector.mergeProgramDelta(progDelta);

    this.md = this.createEmptyMd();
    this.astBuildUpdateMs += performance.now() - tAst;
  }

  private emitStreamingMdPreviewUpTo(previewEndIdx: number, tailStatus: CompletionStatus, synthClosed: boolean, extraFence: boolean, extraInline: boolean): void {
    if (!this.md.active || previewEndIdx <= this.md.startIdx) return;
    const hasMeaningful =
      this.advanceMdNonTriviaCheck(previewEndIdx) ||
      extraFence ||
      extraInline ||
      this.md.containsFencedCode ||
      this.md.containsInlineCode ||
      this.md.escapedRawHtmlCount > 0 ||
      this.md.diagIds.length > 0;
    if (!hasMeaningful) return;

    const span = this.decoder.spanFromIndices(this.md.startIdx, previewEndIdx);
    if (!this.md.emittedNodeId) {
      const topIdx = this.nextTopIndex();
      const nodeId = `doc/md:${topIdx}`;
      this.md.topIndex = topIdx;
      this.md.emittedNodeId = nodeId;
      this.md.flushedEndIdx = previewEndIdx;
      this.md.lastEmittedStatus = tailStatus;
      this.checkNodeBudget(span);
      this.astNodesCreated += 1;
      const text = this.decoder.sliceText(this.md.startIdx, previewEndIdx);
      this.md.flushedChunks = [text];
      this.collector.addOp({
        op: 'INSERT_NODE',
        node: {
          nodeId,
          nodeType: 'Markdown',
          parentNodeId: null,
          index: topIdx,
          blockId: null,
          scopeKind: 'document',
          scopeId: 'doc',
          parentScopeId: null,
          parentScopePath: 'doc',
          localKey: null,
          componentName: null,
          synthetic: false,
          ...(synthClosed ? { syntheticAutoClosed: true } : {}),
          completionStatus: tailStatus,
          executionEligibility: 'NOT_APPLICABLE',
          sourceSpan: span,
          initialText: text,
          containsFencedCode: this.md.containsFencedCode || extraFence,
          containsInlineCode: this.md.containsInlineCode || extraInline,
          escapedRawHtmlCount: this.md.escapedRawHtmlCount,
        },
      });
      this.diagTable.bindNodeDiagnostics(nodeId, this.md.diagIds);
    } else if (previewEndIdx > this.md.flushedEndIdx) {
      const deltaText = this.decoder.sliceText(this.md.flushedEndIdx, previewEndIdx);
      this.md.flushedChunks.push(deltaText);
      this.md.flushedEndIdx = previewEndIdx;
      this.md.lastEmittedStatus = tailStatus;
      this.astNodesUpdated += 1;
      this.collector.addOp({
        op: 'APPEND_TEXT',
        nodeId: this.md.emittedNodeId,
        deltaText,
        sourceSpan: span,
        completionStatus: tailStatus,
        syntheticAutoClosed: synthClosed,
        containsFencedCode: this.md.containsFencedCode || extraFence,
        containsInlineCode: this.md.containsInlineCode || extraInline,
        escapedRawHtmlCount: this.md.escapedRawHtmlCount,
      });
      this.diagTable.bindNodeDiagnostics(this.md.emittedNodeId, this.md.diagIds);
    } else if (this.md.lastEmittedStatus !== tailStatus) {
      this.md.lastEmittedStatus = tailStatus;
      this.astNodesUpdated += 1;
      this.collector.addOp({
        op: 'UPDATE_ATTRIBUTES',
        nodeId: this.md.emittedNodeId,
        completionStatus: tailStatus,
        syntheticAutoClosed: synthClosed,
        sourceSpan: span,
        containsFencedCode: this.md.containsFencedCode || extraFence,
        containsInlineCode: this.md.containsInlineCode || extraInline,
        escapedRawHtmlCount: this.md.escapedRawHtmlCount,
      });
      this.diagTable.bindNodeDiagnostics(this.md.emittedNodeId, this.md.diagIds);
    }
  }

  private emitTopLevelErrorNode(errorCode: 'IUI-E102' | 'IUI-E203' | 'IUI-E405' | 'IUI-E502', recoveryAction: string, startIdx: number, endIdx: number, diagIds: readonly number[]): void {
    const tAst = performance.now();
    this.analyzer.closeActiveBlockScopeOnError();
    const topIdx = this.nextTopIndex();
    const span = this.decoder.spanFromIndices(startIdx, endIdx);
    const nodeId = `doc/error:${topIdx}`;
    const rawSnippetRedacted = `[redacted:${span.endByte - span.startByte}B]`;
    this.astNodesCreated += 1;

    const errNode: ErrorNode = {
      type: 'ErrorNode',
      errorCode,
      recoveryAction,
      rawSnippetRedacted,
      sourceSpan: span,
      completionStatus: 'RECOVERABLE',
      executionEligibility: 'BLOCKED_INVALID',
      synthetic: false,
      scope: { scopeKind: 'document', scopeId: 'doc', parentScopeId: null },
      identity: {
        nodeId,
        blockId: `error:${topIdx}`,
        parentScopePath: 'doc',
        localKey: null,
        componentType: null,
        stateDeclarationId: null,
      },
      diagnosticRefs: [...diagIds],
    };
    this.committedTopNodes.push(errNode);
    this.checkTopLevelBudget();
    this.diagTable.bindNodeDiagnostics(nodeId, diagIds);

    this.collector.addOp({
      op: 'INSERT_NODE',
      node: {
        nodeId,
        nodeType: 'ErrorNode',
        parentNodeId: null,
        index: topIdx,
        blockId: `error:${topIdx}`,
        scopeKind: 'document',
        scopeId: 'doc',
        parentScopeId: null,
        parentScopePath: 'doc',
        localKey: null,
        componentName: null,
        synthetic: false,
        completionStatus: 'RECOVERABLE',
        executionEligibility: 'BLOCKED_INVALID',
        sourceSpan: span,
        errorMeta: {
          errorCode,
          recoveryAction,
          rawSnippetRedacted,
        },
      },
    });
    const progDelta = this.codegen.upsertComponentNodeInstruction({
      node: errNode,
      parentNodeId: null,
      ordinalIndex: topIdx,
      contract: null,
      blockScope: null,
      analyzer: this.analyzer,
    });
    this.collector.mergeProgramDelta(progDelta);
    this.astBuildUpdateMs += performance.now() - tAst;
  }

  private matchFenceOpenOnLine(startIdx: number, lineEndIdx: number): { fenceChar: '`' | '~'; fenceLen: number; afterInfoLineIdx: number } | null {
    if (!this.atLineStart(startIdx)) return null;
    const N = this.decoder.length;
    let i = startIdx;
    let indent = 0;
    while (i < lineEndIdx && this.decoder.charAt(i) === ' ' && indent < 3) {
      i += 1;
      indent += 1;
    }
    if (i >= lineEndIdx) return null;
    const ch = this.decoder.charAt(i);
    if (ch !== '`' && ch !== '~') return null;
    let count = 0;
    while (i + count < lineEndIdx && this.decoder.charAt(i + count) === ch) {
      count += 1;
    }
    if (count < 3) return null;
    if (ch === '`') {
      for (let k = i + count; k < lineEndIdx; k += 1) {
        if (this.decoder.charAt(k) === '`') return null;
      }
    }
    let after = lineEndIdx;
    if (after < N && this.decoder.charAt(after) === '\r' && after + 1 < N && this.decoder.charAt(after + 1) === '\n') {
      after += 2;
    } else if (after < N && isLineBreak(this.decoder.charAt(after))) {
      after += 1;
    }
    return { fenceChar: ch, fenceLen: count, afterInfoLineIdx: after };
  }

  private matchFenceCloseOnLine(startIdx: number, lineEndIdx: number, fenceChar: '`' | '~', minLen: number): number {
    if (!this.atLineStart(startIdx)) return -1;
    const N = this.decoder.length;
    let i = startIdx;
    let indent = 0;
    while (i < lineEndIdx && this.decoder.charAt(i) === ' ' && indent < 3) {
      i += 1;
      indent += 1;
    }
    let count = 0;
    while (i + count < lineEndIdx && this.decoder.charAt(i + count) === fenceChar) {
      count += 1;
    }
    if (count < minLen) return -1;
    let j = i + count;
    while (j < lineEndIdx && isHSpace(this.decoder.charAt(j))) {
      j += 1;
    }
    if (j < lineEndIdx) return -1; // non-space chars after closing fence on same line -> NOT a valid close!
    if (j < N && this.decoder.charAt(j) === '\r' && j + 1 < N && this.decoder.charAt(j + 1) === '\n') {
      return j + 2;
    }
    if (j < N && isLineBreak(this.decoder.charAt(j))) {
      return j + 1;
    }
    return j;
  }

  private matchTrailingPartialDelimiter(idx: number, N: number, isStreaming: boolean): boolean {
    if (!isStreaming) return false;
    const rem = N - idx;
    if (rem <= 0 || rem > 5) return false;
    const tail = this.decoder.sliceText(idx, N);
    return (
      tail === ':' ||
      tail === '::' ||
      tail === ':::' ||
      tail === ':::j' ||
      tail === ':::js' ||
      tail === '<'
    );
  }

  // -------------------- JSX Stack Helpers --------------------

  private ensureParentFrameEmitted(frame: OpenJsxFrame): void {
    if (frame.emittedNodeId) return;
    const parentFrame = this.findParentFrameOf(frame);
    if (parentFrame && !parentFrame.emittedNodeId) {
      this.ensureParentFrameEmitted(parentFrame);
    }
    const parentNodeId = parentFrame ? parentFrame.nodeId : null;
    const span = this.decoder.spanFromIndices(frame.startIdx, this.cursor);
    frame.emittedNodeId = frame.nodeId;
    this.astNodesCreated += 1;

    if (frame.transientAutoCloseDiagId === null) {
      frame.transientAutoCloseDiagId = this.diagTable.emit(
        {
          code: 'IUI-I003',
          severity: 'info',
          category: 'streaming',
          sourceSpan: this.decoder.spanFromIndices(this.cursor, this.cursor),
          message: frame.isFragment
            ? 'Synthetically auto-closed JSXFragment during streaming preview'
            : frame.openTagClosed
              ? `Synthetically auto-closed <${frame.componentName}> during streaming preview`
              : `Synthetically auto-closed incomplete opening tag <${frame.componentName}> during streaming`,
          recoveryAction: 'auto_close_preview',
          affectedBlock: frame.scopeId,
          recoverable: true,
        },
        true,
      );
    }

    const status = this.computeFrameStatus(frame, true, true);
    const elig = this.computeFrameEligibility(frame, status);

    if (frame.isFragment) {
      this.collector.addOp({
        op: 'INSERT_NODE',
        node: {
          nodeId: frame.nodeId,
          nodeType: 'JSXFragment',
          parentNodeId,
          index: frame.ordinalIdx,
          blockId: frame.scopeId,
          scopeKind: 'jsx_local',
          scopeId: frame.scopeId,
          parentScopeId: 'doc',
          parentScopePath: frame.parentScopePath,
          localKey: frame.localKey,
          componentName: 'Fragment',
          synthetic: false,
          syntheticAutoClosed: true,
          completionStatus: status,
          executionEligibility: elig,
          sourceSpan: span,
        },
      });
    } else {
      this.collector.addOp({
        op: 'INSERT_NODE',
        node: {
          nodeId: frame.nodeId,
          nodeType: 'JSXElement',
          parentNodeId,
          index: frame.ordinalIdx,
          blockId: frame.scopeId,
          scopeKind: 'jsx_local',
          scopeId: frame.scopeId,
          parentScopeId: 'doc',
          parentScopePath: frame.parentScopePath,
          localKey: frame.localKey,
          componentName: frame.componentName,
          selfClosing: frame.selfClosing,
          synthetic: false,
          syntheticAutoClosed: true,
          completionStatus: status,
          executionEligibility: elig,
          sourceSpan: span,
          attributes: frame.attributes.length === 0 ? [] : [...frame.attributes],
          events: frame.events.length === 0 ? [] : [...frame.events],
        },
      });
    }
    this.diagTable.bindNodeDiagnostics(frame.nodeId, [
      ...frame.diagIds,
      ...(frame.transientAutoCloseDiagId !== null ? [frame.transientAutoCloseDiagId] : []),
    ]);
  }

  private findParentFrameOf(target: OpenJsxFrame): OpenJsxFrame | null {
    const idx = this.jsxStack.indexOf(target);
    return idx > 0 ? this.jsxStack[idx - 1] : null;
  }

  private computeFrameHasError(frame: OpenJsxFrame): boolean {
    return this.analyzer.hasErrorDiag(frame.diagIds) || frame.childRejectedOrErrorCount > 0;
  }

  private computeFrameStatus(
    frame: OpenJsxFrame,
    syntheticAutoClosed: boolean,
    isStreaming: boolean,
    extraPendingAttr = false,
  ): CompletionStatus {
    const hasErr = this.computeFrameHasError(frame);
    if (hasErr) {
      return isStreaming ? 'RECOVERABLE' : 'REJECTED';
    }
    const hasPendingOrPreview =
      syntheticAutoClosed ||
      !frame.openTagClosed ||
      extraPendingAttr ||
      frame.attributes.some((a) => a.completionStatus === 'PENDING') ||
      frame.events.some((e) => e.completionStatus === 'PENDING') ||
      frame.committedChildren.some(
        (c) => c.completionStatus === 'PENDING' || c.completionStatus === 'PREVIEWABLE',
      );
    return hasPendingOrPreview ? 'PREVIEWABLE' : 'COMMITTED';
  }

  private computeFrameEligibility(
    frame: OpenJsxFrame,
    status: CompletionStatus,
    extraDeferred = false,
  ): ExecutionEligibility {
    const hasErr = this.computeFrameHasError(frame);
    if (hasErr) return 'BLOCKED_INVALID';
    if (frame.isFragment) {
      return status === 'COMMITTED' ? 'ELIGIBLE' : 'DEFERRED_INCOMPLETE';
    }
    const hasDeferred =
      extraDeferred ||
      frame.childDeferredExprCount > 0 ||
      frame.attributes.some((a) => a.executionEligibility === 'DEFERRED_INCOMPLETE') ||
      frame.events.some((e) => e.executionEligibility === 'DEFERRED_INCOMPLETE');
    return hasDeferred ? 'DEFERRED_INCOMPLETE' : 'ELIGIBLE';
  }

  private finalizeFrameTextRun(
    frame: OpenJsxFrame,
    endIdx: number,
    deferPatchEmission = false,
  ): (() => void) | null {
    if (frame.textRunStartIdx === -1) return null;
    const startIdx = frame.textRunStartIdx;
    const allWs = frame.textRunAllWhitespace;
    const hasLb = frame.textRunHasLineBreak;
    const emittedId = frame.textRunEmittedNodeId;
    const flushedEnd = frame.textRunFlushedEndIdx;
    const ord = frame.textRunOrdinalIdx;
    const prevChunks = frame.textRunChunks;

    frame.textRunStartIdx = -1;
    frame.textRunAllWhitespace = true;
    frame.textRunFirstVisibleIdx = -1;
    frame.textRunHasLineBreak = false;
    frame.textRunEmittedNodeId = null;
    frame.textRunOrdinalIdx = -1;
    frame.textRunFlushedEndIdx = -1;
    frame.textRunChunks = [];

    if (endIdx <= startIdx || (allWs && hasLb)) {
      return null; // pure JSX indentation whitespace dropped cleanly!
    }

    const span = this.decoder.spanFromIndices(startIdx, endIdx);
    let rawText: string;
    let trailingDelta: string | null = null;
    if (!emittedId) {
      rawText = this.decoder.sliceText(startIdx, endIdx);
    } else {
      if (endIdx > flushedEnd) {
        trailingDelta = this.decoder.sliceText(flushedEnd, endIdx);
        prevChunks.push(trailingDelta);
      }
      if (prevChunks.length <= 1) {
        rawText = prevChunks[0] ?? '';
      } else {
        rawText = prevChunks.join('');
        this.assembledTextJoinBytes += Math.max(0, span.endByte - span.startByte);
      }
    }

    const cIdx = emittedId ? ord : frame.childOrdinalCounter++;
    const nodeId = emittedId ?? `${frame.nodeId}/Text:${cIdx}`;

    if (!emittedId) {
      this.checkNodeBudget(span, frame.scopeId);
      this.astNodesCreated += 1;
    } else {
      this.astNodesUpdated += 1;
    }

    const textNode: TextNode = {
      type: 'Text',
      value: rawText,
      sourceSpan: span,
      completionStatus: 'COMMITTED',
      executionEligibility: 'NOT_APPLICABLE',
      synthetic: false,
      scope: frame.jsxLocalScope,
      identity: {
        nodeId,
        blockId: frame.scopeId,
        parentScopePath: frame.nodeId,
        localKey: null,
        componentType: null,
        stateDeclarationId: null,
      },
      diagnosticRefs: EMPTY_NUM_REFS,
    };
    frame.committedChildren.push(textNode);

    if (!deferPatchEmission) {
      this.ensureParentFrameEmitted(frame);
      if (!emittedId) {
        this.collector.addOp({
          op: 'INSERT_NODE',
          node: {
            nodeId,
            nodeType: 'Text',
            parentNodeId: frame.nodeId,
            index: cIdx,
            blockId: frame.scopeId,
            scopeKind: 'jsx_local',
            scopeId: frame.scopeId,
            parentScopeId: 'doc',
            parentScopePath: frame.nodeId,
            localKey: null,
            componentName: null,
            synthetic: false,
            completionStatus: 'COMMITTED',
            executionEligibility: 'NOT_APPLICABLE',
            sourceSpan: span,
            initialText: rawText,
          },
        });
        this.collector.addComponentInstruction(
          this.codegen.registerTextNodeInstruction({
            nodeId,
            blockId: frame.scopeId,
            scopeId: frame.scopeId,
            parentNodeId: frame.nodeId,
            ordinalIndex: cIdx,
            completionStatus: 'COMMITTED',
            sourceSpan: span,
          }),
        );
      } else {
        if (trailingDelta !== null && trailingDelta.length > 0) {
          this.collector.addOp({
            op: 'APPEND_TEXT',
            nodeId,
            deltaText: trailingDelta,
            sourceSpan: span,
            completionStatus: 'COMMITTED',
          });
        }
        this.codegen.updateTextNodeInstructionSpanInPlace(nodeId, span, 'COMMITTED');
      }
      return null;
    }

    return (): void => {
      this.ensureParentFrameEmitted(frame);
      if (!emittedId) {
        this.collector.addOp({
          op: 'INSERT_NODE',
          node: {
            nodeId,
            nodeType: 'Text',
            parentNodeId: frame.nodeId,
            index: cIdx,
            blockId: frame.scopeId,
            scopeKind: 'jsx_local',
            scopeId: frame.scopeId,
            parentScopeId: 'doc',
            parentScopePath: frame.nodeId,
            localKey: null,
            componentName: null,
            synthetic: false,
            completionStatus: 'COMMITTED',
            executionEligibility: 'NOT_APPLICABLE',
            sourceSpan: span,
            initialText: rawText,
          },
        });
        this.collector.addComponentInstruction(
          this.codegen.registerTextNodeInstruction({
            nodeId,
            blockId: frame.scopeId,
            scopeId: frame.scopeId,
            parentNodeId: frame.nodeId,
            ordinalIndex: cIdx,
            completionStatus: 'COMMITTED',
            sourceSpan: span,
          }),
        );
      } else {
        if (trailingDelta !== null && trailingDelta.length > 0) {
          this.collector.addOp({
            op: 'APPEND_TEXT',
            nodeId,
            deltaText: trailingDelta,
            sourceSpan: span,
            completionStatus: 'COMMITTED',
          });
        }
        this.codegen.updateTextNodeInstructionSpanInPlace(nodeId, span, 'COMMITTED');
      }
    };
  }

  private flushStreamingFrameTextRunDelta(frame: OpenJsxFrame, upToIdx: number): void {
    if (frame.textRunStartIdx === -1 || upToIdx <= frame.textRunStartIdx) return;
    if (frame.textRunAllWhitespace) {
      // Do NOT assign permanent childOrdinalCounter while still pure whitespace (newline may follow!)
      return;
    }
    this.ensureParentFrameEmitted(frame);
    const span = this.decoder.spanFromIndices(frame.textRunStartIdx, upToIdx);
    if (!frame.textRunEmittedNodeId) {
      const cIdx = frame.childOrdinalCounter++;
      const nodeId = `${frame.nodeId}/Text:${cIdx}`;
      frame.textRunOrdinalIdx = cIdx;
      frame.textRunEmittedNodeId = nodeId;
      frame.textRunFlushedEndIdx = upToIdx;
      this.checkNodeBudget(span, frame.scopeId);
      this.astNodesCreated += 1;
      const initialText = this.decoder.sliceText(frame.textRunStartIdx, upToIdx);
      frame.textRunChunks = [initialText];
      this.collector.addOp({
        op: 'INSERT_NODE',
        node: {
          nodeId,
          nodeType: 'Text',
          parentNodeId: frame.nodeId,
          index: cIdx,
          blockId: frame.scopeId,
          scopeKind: 'jsx_local',
          scopeId: frame.scopeId,
          parentScopeId: 'doc',
          parentScopePath: frame.nodeId,
          localKey: null,
          componentName: null,
          synthetic: false,
          completionStatus: 'COMMITTED',
          executionEligibility: 'NOT_APPLICABLE',
          sourceSpan: span,
          initialText,
        },
      });
      this.collector.addComponentInstruction(
        this.codegen.registerTextNodeInstruction({
          nodeId,
          blockId: frame.scopeId,
          scopeId: frame.scopeId,
          parentNodeId: frame.nodeId,
          ordinalIndex: cIdx,
          completionStatus: 'COMMITTED',
          sourceSpan: span,
        }),
      );
    } else if (upToIdx > frame.textRunFlushedEndIdx) {
      const deltaText = this.decoder.sliceText(frame.textRunFlushedEndIdx, upToIdx);
      frame.textRunChunks.push(deltaText);
      frame.textRunFlushedEndIdx = upToIdx;
      this.astNodesUpdated += 1;
      this.collector.addOp({
        op: 'APPEND_TEXT',
        nodeId: frame.textRunEmittedNodeId,
        deltaText,
        sourceSpan: span,
        completionStatus: 'COMMITTED',
      });
      this.codegen.updateTextNodeInstructionSpanInPlace(
        frame.textRunEmittedNodeId,
        span,
        'COMMITTED',
      );
    }
  }

  private attachCompletedAttributeToFrame(
    frame: OpenJsxFrame,
    rawAttr: {
      name: string;
      valueKind: 'string' | 'boolean_shorthand' | 'expression';
      literalValue: string | boolean | null;
      exprRaw: string | null;
      exprStartIdx: number;
      exprEndIdx: number;
      sourceSpan: SourceSpan;
      lexerDiagIds: number[];
    },
  ): void {
    const scopeId = frame.scopeId;
    const compName = frame.componentName;
    const aDiags: number[] = rawAttr.lexerDiagIds.length === 0 ? [] : [...rawAttr.lexerDiagIds];

    for (let di = 0; di < aDiags.length; di += 1) {
      const d = this.diagTable.get(aDiags[di]);
      if (d && d.affectedBlock === null) d.affectedBlock = scopeId;
    }

    if (frame.seenPropNames?.has(rawAttr.name)) {
      aDiags.push(
        this.diagTable.emit({
          code: 'IUI-E205',
          severity: 'error',
          category: 'component',
          sourceSpan: rawAttr.sourceSpan,
          message: `Duplicate attribute "${rawAttr.name}" on <${compName}>`,
          recoveryAction: 'drop_prop',
          affectedBlock: scopeId,
          recoverable: true,
        }),
      );
    } else {
      if (frame.seenPropNames === null) frame.seenPropNames = new Set();
      frame.seenPropNames.add(rawAttr.name);
      if (rawAttr.name === 'bind') {
        frame.hasInteractiveSubtree = true;
        this.hasSeenInteractiveSubtree = true;
      }
    }

    // Handle `key` attribute & dynamic re-anchoring if `key` arrived after earlier attributes in the same open tag
    if (rawAttr.name === 'key') {
      const newLocalKey =
        rawAttr.valueKind === 'string'
          ? String(rawAttr.literalValue ?? '')
          : rawAttr.valueKind === 'expression' && rawAttr.exprRaw !== null
            ? `expr:${rawAttr.exprRaw.trim()}`
            : null;

      if (newLocalKey !== null && frame.localKey !== newLocalKey) {
        const oldNodeId = frame.nodeId;
        frame.localKey = newLocalKey;
        frame.nodeId = `${frame.parentScopePath}/${compName}:${newLocalKey}`;
        this.reanchorOpenTagAttributeIdentities(frame, oldNodeId, frame.nodeId);
      }

      let exprNode = undefined;
      if (rawAttr.valueKind === 'expression' && rawAttr.exprRaw !== null) {
        const r = this.analyzer.analyzeClosedJsxExpression(
          rawAttr.exprRaw,
          rawAttr.exprStartIdx,
          rawAttr.exprEndIdx,
          rawAttr.sourceSpan,
          frame.blockScope,
          frame.nodeId,
          `${frame.nodeId}:attr:key`,
          'PURE_PROP',
        );
        exprNode = r.exprNode;
        if (r.estree) {
          if (frame.exprEstreeMap === null) frame.exprEstreeMap = new Map();
          frame.exprEstreeMap.set(exprNode.identity.nodeId, r.estree);
        }
        aDiags.push(...r.diagIds);
      }

      const hasErr = this.analyzer.hasErrorDiag(aDiags);
      frame.attributes.push({
        type: 'Attribute',
        name: 'key',
        valueKind: rawAttr.valueKind,
        ...(rawAttr.valueKind === 'string' ? { literalValue: rawAttr.literalValue } : {}),
        ...(exprNode ? { expression: exprNode } : {}),
        sourceSpan: rawAttr.sourceSpan,
        completionStatus: hasErr ? 'REJECTED' : 'COMMITTED',
        executionEligibility: exprNode ? exprNode.executionEligibility : 'NOT_APPLICABLE',
        synthetic: false,
        scope: frame.jsxLocalScope,
        identity: {
          nodeId: `${frame.nodeId}:attr:key`,
          blockId: scopeId,
          parentScopePath: frame.nodeId,
          localKey: null,
          componentType: compName,
          stateDeclarationId: null,
        },
        diagnosticRefs: aDiags.length === 0 ? EMPTY_NUM_REFS : aDiags,
      });
      if (aDiags.length > 0) frame.diagIds.push(...aDiags);
      this.syncOpenFrameAttributesPatch(frame);
      return;
    }

    if (this.analyzer.registry.disallowedUniversalProps.has(rawAttr.name)) {
      aDiags.push(
        this.diagTable.emit({
          code: 'IUI-E204',
          severity: 'error',
          category: 'security',
          sourceSpan: rawAttr.sourceSpan,
          message: `Disallowed universal prop "${rawAttr.name}" on <${compName}>`,
          recoveryAction: 'drop_prop',
          affectedBlock: scopeId,
          recoverable: true,
        }),
      );
    }

    if (/^on[A-Z]/.test(rawAttr.name)) {
      const evDef = frame.contract ? frame.contract.eventsByName.get(rawAttr.name) ?? null : null;
      if (!evDef && !this.analyzer.registry.disallowedUniversalProps.has(rawAttr.name)) {
        aDiags.push(
          this.diagTable.emit({
            code: 'IUI-E206',
            severity: 'error',
            category: 'component',
            sourceSpan: rawAttr.sourceSpan,
            message: `Event "${rawAttr.name}" is not declared on <${compName}>`,
            recoveryAction: 'disable_event',
            affectedBlock: scopeId,
            recoverable: true,
          }),
        );
      }

      if (rawAttr.valueKind !== 'expression' || rawAttr.exprRaw === null) {
        aDiags.push(
          this.diagTable.emit({
            code: 'IUI-E206',
            severity: 'error',
            category: 'component',
            sourceSpan: rawAttr.sourceSpan,
            message: `Event "${rawAttr.name}" on <${compName}> must use a {function} expression, not a literal`,
            recoveryAction: 'disable_event',
            affectedBlock: scopeId,
            recoverable: true,
          }),
        );
        frame.events.push({
          type: 'EventBinding',
          eventName: rawAttr.name,
          handlerKind: 'invalid',
          expression: {
            type: 'Expression',
            raw: String(rawAttr.literalValue ?? ''),
            estreeKind: 'Literal',
            referencedIdentifiers: [],
            containsJsx: false,
            sourceSpan: rawAttr.sourceSpan,
            completionStatus: 'REJECTED',
            executionEligibility: 'BLOCKED_INVALID',
            synthetic: false,
            scope: { scopeKind: 'jsx_local', scopeId, parentScopeId: 'doc' },
            identity: {
              nodeId: `${frame.nodeId}:eventExpr:${rawAttr.name}`,
              blockId: scopeId,
              parentScopePath: frame.nodeId,
              localKey: null,
              componentType: compName,
              stateDeclarationId: null,
            },
            diagnosticRefs: aDiags,
          },
          sourceSpan: rawAttr.sourceSpan,
          completionStatus: 'REJECTED',
          executionEligibility: 'BLOCKED_INVALID',
          synthetic: false,
          scope: { scopeKind: 'jsx_local', scopeId, parentScopeId: 'doc' },
          identity: {
            nodeId: `${frame.nodeId}:event:${rawAttr.name}`,
            blockId: scopeId,
            parentScopePath: frame.nodeId,
            localKey: null,
            componentType: compName,
            stateDeclarationId: null,
          },
          diagnosticRefs: aDiags,
        });
        frame.diagIds.push(...aDiags);
        this.syncOpenFrameAttributesPatch(frame);
        return;
      }

      const exprNodeId = `${frame.nodeId}:eventExpr:${rawAttr.name}`;
      const r = this.analyzer.analyzeClosedJsxExpression(
        rawAttr.exprRaw,
        rawAttr.exprStartIdx,
        rawAttr.exprEndIdx,
        rawAttr.sourceSpan,
        frame.blockScope,
        frame.nodeId,
        exprNodeId,
        'EVENT_HANDLER',
      );
      if (r.estree) {
        if (frame.exprEstreeMap === null) frame.exprEstreeMap = new Map();
        frame.exprEstreeMap.set(exprNodeId, r.estree);
      }
      frame.hasInteractiveSubtree = true;
      this.hasSeenInteractiveSubtree = true;
      aDiags.push(...r.diagIds);

      let handlerKind: 'arrow_function' | 'function_reference' | 'invalid' = 'invalid';
      if (r.estree) {
        if (r.estree.type === 'ArrowFunctionExpression' || r.estree.type === 'FunctionExpression') {
          handlerKind = 'arrow_function';
        } else if (r.estree.type === 'Identifier') {
          const sym = this.analyzer.lookupSymbol(String(r.estree.name), [], frame.blockScope);
          if (sym && sym.info.kind === 'function') handlerKind = 'function_reference';
        }
      }
      if (handlerKind === 'invalid' && r.estree) {
        aDiags.push(
          this.diagTable.emit({
            code: 'IUI-E206',
            severity: 'error',
            category: 'component',
            sourceSpan: rawAttr.sourceSpan,
            message: `Event "${rawAttr.name}" must be an arrow function, function expression, or declared function identifier (found "${r.estree.type}")`,
            recoveryAction: 'disable_event',
            affectedBlock: scopeId,
            recoverable: true,
          }),
        );
      }

      const evHasErr = aDiags.length > 0 && this.analyzer.hasErrorDiag(aDiags);
      frame.events.push({
        type: 'EventBinding',
        eventName: rawAttr.name,
        handlerKind,
        expression: r.exprNode,
        sourceSpan: rawAttr.sourceSpan,
        completionStatus: evHasErr ? 'REJECTED' : 'COMMITTED',
        executionEligibility: evHasErr ? 'BLOCKED_INVALID' : 'ELIGIBLE',
        synthetic: false,
        scope: frame.jsxLocalScope,
        identity: {
          nodeId: `${frame.nodeId}:event:${rawAttr.name}`,
          blockId: scopeId,
          parentScopePath: frame.nodeId,
          localKey: null,
          componentType: compName,
          stateDeclarationId: null,
        },
        diagnosticRefs: aDiags.length === 0 ? EMPTY_NUM_REFS : aDiags,
      });
      if (aDiags.length > 0) frame.diagIds.push(...aDiags);
      this.syncOpenFrameAttributesPatch(frame);
      return;
    }

    // Regular attribute
    const propDef = frame.contract ? frame.contract.propsByName.get(rawAttr.name) ?? null : null;
    if (
      frame.contract &&
      !propDef &&
      !this.analyzer.registry.disallowedUniversalProps.has(rawAttr.name)
    ) {
      aDiags.push(
        this.diagTable.emit({
          code: 'IUI-E204',
          severity: 'error',
          category: 'component',
          sourceSpan: rawAttr.sourceSpan,
          message: `Unknown prop "${rawAttr.name}" on <${compName}>`,
          recoveryAction: 'drop_prop',
          affectedBlock: scopeId,
          recoverable: true,
        }),
      );
    }

    let exprNode = undefined;
    let exprEstree: EstreeLikeNode | null = null;
    if (rawAttr.valueKind === 'expression' && rawAttr.exprRaw !== null) {
      const exprNodeId = `${frame.nodeId}:attrExpr:${rawAttr.name}`;
      const r = this.analyzer.analyzeClosedJsxExpression(
        rawAttr.exprRaw,
        rawAttr.exprStartIdx,
        rawAttr.exprEndIdx,
        rawAttr.sourceSpan,
        frame.blockScope,
        frame.nodeId,
        exprNodeId,
        'PURE_PROP',
      );
      exprNode = r.exprNode;
      exprEstree = r.estree;
      if (r.estree) {
        if (frame.exprEstreeMap === null) frame.exprEstreeMap = new Map();
        frame.exprEstreeMap.set(exprNodeId, r.estree);
      }
      aDiags.push(...r.diagIds);
    }

    let staticTypeStatus: StaticTypeStatus = 'NOT_APPLICABLE';
    if (propDef) {
      let inferred: InferredStaticType | null = null;
      if (rawAttr.valueKind === 'string') {
        inferred = { kind: 'string', literalValue: String(rawAttr.literalValue ?? '') };
      } else if (rawAttr.valueKind === 'boolean_shorthand') {
        inferred = { kind: 'boolean', literalValue: true };
      } else if (rawAttr.valueKind === 'expression' && exprEstree) {
        inferred = inferStaticExprType(exprEstree, (nm) =>
          this.analyzer.lookupSymbol(nm, [], frame.blockScope),
        );
      }
      if (inferred) {
        const typeRes = validatePropStaticType(propDef, frame.contract, inferred);
        staticTypeStatus = typeRes.status;
        if (typeRes.status === 'STATIC_INVALID') {
          const diagCode = typeRes.code ?? 'IUI-E204';
          const isUrlViolation =
            propDef.valueType === 'resource_handle' &&
            inferred.kind === 'string' &&
            hasForbiddenExternalUrl(inferred.literalValue ?? '');
          aDiags.push(
            this.diagTable.emit({
              code: diagCode,
              severity: 'error',
              category:
                diagCode === 'IUI-E304'
                  ? 'state'
                  : diagCode === 'IUI-E406'
                    ? 'resource'
                    : 'component',
              sourceSpan: rawAttr.sourceSpan,
              message: isUrlViolation
                ? `Prop "${rawAttr.name}" on <${compName}> forbids external URL "${String(inferred.literalValue ?? '')}"; bind a resource() handle`
                : `${typeRes.reason ?? 'Static type error'} on <${compName}>`,
              recoveryAction:
                diagCode === 'IUI-E304' || diagCode === 'IUI-E406' ? 'isolate_node' : 'drop_prop',
              affectedBlock: scopeId,
              recoverable: true,
            }),
          );
        }
      }
    }

    const attrHasErr = aDiags.length > 0 && this.analyzer.hasErrorDiag(aDiags);
    const attrIdentity: AttributeNode['identity'] = {
      nodeId: `${frame.nodeId}:attr:${rawAttr.name}`,
      blockId: scopeId,
      parentScopePath: frame.nodeId,
      localKey: null,
      componentType: compName,
      stateDeclarationId: null,
    };
    const attrScope = frame.jsxLocalScope;
    const attrDiagRefs = aDiags.length === 0 ? EMPTY_NUM_REFS : aDiags;
    const attrStatus = attrHasErr ? 'REJECTED' : 'COMMITTED';
    const attrElig = attrHasErr
      ? 'BLOCKED_INVALID'
      : exprNode
        ? exprNode.executionEligibility
        : 'NOT_APPLICABLE';
    if (rawAttr.valueKind === 'string' || rawAttr.valueKind === 'boolean_shorthand') {
      frame.attributes.push({
        type: 'Attribute',
        name: rawAttr.name,
        valueKind: rawAttr.valueKind,
        literalValue: rawAttr.literalValue,
        staticTypeStatus,
        sourceSpan: rawAttr.sourceSpan,
        completionStatus: attrStatus,
        executionEligibility: attrElig,
        synthetic: false,
        scope: attrScope,
        identity: attrIdentity,
        diagnosticRefs: attrDiagRefs,
      });
    } else if (exprNode) {
      frame.attributes.push({
        type: 'Attribute',
        name: rawAttr.name,
        valueKind: rawAttr.valueKind,
        expression: exprNode,
        staticTypeStatus,
        sourceSpan: rawAttr.sourceSpan,
        completionStatus: attrStatus,
        executionEligibility: attrElig,
        synthetic: false,
        scope: attrScope,
        identity: attrIdentity,
        diagnosticRefs: attrDiagRefs,
      });
    } else {
      frame.attributes.push({
        type: 'Attribute',
        name: rawAttr.name,
        valueKind: rawAttr.valueKind,
        staticTypeStatus,
        sourceSpan: rawAttr.sourceSpan,
        completionStatus: attrStatus,
        executionEligibility: attrElig,
        synthetic: false,
        scope: attrScope,
        identity: attrIdentity,
        diagnosticRefs: attrDiagRefs,
      });
    }
    if (aDiags.length > 0) {
      frame.diagIds.push(...aDiags);
    }
    this.syncOpenFrameAttributesPatch(frame);
  }

  private reanchorOpenTagAttributeIdentities(frame: OpenJsxFrame, oldNodeId: string, newNodeId: string): void {
    const rewriteId = (id: string): string =>
      id.startsWith(`${oldNodeId}:`) ? `${newNodeId}:${id.slice(oldNodeId.length + 1)}` : id;

    for (let i = 0; i < frame.attributes.length; i += 1) {
      const a = frame.attributes[i];
      const expr = a.expression
        ? {
            ...a.expression,
            identity: {
              ...a.expression.identity,
              nodeId: rewriteId(a.expression.identity.nodeId),
              parentScopePath: newNodeId,
            },
          }
        : undefined;
      if (a.expression && expr && frame.exprEstreeMap) {
        const oldEstree = frame.exprEstreeMap.get(a.expression.identity.nodeId);
        if (oldEstree) {
          frame.exprEstreeMap.delete(a.expression.identity.nodeId);
          frame.exprEstreeMap.set(expr.identity.nodeId, oldEstree);
        }
      }
      frame.attributes[i] = {
        ...a,
        ...(expr ? { expression: expr } : {}),
        identity: {
          ...a.identity,
          nodeId: rewriteId(a.identity.nodeId),
          parentScopePath: newNodeId,
        },
      };
    }

    for (let i = 0; i < frame.events.length; i += 1) {
      const ev = frame.events[i];
      const oldExprId = ev.expression.identity.nodeId;
      const newExprId = rewriteId(oldExprId);
      const oldEstree = frame.exprEstreeMap?.get(oldExprId);
      if (oldEstree && frame.exprEstreeMap) {
        frame.exprEstreeMap.delete(oldExprId);
        frame.exprEstreeMap.set(newExprId, oldEstree);
      }
      frame.events[i] = {
        ...ev,
        expression: {
          ...ev.expression,
          identity: {
            ...ev.expression.identity,
            nodeId: newExprId,
            parentScopePath: newNodeId,
          },
        },
        identity: {
          ...ev.identity,
          nodeId: rewriteId(ev.identity.nodeId),
          parentScopePath: newNodeId,
        },
      };
    }

    // If an unclosed-open-tag preview patch had already been emitted under oldNodeId, replace it once before `>` locks nodeId!
    if (frame.emittedNodeId && frame.emittedNodeId === oldNodeId) {
      const parentFrame = this.findParentFrameOf(frame);
      const span = this.decoder.spanFromIndices(frame.startIdx, this.cursor);
      frame.emittedNodeId = newNodeId;
      const status = this.computeFrameStatus(frame, true, true);
      const elig = this.computeFrameEligibility(frame, status);
      this.collector.addOp({
        op: 'REPLACE_EPHEMERAL',
        targetNodeId: oldNodeId,
        replacement: {
          nodeId: newNodeId,
          nodeType: 'JSXElement',
          parentNodeId: parentFrame ? parentFrame.nodeId : null,
          index: frame.ordinalIdx,
          blockId: frame.scopeId,
          scopeKind: 'jsx_local',
          scopeId: frame.scopeId,
          parentScopeId: 'doc',
          parentScopePath: frame.parentScopePath,
          localKey: frame.localKey,
          componentName: frame.componentName,
          selfClosing: frame.selfClosing,
          synthetic: false,
          syntheticAutoClosed: true,
          completionStatus: status,
          executionEligibility: elig,
          sourceSpan: span,
          attributes: [...frame.attributes],
          events: [...frame.events],
        },
      });
    }
  }

  private syncOpenFrameAttributesPatch(frame: OpenJsxFrame): void {
    if (!frame.emittedNodeId) return;
    const status = this.computeFrameStatus(frame, true, true);
    const elig = this.computeFrameEligibility(frame, status);
    this.astNodesUpdated += 1;
    this.collector.addOp({
      op: 'UPDATE_ATTRIBUTES',
      nodeId: frame.nodeId,
      attributes: [...frame.attributes],
      events: [...frame.events],
      completionStatus: status,
      executionEligibility: elig,
    });
    this.diagTable.bindNodeDiagnostics(frame.nodeId, [
      ...frame.diagIds,
      ...(frame.transientAutoCloseDiagId !== null ? [frame.transientAutoCloseDiagId] : []),
    ]);
  }

  private onOpenTagClosed(frame: OpenJsxFrame, closeEndIdx: number): void {
    frame.openTagClosed = true;
    frame.openTagEndIdx = closeEndIdx;
    this.openTagClosedNodeIds.add(frame.nodeId);

    const totalAttrs = frame.attributes.length + frame.events.length;
    if (totalAttrs > this.limits.maxPropsPerElement) {
      frame.diagIds.push(
        this.diagTable.emit({
          code: 'IUI-E204',
          severity: 'error',
          category: 'limits',
          sourceSpan: this.decoder.spanFromIndices(frame.startIdx, closeEndIdx),
          message: `<${frame.componentName}> prop count ${totalAttrs} exceeds maxPropsPerElement (${this.limits.maxPropsPerElement})`,
          recoveryAction: 'isolate_block',
          affectedBlock: frame.scopeId,
          recoverable: true,
        }),
      );
    }

    if (frame.contract) {
      for (const reqProp of frame.contract.requiredProps) {
        if (!frame.seenPropNames?.has(reqProp)) {
          frame.diagIds.push(
            this.diagTable.emit({
              code: 'IUI-E204',
              severity: 'error',
              category: 'component',
              sourceSpan: this.decoder.spanFromIndices(frame.startIdx, closeEndIdx),
              message: `Missing required prop "${reqProp}" on <${frame.componentName}>`,
              recoveryAction: 'isolate_node',
              affectedBlock: frame.scopeId,
              recoverable: true,
            }),
          );
        }
      }
    }

    // Note: Streaming preview & early open-tag program fragments are emitted at chunk-end
    // (`emitChunkEndStreamingState`) ONLY if this frame remains unclosed at chunk end —
    // avoiding 4x redundant preview/close patches & instructions for elements that close within the same chunk!
    void closeEndIdx;
  }

  private refreshFrameHeadComponentDiagSpans(frame: OpenJsxFrame, endIdx: number): void {
    if (frame.headComponentDiagIds.length === 0) return;
    const targetSpan = this.decoder.spanFromIndices(frame.startIdx, endIdx);
    for (let i = 0; i < frame.headComponentDiagIds.length; i += 1) {
      const oldId = frame.headComponentDiagIds[i];
      const oldDiag = this.diagTable.get(oldId);
      if (!oldDiag || oldDiag.sourceSpan.endByte === targetSpan.endByte) continue;
      this.diagTable.retire(oldId);
      const newId = this.diagTable.emit({
        ...oldDiag,
        sourceSpan: targetSpan,
      });
      frame.headComponentDiagIds[i] = newId;
      const posInFrame = frame.diagIds.indexOf(oldId);
      if (posInFrame >= 0) {
        frame.diagIds[posInFrame] = newId;
      } else {
        frame.diagIds.push(newId);
      }
    }
  }

  private popAndFinalizeJsxFrame(endIdx: number, closedCleanly: boolean, isStreaming: boolean): void {
    const topIdx = this.jsxStack.length - 1;
    if (topIdx < 0) return;
    const frame = this.jsxStack[topIdx];

    // If `frame` has not yet been emitted across an earlier chunk boundary, defer trailing Text
    // patch emission until `frame`'s single final INSERT_NODE is emitted immediately below!
    const emitDeferredTrailingText = this.finalizeFrameTextRun(frame, endIdx, !frame.emittedNodeId);
    this.jsxStack.pop();
    this.refreshFrameHeadComponentDiagSpans(frame, endIdx);

    if (frame.transientAutoCloseDiagId !== null) {
      this.diagTable.retire(frame.transientAutoCloseDiagId);
      frame.transientAutoCloseDiagId = null;
    }

    const syntheticAutoClosed = !closedCleanly;
    const span = this.decoder.spanFromIndices(frame.startIdx, endIdx);
    this.checkNodeBudget(span, frame.scopeId);

    const astNode = this.materializeFrameAst(
      frame,
      endIdx,
      syntheticAutoClosed,
      isStreaming,
      [],
      [],
      [],
      [],
      span,
    );
    const parentFrame = this.jsxStack.length > 0 ? this.jsxStack[this.jsxStack.length - 1] : null;
    const parentNodeId = parentFrame ? parentFrame.nodeId : null;

    if (parentFrame) {
      this.ensureParentFrameEmitted(parentFrame);
    }

    if (!frame.emittedNodeId) {
      this.astNodesCreated += 1;
      frame.emittedNodeId = frame.nodeId;
      if (frame.isFragment) {
        this.collector.addOp({
          op: 'INSERT_NODE',
          node: {
            nodeId: frame.nodeId,
            nodeType: 'JSXFragment',
            parentNodeId,
            index: frame.ordinalIdx,
            blockId: frame.scopeId,
            scopeKind: 'jsx_local',
            scopeId: frame.scopeId,
            parentScopeId: 'doc',
            parentScopePath: frame.parentScopePath,
            localKey: frame.localKey,
            componentName: 'Fragment',
            synthetic: false,
            syntheticAutoClosed,
            completionStatus: astNode.completionStatus,
            executionEligibility: astNode.executionEligibility,
            sourceSpan: span,
          },
        });
      } else {
        this.collector.addOp({
          op: 'INSERT_NODE',
          node: {
            nodeId: frame.nodeId,
            nodeType: 'JSXElement',
            parentNodeId,
            index: frame.ordinalIdx,
            blockId: frame.scopeId,
            scopeKind: 'jsx_local',
            scopeId: frame.scopeId,
            parentScopeId: 'doc',
            parentScopePath: frame.parentScopePath,
            localKey: frame.localKey,
            componentName: frame.componentName,
            selfClosing: frame.selfClosing,
            synthetic: false,
            syntheticAutoClosed,
            completionStatus: astNode.completionStatus,
            executionEligibility: astNode.executionEligibility,
            sourceSpan: span,
            attributes: frame.attributes.length === 0 ? [] : [...frame.attributes],
            events: frame.events.length === 0 ? [] : [...frame.events],
          },
        });
      }
      if (emitDeferredTrailingText) {
        emitDeferredTrailingText();
      }
    } else if (closedCleanly) {
      if (!frame.isFragment && frame.selfClosing) {
        this.collector.addOp({
          op: 'UPDATE_ATTRIBUTES',
          nodeId: frame.nodeId,
          attributes: frame.attributes.length === 0 ? [] : [...frame.attributes],
          events: frame.events.length === 0 ? [] : [...frame.events],
        });
      }
      this.astNodesUpdated += 1;
      if (frame.isFragment) {
        this.collector.addOp({
          op: 'CONFIRM_CLOSE',
          nodeId: frame.nodeId,
          completionStatus: astNode.completionStatus,
          executionEligibility: astNode.executionEligibility,
          sourceSpan: span,
        });
      } else {
        this.collector.addOp({
          op: 'CONFIRM_CLOSE',
          nodeId: frame.nodeId,
          selfClosing: frame.selfClosing,
          completionStatus: astNode.completionStatus,
          executionEligibility: astNode.executionEligibility,
          sourceSpan: span,
        });
      }
    } else {
      if (!frame.isFragment && !frame.openTagClosed) {
        this.collector.addOp({
          op: 'UPDATE_ATTRIBUTES',
          nodeId: frame.nodeId,
          attributes: [...frame.attributes],
          events: [...frame.events],
        });
      }
      this.astNodesUpdated += 1;
      this.collector.addOp({
        op: 'ISOLATE_ERROR',
        nodeId: frame.nodeId,
        completionStatus: astNode.completionStatus === 'REJECTED' ? 'REJECTED' : 'RECOVERABLE',
        executionEligibility: 'BLOCKED_INVALID',
        sourceSpan: span,
      });
    }

    // Check duplicate literal sibling key on parentFrame upon child completion (matches Phase 01 Oracle: child keeps its own completionStatus while receiving IUI-E207 diagnosticRef and propagating error to parentFrame!)
    if (parentFrame && !frame.isFragment && frame.localKey !== null) {
      const isAllowedExprOnElement = !parentFrame.isFragment && frame.localKey.startsWith('expr:');
      if (!isAllowedExprOnElement) {
        if (parentFrame.seenLiteralSiblingKeys?.has(frame.localKey)) {
          const dupDiag = this.diagTable.emit({
            code: 'IUI-E207',
            severity: 'error',
            category: 'component',
            sourceSpan: span,
            message: parentFrame.isFragment
              ? `Duplicate sibling key "${frame.localKey}" inside JSXFragment`
              : `Duplicate sibling key "${frame.localKey}" inside <${parentFrame.componentName}>`,
            recoveryAction: 'isolate_node',
            affectedBlock: frame.scopeId,
            recoverable: true,
          });
          frame.diagIds.push(dupDiag);
          (astNode.diagnosticRefs as number[]).push(dupDiag);
          parentFrame.diagIds.push(dupDiag);
        } else {
          if (parentFrame.seenLiteralSiblingKeys === null) {
            parentFrame.seenLiteralSiblingKeys = new Set();
          }
          parentFrame.seenLiteralSiblingKeys.add(frame.localKey);
        }
      }
    }

    let openingTagSpan = frame.openingTagSpanCache;
    if (openingTagSpan === undefined && frame.openTagClosed && frame.openTagEndIdx >= frame.startIdx) {
      openingTagSpan = this.decoder.spanFromIndices(frame.startIdx, frame.openTagEndIdx);
      frame.openingTagSpanCache = openingTagSpan;
    }
    const progDelta = this.codegen.upsertComponentNodeInstruction({
      node: astNode,
      parentNodeId,
      ordinalIndex: frame.ordinalIdx,
      contract: frame.contract,
      blockScope: frame.blockScope,
      analyzer: this.analyzer,
      exprEstreeByNodeId: frame.exprEstreeMap ?? undefined,
      openingTagSpan,
    });
    if (progDelta.codegenFailures.length > 0) {
      const cgDiagIds = this.emitCodegenFailureDiagnostics(progDelta.codegenFailures);
      frame.diagIds.push(...cgDiagIds);
      (astNode.diagnosticRefs as number[]).push(...cgDiagIds);
      (astNode as { executionEligibility: ExecutionEligibility }).executionEligibility = 'BLOCKED_INVALID';
      if (astNode.completionStatus === 'COMMITTED') {
        (astNode as { completionStatus: CompletionStatus }).completionStatus = 'RECOVERABLE';
      }
      this.collector.addOp({
        op: 'ISOLATE_ERROR',
        nodeId: frame.nodeId,
        completionStatus: astNode.completionStatus === 'REJECTED' ? 'REJECTED' : 'RECOVERABLE',
        executionEligibility: 'BLOCKED_INVALID',
        sourceSpan: span,
      });
    }
    this.diagTable.bindNodeDiagnostics(frame.nodeId, frame.diagIds);
    this.collector.mergeProgramDelta(progDelta);

    if (parentFrame) {
      parentFrame.committedChildren.push(astNode);
      if (frame.hasInteractiveSubtree) {
        parentFrame.hasInteractiveSubtree = true;
      }
      this.stepFrontierMilestoneCandidates.push(astNode);
      this.stepFrontierInteractiveFlags.push(frame.hasInteractiveSubtree);
      if (astNode.completionStatus === 'REJECTED' || this.computeFrameHasError(frame)) {
        parentFrame.childRejectedOrErrorCount += 1;
      }
      if (astNode.executionEligibility === 'DEFERRED_INCOMPLETE') {
        parentFrame.childDeferredExprCount += 1;
      }
      this.mode = 'JSX_CHILDREN';
    } else {
      this.committedTopNodes.push(astNode);
      this.checkTopLevelBudget();
      this.mode = 'MARKDOWN';
    }
  }

  private materializeFrameAst(
    frame: OpenJsxFrame,
    endIdx: number,
    syntheticAutoClosed: boolean,
    isStreaming: boolean,
    extraChildren: readonly JSXChildNode[] = [],
    extraAttributes: readonly AttributeNode[] = [],
    extraEvents: readonly EventBindingNode[] = [],
    extraDiagIds: readonly number[] = [],
    precomputedSpan?: SourceSpan,
  ): JSXElementNode | JSXFragmentNode {
    const span = precomputedSpan ?? this.decoder.spanFromIndices(frame.startIdx, endIdx);
    const allChildren =
      extraChildren.length > 0 ? [...frame.committedChildren, ...extraChildren] : frame.committedChildren;
    const allDiagIds =
      extraDiagIds.length > 0
        ? [...frame.diagIds, ...extraDiagIds]
        : frame.diagIds.length === 0
          ? []
          : [...frame.diagIds];

    const hasErr =
      this.analyzer.hasErrorDiag(allDiagIds) ||
      frame.childRejectedOrErrorCount > 0 ||
      extraChildren.some((c) => c.completionStatus === 'REJECTED' || c.type === 'ErrorNode');

    if (frame.isFragment) {
      const hasPendingOrPreview =
        syntheticAutoClosed ||
        allChildren.some((c) => c.completionStatus === 'PENDING' || c.completionStatus === 'PREVIEWABLE');
      const status: CompletionStatus = hasErr
        ? isStreaming
          ? 'RECOVERABLE'
          : 'REJECTED'
        : hasPendingOrPreview
          ? 'PREVIEWABLE'
          : 'COMMITTED';
      return {
        type: 'JSXFragment',
        syntheticAutoClosed,
        sourceSpan: span,
        completionStatus: status,
        executionEligibility: hasErr
          ? 'BLOCKED_INVALID'
          : status === 'COMMITTED'
            ? 'ELIGIBLE'
            : 'DEFERRED_INCOMPLETE',
        synthetic: false,
        scope: frame.jsxLocalScope,
        identity: {
          nodeId: frame.nodeId,
          blockId: frame.scopeId,
          parentScopePath: frame.parentScopePath,
          localKey: null,
          componentType: 'Fragment',
          stateDeclarationId: null,
        },
        diagnosticRefs: allDiagIds,
        children: allChildren,
      };
    }

    const allAttrs = extraAttributes.length > 0 ? [...frame.attributes, ...extraAttributes] : frame.attributes;
    const allEvents = extraEvents.length > 0 ? [...frame.events, ...extraEvents] : frame.events;

    const hasPendingOrPreview =
      syntheticAutoClosed ||
      !frame.openTagClosed ||
      allAttrs.some((a) => a.completionStatus === 'PENDING') ||
      allEvents.some((e) => e.completionStatus === 'PENDING') ||
      allChildren.some((c) => c.completionStatus === 'PENDING' || c.completionStatus === 'PREVIEWABLE');

    const status: CompletionStatus = hasErr
      ? isStreaming
        ? 'RECOVERABLE'
        : 'REJECTED'
      : hasPendingOrPreview
        ? 'PREVIEWABLE'
        : 'COMMITTED';

    const hasDeferred =
      frame.childDeferredExprCount > 0 ||
      allAttrs.some((a) => a.executionEligibility === 'DEFERRED_INCOMPLETE') ||
      allEvents.some((e) => e.executionEligibility === 'DEFERRED_INCOMPLETE') ||
      extraChildren.some((c) => c.executionEligibility === 'DEFERRED_INCOMPLETE');

    const elig: ExecutionEligibility = hasErr
      ? 'BLOCKED_INVALID'
      : hasDeferred
        ? 'DEFERRED_INCOMPLETE'
        : 'ELIGIBLE';

    return {
      type: 'JSXElement',
      componentName: frame.componentName,
      selfClosing: frame.selfClosing,
      syntheticAutoClosed,
      sourceSpan: span,
      completionStatus: status,
      executionEligibility: elig,
      synthetic: false,
      scope: frame.jsxLocalScope,
      identity: {
        nodeId: frame.nodeId,
        blockId: frame.scopeId,
        parentScopePath: frame.parentScopePath,
        localKey: frame.localKey,
        componentType: frame.componentName,
        stateDeclarationId: null,
        stateIdentityTemplate: {
          instanceId: frame.scopeId,
          stateNamespaceSuffix: frame.nodeId,
        },
      },
      diagnosticRefs: allDiagIds,
      attributes: allAttrs,
      events: allEvents,
      children: allChildren,
    };
  }

  private attachJsxChildErrorNode(
    parentFrame: OpenJsxFrame,
    errorCode: 'IUI-E101' | 'IUI-E201' | 'IUI-E203' | 'IUI-E405' | 'IUI-E501' | 'IUI-E502',
    recoveryAction: string,
    startIdx: number,
    endIdx: number,
    diagIds: readonly number[],
  ): void {
    this.ensureParentFrameEmitted(parentFrame);
    const cIdx = parentFrame.childOrdinalCounter++;
    const span = this.decoder.spanFromIndices(startIdx, endIdx);
    const nodeId = `${parentFrame.nodeId}/Error:${cIdx}`;
    const rawSnippetRedacted = `[redacted:${span.endByte - span.startByte}B]`;
    this.astNodesCreated += 1;

    for (const id of diagIds) {
      const d = this.diagTable.get(id);
      if (d && d.affectedBlock === null) d.affectedBlock = parentFrame.scopeId;
    }

    const errNode: ErrorNode = {
      type: 'ErrorNode',
      errorCode,
      recoveryAction,
      rawSnippetRedacted,
      sourceSpan: span,
      completionStatus: 'RECOVERABLE',
      executionEligibility: 'BLOCKED_INVALID',
      synthetic: false,
      scope: { scopeKind: 'jsx_local', scopeId: parentFrame.scopeId, parentScopeId: 'doc' },
      identity: {
        nodeId,
        blockId: parentFrame.scopeId,
        parentScopePath: parentFrame.nodeId,
        localKey: null,
        componentType: null,
        stateDeclarationId: null,
      },
      diagnosticRefs: [...diagIds],
    };
    parentFrame.committedChildren.push(errNode);
    parentFrame.childRejectedOrErrorCount += 1;
    this.diagTable.bindNodeDiagnostics(nodeId, diagIds);

    this.collector.addOp({
      op: 'INSERT_NODE',
      node: {
        nodeId,
        nodeType: 'ErrorNode',
        parentNodeId: parentFrame.nodeId,
        index: cIdx,
        blockId: parentFrame.scopeId,
        scopeKind: 'jsx_local',
        scopeId: parentFrame.scopeId,
        parentScopeId: 'doc',
        parentScopePath: parentFrame.nodeId,
        localKey: null,
        componentName: null,
        synthetic: false,
        completionStatus: 'RECOVERABLE',
        executionEligibility: 'BLOCKED_INVALID',
        sourceSpan: span,
        errorMeta: {
          errorCode,
          recoveryAction,
          rawSnippetRedacted,
        },
      },
    });
    this.collector.mergeProgramDelta(
      this.codegen.upsertComponentNodeInstruction({
        node: errNode,
        parentNodeId: parentFrame.nodeId,
        ordinalIndex: cIdx,
        contract: null,
        blockScope: parentFrame.blockScope,
        analyzer: this.analyzer,
      }),
    );
    this.syncOpenFrameAttributesPatch(parentFrame);
  }

  // -------------------- Main Incremental Push Step --------------------

  advance(termination: StreamTermination): void {
    const isStreaming = termination === 'STREAMING';
    const isTruncated =
      termination === 'EOF_TRUNCATED_TOKEN_LIMIT' || termination === 'EOF_ABORTED_NETWORK';
    const N = this.decoder.length;

    const tLexStart = performance.now();
    this.retirePreviousChunkEphemerals();
    if (this.stepFrontierMilestoneCandidates.length > 0) {
      this.stepFrontierMilestoneCandidates.length = 0;
      this.stepFrontierInteractiveFlags.length = 0;
    }
    this.currentPendingTailKind = 'NONE';
    this.currentPendingTailStartByte = this.decoder.totalBytes;

    // Count previously committed nodes as reused without touching or cloning them!
    this.astNodesReused += this.committedTopNodes.length;
    for (const f of this.jsxStack) {
      this.astNodesReused += f.committedChildren.length;
    }

    if (!this.bomChecked && N > 0) {
      this.bomChecked = true;
      if (this.decoder.hasBom && this.cursor === 0) {
        this.visitScalar(0);
        this.cursor = 1;
      }
    }

    // Resume provisional `:::` close check at end of JS_BLOCK if 4th char arrived!
    if (this.activeJs && this.activeJs.provisionalCloseAtIdx >= 0) {
      const pIdx = this.activeJs.provisionalCloseAtIdx;
      if (pIdx + 3 < N || !isStreaming) {
        if (pIdx + 3 >= N || this.decoder.charAt(pIdx + 3) !== ':') {
          this.finalizeClosedJsBlock(pIdx, pIdx + 3);
          this.cursor = pIdx + 3;
          this.mode = 'MARKDOWN';
        } else {
          this.activeJs.provisionalCloseAtIdx = -1;
          this.cursor = pIdx + 1;
        }
      }
    }

    if (!isStreaming && this.mode === 'RAW_HTML_ISOLATION' && this.rawHtmlIso && this.cursor >= N) {
      this.finalizeRawHtmlIsolation(this.rawHtmlIso, this.rawHtmlIso.tagEndIdx);
      const resumeAt = this.rawHtmlIso.tagEndIdx;
      this.rawHtmlIso = null;
      this.cursor = resumeAt;
    }

    if (!isStreaming && this.mode === 'JSX_DEPTH_OVERFLOW_SYNC' && this.depthOverflowStartIdx >= 0 && this.cursor >= N) {
      const startIdx = this.depthOverflowStartIdx;
      this.depthOverflowStartIdx = -1;
      const depthAttempted = this.jsxStack.length + 1;
      const span = this.decoder.spanFromIndices(startIdx, N);
      const parentFrame = this.jsxStack.length > 0 ? this.jsxStack[this.jsxStack.length - 1] : null;
      const dId = this.diagTable.emit({
        code: 'IUI-E502',
        severity: 'error',
        category: 'limits',
        sourceSpan: span,
        message: `JSX nesting depth ${depthAttempted} exceeds maxJsxDepth (${this.limits.maxJsxDepth})`,
        recoveryAction: 'isolate_block',
        affectedBlock: null,
        recoverable: true,
      });
      if (parentFrame) {
        this.attachJsxChildErrorNode(parentFrame, 'IUI-E502', 'isolate_block', startIdx, N, [dId]);
        this.mode = 'JSX_CHILDREN';
      } else {
        this.emitTopLevelErrorNode('IUI-E502', 'isolate_block', startIdx, N, [dId]);
        this.mode = 'MARKDOWN';
      }
    }

    if (this.mode === 'PENDING_DELIMITER' || this.mode === 'PENDING_SELF_CLOSE') {
      this.mode = this.jsxStack.length > 0
        ? (this.jsxStack[this.jsxStack.length - 1].openTagClosed ? 'JSX_CHILDREN' : 'JSX_OPEN_TAG')
        : 'MARKDOWN';
    }

    mainLoop: while (this.cursor < N) {
      switch (this.mode) {
        case 'MARKDOWN': {
          const pos = this.cursor;
          const ch = this.visitScalar(pos);

          // 1. Line-start fenced code block check (`0..3` spaces + `>=3` ` or ~) — O(1) prefix filter!
          if (this.atLineStart(pos) && (ch === ' ' || ch === '`' || ch === '~')) {
            let s = pos;
            let ind = 0;
            while (s < N && this.decoder.charAt(s) === ' ' && ind < 3) {
              s += 1;
              ind += 1;
            }
            if (s >= N && isStreaming) {
              // Only 1..3 leading spaces at line start touching stream tail; next chunk may start with ```!
              this.ensureMdStarted(pos);
              break mainLoop;
            }
            const fc = s < N ? this.decoder.charAt(s) : '';
            if (fc === '`' || fc === '~') {
              let run = 1;
              while (s + run < N && this.decoder.charAt(s + run) === fc) {
                run += 1;
              }
              if (s + run >= N && isStreaming) {
                // Backtick/tilde run touches stream tail (` or `` may still extend to ```)
                this.ensureMdStarted(pos);
                break mainLoop;
              }
              if (run >= 3) {
                let lineEnd = s + run;
                let disqualifiedBacktickFence = false;
                while (lineEnd < N && !isLineBreak(this.decoder.charAt(lineEnd))) {
                  if (fc === '`' && this.decoder.charAt(lineEnd) === '`') {
                    // CommonMark: backtick fence info string cannot contain backticks -> single-line inline code!
                    disqualifiedBacktickFence = true;
                    break;
                  }
                  lineEnd += 1;
                }
                if (!disqualifiedBacktickFence) {
                  if (lineEnd >= N && isStreaming) {
                    this.ensureMdStarted(pos);
                    break mainLoop;
                  }
                  if (
                    lineEnd < N &&
                    this.decoder.charAt(lineEnd) === '\r' &&
                    lineEnd + 1 >= N &&
                    isStreaming
                  ) {
                    this.ensureMdStarted(pos);
                    break mainLoop;
                  }
                  const fence = this.matchFenceOpenOnLine(pos, lineEnd);
                  if (fence) {
                    for (let v = pos + 1; v < fence.afterInfoLineIdx; v += 1) this.visitScalar(v);
                    this.markMdNonTrivia(pos);
                    this.md.containsFencedCode = true;
                    this.fenceChar = fence.fenceChar;
                    this.fenceLen = fence.fenceLen;
                    this.fenceOpenStartIdx = pos;
                    this.cursor = fence.afterInfoLineIdx;
                    this.mode = 'MARKDOWN_FENCED_CODE';
                    continue mainLoop;
                  }
                }
              }
            }
          }

          // 2. Markdown inline code span (`...`)
          if (ch === '`') {
            let tickLen = 1;
            while (pos + tickLen < N && this.decoder.charAt(pos + tickLen) === '`') {
              tickLen += 1;
            }
            if (pos + tickLen >= N && isStreaming) {
              // Opening backtick run touches stream end; hold so `` is not split into two single `!
              this.markMdNonTrivia(pos);
              break mainLoop;
            }
            for (let v = 1; v < tickLen; v += 1) this.visitScalar(pos + v);
            this.markMdNonTrivia(pos);
            this.md.containsInlineCode = true;
            this.inlineTickLen = tickLen;
            this.inlineOpenStartIdx = pos;
            this.cursor = pos + tickLen;
            this.mode = 'MARKDOWN_INLINE_CODE';
            continue mainLoop;
          }

          // 3. Backslash escapes (\:::js, \:::, \<Component, \<>, \\, \`)
          if (ch === '\\') {
            if (isStreaming && N - pos < 6) {
              this.markMdNonTrivia(pos);
              break mainLoop;
            }
            this.markMdNonTrivia(pos);
            let step = 1;
            if (this.decoder.matchStr(pos, '\\:::js')) step = 6;
            else if (this.decoder.matchStr(pos, '\\:::')) step = 4;
            else if (this.decoder.matchStr(pos, '\\<>')) step = 3;
            else if (
              pos + 2 < N &&
              this.decoder.charAt(pos + 1) === '<' &&
              isUpperAscii(this.decoder.charAt(pos + 2))
            ) {
              step = 3;
            } else if (pos + 1 < N) {
              step = 2;
            }
            for (let v = 1; v < step; v += 1) this.visitScalar(pos + v);
            this.cursor = pos + step;
            continue mainLoop;
          }

          // 4. Streaming trailing partial delimiter holdback (do NOT close `this.md` permanently yet — `:` or `<` may turn out to be plain Markdown `:30` or `< 100`!)
          if (this.matchTrailingPartialDelimiter(pos, N, isStreaming)) {
            this.mode = 'PENDING_DELIMITER';
            break mainLoop;
          }

          // 5. :::js delimited JavaScript logic block
          if (
            ch === ':' &&
            this.decoder.matchStr(pos, ':::js') &&
            (pos + 5 >= N ||
              (!isIdentPart(this.decoder.charAt(pos + 5)) && this.decoder.charAt(pos + 5) !== '-'))
          ) {
            for (let v = 1; v < 5; v += 1) this.visitScalar(pos + v);
            this.flushAndCommitMd(pos, false);
            const topIdx = this.nextTopIndex();
            this.activeJs = {
              topIndex: topIdx,
              startIdx: pos,
              bodyStartIdx: pos + 5,
              scopeMode: 'block',
              explicitBlockName: null,
              scopeId: 'pending',
              parentScopeId: 'doc',
              targetBlock: null,
              nodeId: '',
              headerInvalid: false,
              diagIds: [],
              escaped: false,
              templateBraceStack: [],
              emittedOpenPatch: false,
              emittedPatchNodeId: null,
              flushedRawEndIdx: pos + 5,
              flushedChunks: [],
              milestoneReported: false,
              transientStreamingDiagId: null,
              provisionalCloseAtIdx: -1,
            };
            this.cursor = pos + 5;
            this.mode = 'JS_BLOCK_HEADER';
            continue mainLoop;
          }

          // 6. Legacy :::iui / :::end or stray ::: outside JS block -> IUI-E102
          if (ch === ':' && this.decoder.matchStr(pos, ':::')) {
            let k = pos + 3;
            while (
              k < N &&
              (isIdentPart(this.decoder.charAt(k)) || this.decoder.charAt(k) === '-')
            ) {
              k += 1;
            }
            if (k >= N && isStreaming) {
              this.flushAndCommitMd(pos, false);
              break mainLoop;
            }
            for (let v = 1; v < k - pos; v += 1) this.visitScalar(pos + v);
            this.flushAndCommitMd(pos, false);
            const tok = this.decoder.sliceText(pos, k);
            const span = this.decoder.spanFromIndices(pos, k);
            const dId = this.diagTable.emit({
              code: 'IUI-E102',
              severity: 'error',
              category: 'lexical',
              sourceSpan: span,
              message: `Invalid block boundary delimiter "${tok}" outside JavaScript block (use ":::js ... :::" or escape with "\\${tok}")`,
              recoveryAction: 'isolate_block',
              affectedBlock: null,
              recoverable: true,
            });
            this.emitTopLevelErrorNode('IUI-E102', 'isolate_block', pos, k, [dId]);
            this.cursor = k;
            continue mainLoop;
          }

          // 7. `<` in Markdown: Autolink vs JSX Fragment/Element vs Raw HTML vs plain `<`
          if (ch === '<') {
            const remSlice = this.decoder.sliceText(pos, Math.min(N, pos + 9));
            if (
              isStreaming &&
              N - pos < 9 &&
              ('<https://'.startsWith(remSlice) ||
                '<http://'.startsWith(remSlice) ||
                '<mailto:'.startsWith(remSlice))
            ) {
              this.markMdNonTrivia(pos);
              break mainLoop;
            }
            if (
              this.decoder.matchStr(pos, '<https://') ||
              this.decoder.matchStr(pos, '<http://') ||
              this.decoder.matchStr(pos, '<mailto:')
            ) {
              let k = pos + 1;
              while (k < N && this.decoder.charAt(k) !== '>' && !isWhitespace(this.decoder.charAt(k))) {
                k += 1;
              }
              if (k >= N && isStreaming) {
                this.markMdNonTrivia(pos);
                break mainLoop;
              }
              if (k < N && this.decoder.charAt(k) === '>') k += 1;
              for (let v = pos + 1; v < k; v += 1) this.visitScalar(v);
              this.markMdNonTrivia(pos);
              this.cursor = k;
              continue mainLoop;
            }

            // 7b. Top-level JSX Fragment `<>` or PascalCase `<Component`
            if (
              this.decoder.matchStr(pos, '<>') ||
              (pos + 1 < N && isUpperAscii(this.decoder.charAt(pos + 1)))
            ) {
              this.flushAndCommitMd(pos, false);
              if (!this.startJsxElementOrFragment(pos, N, isStreaming)) {
                break mainLoop;
              }
              continue mainLoop;
            }

            // 7c. Raw lowercase HTML tag in Markdown (`</?lowercase...>`) — hold at `pos` while streaming until `>` confirms benign vs active dangerous HTML (`<script>`, `<iframe>`)!
            if (isStreaming && pos + 1 < N && this.decoder.charAt(pos + 1) === '/' && pos + 2 >= N) {
              break mainLoop;
            }
            const isCloseHtml =
              pos + 2 < N &&
              this.decoder.charAt(pos + 1) === '/' &&
              isLowerAscii(this.decoder.charAt(pos + 2));
            const isOpenHtml = pos + 1 < N && isLowerAscii(this.decoder.charAt(pos + 1));
            if (isOpenHtml || isCloseHtml) {
              let k = pos + (isCloseHtml ? 2 : 1);
              const tagStart = k;
              while (
                k < N &&
                (isLowerAscii(this.decoder.charAt(k)) ||
                  isUpperAscii(this.decoder.charAt(k)) ||
                  isDigit(this.decoder.charAt(k)) ||
                  this.decoder.charAt(k) === '-')
              ) {
                k += 1;
              }
              if (k >= N && isStreaming) {
                break mainLoop;
              }
              const tagName = this.decoder.sliceText(tagStart, k).toLowerCase();
              if (
                k < N &&
                (isWhitespace(this.decoder.charAt(k)) ||
                  this.decoder.charAt(k) === '/' ||
                  this.decoder.charAt(k) === '>')
              ) {
                let closeBracket = k;
                while (closeBracket < N && this.decoder.charAt(closeBracket) !== '>') {
                  closeBracket += 1;
                }
                if (closeBracket >= N && isStreaming) {
                  break mainLoop;
                }
                if (closeBracket < N && this.decoder.charAt(closeBracket) === '>') {
                  const tagEnd = closeBracket + 1;
                  for (let v = pos + 1; v < tagEnd; v += 1) this.visitScalar(v);
                  if (ACTIVE_DANGEROUS_HTML_TAGS.has(tagName)) {
                    this.flushAndCommitMd(pos, false);
                    if (!isCloseHtml && !this.decoder.matchStr(tagEnd - 2, '/>')) {
                      this.rawHtmlIso = {
                        startIdx: pos,
                        tagEndIdx: tagEnd,
                        closeSeqLower: `</${tagName}>`,
                        errorCode: 'IUI-E405',
                        message: `Disallowed raw active HTML tag <${tagName}> in Markdown; execution blocked`,
                        context: 'markdown',
                      };
                      this.cursor = tagEnd;
                      this.mode = 'RAW_HTML_ISOLATION';
                      continue mainLoop;
                    }
                    const span = this.decoder.spanFromIndices(pos, tagEnd);
                    const dId = this.diagTable.emit({
                      code: 'IUI-E405',
                      severity: 'error',
                      category: 'security',
                      sourceSpan: span,
                      message: `Disallowed raw active HTML tag <${tagName}> in Markdown; execution blocked`,
                      recoveryAction: 'isolate_block',
                      affectedBlock: null,
                      recoverable: true,
                    });
                    this.emitTopLevelErrorNode('IUI-E405', 'isolate_block', pos, tagEnd, [dId]);
                    this.cursor = tagEnd;
                    continue mainLoop;
                  }
                  // Benign HTML tag in Markdown -> keep as escaped plain text + IUI-W101
                  this.markMdNonTrivia(pos);
                  this.md.escapedRawHtmlCount += 1;
                  this.md.diagIds.push(
                    this.diagTable.emit({
                      code: 'IUI-W101',
                      severity: 'warning',
                      category: 'security',
                      sourceSpan: this.decoder.spanFromIndices(pos, tagEnd),
                      message: `Benign raw HTML tag <${tagName}> in Markdown is escaped as plain text (never executed)`,
                      recoveryAction: 'escape_as_text',
                      affectedBlock: null,
                      recoverable: true,
                    }),
                  );
                  this.cursor = tagEnd;
                  continue mainLoop;
                }
              }
            }
          }

          // 8. Default plain Markdown scalar
          this.ensureMdStarted(pos);
          if (!isWhitespace(ch)) {
            this.markMdNonTrivia(pos);
          }
          this.cursor = pos + 1;
          continue mainLoop;
        }

        case 'MARKDOWN_FENCED_CODE': {
          const lineStart = this.cursor;
          let lineEnd = lineStart;
          while (lineEnd < N && !isLineBreak(this.decoder.charAt(lineEnd))) {
            lineEnd += 1;
          }

          if (isStreaming) {
            if (lineEnd >= N) {
              // Check if partial line could still match or falsify a closing fence
              let s = lineStart;
              let ind = 0;
              while (s < N && this.decoder.charAt(s) === ' ' && ind < 3) {
                s += 1;
                ind += 1;
              }
              let cnt = 0;
              while (s + cnt < N && this.decoder.charAt(s + cnt) === this.fenceChar) {
                cnt += 1;
              }
              let sp = s + cnt;
              while (sp < N && isHSpace(this.decoder.charAt(sp))) sp += 1;
              if (sp >= N && (s >= N || cnt > 0)) {
                // Prefix of a potential fence close line — hold at lineStart until newline or non-space!
                break mainLoop;
              }
            } else if (this.decoder.charAt(lineEnd) === '\r' && lineEnd + 1 >= N) {
              break mainLoop;
            }
          }

          const closeAfter = this.matchFenceCloseOnLine(
            lineStart,
            lineEnd,
            this.fenceChar,
            this.fenceLen,
          );
          if (closeAfter !== -1) {
            for (let v = lineStart; v < closeAfter; v += 1) this.visitScalar(v);
            this.fenceOpenStartIdx = -1;
            this.cursor = closeAfter;
            this.mode = 'MARKDOWN';
            continue mainLoop;
          }

          // Non-closing line inside fenced code: consume entire line in O(line length) and never revisit!
          let nextLineStart = lineEnd;
          if (
            nextLineStart < N &&
            this.decoder.charAt(nextLineStart) === '\r' &&
            nextLineStart + 1 < N &&
            this.decoder.charAt(nextLineStart + 1) === '\n'
          ) {
            nextLineStart += 2;
          } else if (nextLineStart < N && isLineBreak(this.decoder.charAt(nextLineStart))) {
            nextLineStart += 1;
          }
          for (let v = lineStart; v < nextLineStart; v += 1) this.visitScalar(v);
          this.cursor = nextLineStart;
          if (lineEnd >= N && isStreaming) break mainLoop;
          continue mainLoop;
        }

        case 'MARKDOWN_INLINE_CODE': {
          const pos = this.cursor;
          const ch = this.visitScalar(pos);
          if (ch === '`') {
            let run = 1;
            while (pos + run < N && this.decoder.charAt(pos + run) === '`') {
              run += 1;
            }
            if (pos + run >= N && isStreaming) {
              // Closing backtick run touches stream end; wait for non-backtick to confirm exact run length!
              break mainLoop;
            }
            for (let v = 1; v < run; v += 1) this.visitScalar(pos + v);
            this.cursor = pos + run;
            if (run === this.inlineTickLen) {
              this.inlineTickLen = 0;
              this.inlineOpenStartIdx = -1;
              this.mode = 'MARKDOWN';
            }
            continue mainLoop;
          }
          this.cursor = pos + 1;
          continue mainLoop;
        }

        case 'JS_BLOCK_HEADER': {
          const js = this.activeJs!;
          let i = js.startIdx + 5;
          let scopeMode: 'block' | 'document' = 'block';
          let explicitBlockName: string | null = null;
          let headerInvalid = false;
          const pendingHeaderDiags: Diagnostic[] = [];

          while (i < N && isHSpace(this.decoder.charAt(i))) {
            const wsStart = i;
            while (i < N && isHSpace(this.decoder.charAt(i))) i += 1;
            if (i >= N) {
              if (isStreaming) break mainLoop;
              break;
            }
            if (isLineBreak(this.decoder.charAt(i)) || this.decoder.matchStr(i, ':::')) {
              break;
            }
            if (this.decoder.matchStr(i, 'scope=') || this.decoder.matchStr(i, 'block=')) {
              const attrStart = i;
              const isScope = this.decoder.matchStr(i, 'scope=');
              i += 6;
              if (i >= N && isStreaming) {
                // PENDING_SCOPE_VALUE (`:::js scope=`)
                break mainLoop;
              }
              if (i < N && this.decoder.charAt(i) === '"') {
                i += 1;
                const valStart = i;
                while (
                  i < N &&
                  this.decoder.charAt(i) !== '"' &&
                  !isLineBreak(this.decoder.charAt(i))
                ) {
                  i += 1;
                }
                if (i >= N && isStreaming) {
                  // Unclosed quote in streaming header (`:::js scope="doc`)
                  break mainLoop;
                }
                if (i < N && this.decoder.charAt(i) === '"') {
                  const val = this.decoder.sliceText(valStart, i);
                  i += 1;
                  if (isScope) {
                    if (val === 'block' || val === 'document') {
                      scopeMode = val;
                    } else {
                      headerInvalid = true;
                      pendingHeaderDiags.push({
                        code: 'IUI-E102',
                        severity: 'error',
                        category: 'lexical',
                        sourceSpan: this.decoder.spanFromIndices(attrStart, i),
                        message: `Invalid :::js scope attribute "${val}" (allowed: "block" | "document")`,
                        recoveryAction: 'isolate_block',
                        affectedBlock: null,
                        recoverable: true,
                      });
                    }
                  } else if (/^[A-Za-z_][A-Za-z0-9_-]*$/.test(val)) {
                    explicitBlockName = val;
                  } else {
                    headerInvalid = true;
                    pendingHeaderDiags.push({
                      code: 'IUI-E102',
                      severity: 'error',
                      category: 'lexical',
                      sourceSpan: this.decoder.spanFromIndices(attrStart, i),
                      message: `Invalid :::js block identifier "${val}"`,
                      recoveryAction: 'isolate_block',
                      affectedBlock: null,
                      recoverable: true,
                    });
                  }
                } else {
                  // Unclosed header quote hit line break or EOF (!isStreaming)
                  headerInvalid = true;
                  pendingHeaderDiags.push({
                    code: 'IUI-E102',
                    severity: 'error',
                    category: 'lexical',
                    sourceSpan: this.decoder.spanFromIndices(attrStart, i),
                    message: 'Unclosed quote in :::js block header',
                    recoveryAction: 'isolate_block',
                    affectedBlock: null,
                    recoverable: true,
                  });
                  // Note: in Phase 01, unclosed quote at EOF immediately returns unclosed JavaScriptBlock!
                  for (let v = this.cursor; v < i; v += 1) this.visitScalar(v);
                  js.scopeMode = scopeMode;
                  js.explicitBlockName = explicitBlockName;
                  js.headerInvalid = true;
                  js.bodyStartIdx = i;
                  for (const hd of pendingHeaderDiags) js.diagIds.push(this.diagTable.emit(hd));
                  this.lockJsBlockScope(js);
                  this.cursor = N;
                  break mainLoop;
                }
              } else {
                headerInvalid = true;
                pendingHeaderDiags.push({
                  code: 'IUI-E102',
                  severity: 'error',
                  category: 'lexical',
                  sourceSpan: this.decoder.spanFromIndices(attrStart, Math.min(N, i + 1)),
                  message: 'Expected quoted value after :::js header attribute',
                  recoveryAction: 'isolate_block',
                  affectedBlock: null,
                  recoverable: true,
                });
                break;
              }
            } else if (
              isStreaming &&
              ('scope='.startsWith(this.decoder.sliceText(i, N)) ||
                'block='.startsWith(this.decoder.sliceText(i, N)))
            ) {
              // PENDING_BLOCK_HEADER (`:::js sco`)
              break mainLoop;
            } else {
              // Zero-newline inline JS body begins right after first space!
              i = wsStart + 1;
              break;
            }
          }

          if (i >= N && isStreaming) {
            break mainLoop;
          }
          // Wait if trailing header newline is `\r` at stream end so `\r\n` is consumed atomically!
          if (i < N && this.decoder.charAt(i) === '\r' && i + 1 >= N && isStreaming) {
            break mainLoop;
          }

          if (
            i < N &&
            this.decoder.charAt(i) === '\r' &&
            i + 1 < N &&
            this.decoder.charAt(i + 1) === '\n'
          ) {
            i += 2;
          } else if (i < N && isLineBreak(this.decoder.charAt(i))) {
            i += 1;
          }

          for (let v = this.cursor; v < i; v += 1) this.visitScalar(v);
          js.scopeMode = scopeMode;
          js.explicitBlockName = explicitBlockName;
          js.headerInvalid = headerInvalid;
          js.bodyStartIdx = i;
          js.flushedRawEndIdx = i;
          for (const hd of pendingHeaderDiags) {
            js.diagIds.push(this.diagTable.emit(hd));
          }
          this.lockJsBlockScope(js);
          this.cursor = i;
          this.mode = 'JS_BLOCK';
          continue mainLoop;
        }

        case 'JS_BLOCK':
        case 'JS_TEMPLATE_EXPRESSION': {
          const js = this.activeJs!;
          const pos = this.cursor;
          const ch = this.visitScalar(pos);

          if (js.templateBraceStack.length === 0 && ch === ':') {
            if (isStreaming && N - pos < 3 && ':::'.startsWith(this.decoder.sliceText(pos, N))) {
              break mainLoop;
            }
            if (
              this.decoder.matchStr(pos, ':::') &&
              (pos + 3 >= N || this.decoder.charAt(pos + 3) !== ':')
            ) {
              this.visitScalar(pos + 1);
              this.visitScalar(pos + 2);
              this.finalizeClosedJsBlock(pos, pos + 3);
              this.cursor = pos + 3;
              this.mode = 'MARKDOWN';
              continue mainLoop;
            }
          }

          if (ch === '/') {
            if (pos + 1 >= N && isStreaming) break mainLoop;
            const next = this.decoder.charAt(pos + 1);
            if (next === '/') {
              this.visitScalar(pos + 1);
              this.cursor = pos + 2;
              this.mode = 'JS_LINE_COMMENT';
              continue mainLoop;
            }
            if (next === '*') {
              this.visitScalar(pos + 1);
              this.cursor = pos + 2;
              this.mode = 'JS_BLOCK_COMMENT';
              continue mainLoop;
            }
          }

          if (ch === "'") {
            js.escaped = false;
            this.cursor = pos + 1;
            this.mode = 'JS_SINGLE_QUOTE';
            continue mainLoop;
          }
          if (ch === '"') {
            js.escaped = false;
            this.cursor = pos + 1;
            this.mode = 'JS_DOUBLE_QUOTE';
            continue mainLoop;
          }
          if (ch === '`') {
            js.escaped = false;
            this.cursor = pos + 1;
            this.mode = 'JS_TEMPLATE';
            continue mainLoop;
          }

          if (js.templateBraceStack.length > 0) {
            if (ch === '{') {
              js.templateBraceStack[js.templateBraceStack.length - 1] += 1;
            } else if (ch === '}') {
              js.templateBraceStack[js.templateBraceStack.length - 1] -= 1;
              if (js.templateBraceStack[js.templateBraceStack.length - 1] === 0) {
                js.templateBraceStack.pop();
                js.escaped = false;
                this.cursor = pos + 1;
                this.mode = 'JS_TEMPLATE';
                continue mainLoop;
              }
            }
          }

          this.cursor = pos + 1;
          continue mainLoop;
        }

        case 'JS_LINE_COMMENT': {
          const js = this.activeJs!;
          const ch = this.visitScalar(this.cursor);
          this.cursor += 1;
          if (ch === '\n' || ch === '\r') {
            this.mode = js.templateBraceStack.length > 0 ? 'JS_TEMPLATE_EXPRESSION' : 'JS_BLOCK';
          }
          continue mainLoop;
        }

        case 'JS_BLOCK_COMMENT': {
          const js = this.activeJs!;
          const pos = this.cursor;
          const ch = this.visitScalar(pos);
          if (ch === '*') {
            if (pos + 1 >= N && isStreaming) break mainLoop;
            if (pos + 1 < N && this.decoder.charAt(pos + 1) === '/') {
              this.visitScalar(pos + 1);
              this.cursor = pos + 2;
              this.mode = js.templateBraceStack.length > 0 ? 'JS_TEMPLATE_EXPRESSION' : 'JS_BLOCK';
              continue mainLoop;
            }
          }
          this.cursor = pos + 1;
          continue mainLoop;
        }

        case 'JS_SINGLE_QUOTE':
        case 'JS_DOUBLE_QUOTE': {
          const js = this.activeJs!;
          const quote = this.mode === 'JS_SINGLE_QUOTE' ? "'" : '"';
          const ch = this.visitScalar(this.cursor);
          this.cursor += 1;
          if (js.escaped) {
            js.escaped = false;
          } else if (ch === '\\') {
            js.escaped = true;
          } else if (ch === quote) {
            this.mode = js.templateBraceStack.length > 0 ? 'JS_TEMPLATE_EXPRESSION' : 'JS_BLOCK';
          }
          continue mainLoop;
        }

        case 'JS_TEMPLATE': {
          const js = this.activeJs!;
          const pos = this.cursor;
          const ch = this.visitScalar(pos);
          if (js.escaped) {
            js.escaped = false;
            this.cursor = pos + 1;
            continue mainLoop;
          }
          if (ch === '\\') {
            js.escaped = true;
            this.cursor = pos + 1;
            continue mainLoop;
          }
          if (ch === '`') {
            this.cursor = pos + 1;
            this.mode = js.templateBraceStack.length > 0 ? 'JS_TEMPLATE_EXPRESSION' : 'JS_BLOCK';
            continue mainLoop;
          }
          if (ch === '$') {
            if (pos + 1 >= N && isStreaming) break mainLoop;
            if (pos + 1 < N && this.decoder.charAt(pos + 1) === '{') {
              this.visitScalar(pos + 1);
              js.templateBraceStack.push(1);
              this.cursor = pos + 2;
              this.mode = 'JS_TEMPLATE_EXPRESSION';
              continue mainLoop;
            }
          }
          this.cursor = pos + 1;
          continue mainLoop;
        }

        case 'JSX_OPEN_TAG': {
          const frame = this.jsxStack[this.jsxStack.length - 1];
          while (this.cursor < N && isWhitespace(this.decoder.charAt(this.cursor))) {
            this.visitScalar(this.cursor);
            this.cursor += 1;
          }
          if (this.cursor >= N) break mainLoop;

          const pos = this.cursor;
          const ch = this.visitScalar(pos);

          if (ch === '/' && pos + 1 >= N && isStreaming) {
            // PENDING_SELF_CLOSE (`<Slider min={0} /`)
            this.mode = 'PENDING_SELF_CLOSE';
            break mainLoop;
          }
          if (this.decoder.matchStr(pos, '/>')) {
            this.visitScalar(pos + 1);
            frame.selfClosing = true;
            this.cursor = pos + 2;
            this.onOpenTagClosed(frame, pos + 2);
            this.popAndFinalizeJsxFrame(pos + 2, true, isStreaming);
            continue mainLoop;
          }
          if (ch === '>') {
            this.cursor = pos + 1;
            this.onOpenTagClosed(frame, pos + 1);
            this.mode = 'JSX_CHILDREN';
            continue mainLoop;
          }
          if (ch === '{') {
            this.activeExpr = {
              owner: 'spread',
              propName: '',
              propStartIdx: pos,
              openBraceIdx: pos,
              braceDepth: 1,
              subMode: 'CODE',
              escaped: false,
              tmplBraceStack: [],
              flushedExprIdx: pos + 1,
              flushedExprChunks: [],
            };
            this.cursor = pos + 1;
            this.mode = 'JSX_EXPRESSION';
            continue mainLoop;
          }
          if (!isIdentStart(ch)) {
            frame.diagIds.push(
              this.diagTable.emit({
                code: 'IUI-E101',
                severity: 'error',
                category: 'syntax',
                sourceSpan: this.decoder.spanFromIndices(pos, pos + 1),
                message: `Unexpected character "${ch}" inside <${frame.componentName}> opening tag`,
                recoveryAction: 'isolate_block',
                affectedBlock: frame.scopeId,
                recoverable: true,
              }),
            );
            this.cursor = pos + 1;
            continue mainLoop;
          }

          this.activePropStartIdx = pos;
          this.mode = 'JSX_ATTRIBUTE';
          continue mainLoop;
        }

        case 'JSX_ATTRIBUTE': {
          const frame = this.jsxStack[this.jsxStack.length - 1];
          const propStart = this.activePropStartIdx;
          let i = propStart;
          while (i < N && isPropNameChar(this.decoder.charAt(i))) {
            i += 1;
          }
          const nameEnd = i;
          let afterName = nameEnd;
          while (afterName < N && isWhitespace(this.decoder.charAt(afterName))) {
            afterName += 1;
          }
          if (afterName >= N && isStreaming) {
            // ATTRIBUTE_NAME_IN_PROGRESS: hold at propStart until `=`, `>`, `/`, or next prop confirms!
            this.cursor = propStart;
            break mainLoop;
          }

          const propName = this.decoder.sliceText(propStart, nameEnd);
          if (afterName >= N || this.decoder.charAt(afterName) !== '=') {
            for (let v = propStart + 1; v < nameEnd; v += 1) this.visitScalar(v);
            this.attachCompletedAttributeToFrame(frame, {
              name: propName,
              valueKind: 'boolean_shorthand',
              literalValue: true,
              exprRaw: null,
              exprStartIdx: -1,
              exprEndIdx: -1,
              sourceSpan: this.decoder.spanFromIndices(propStart, nameEnd),
              lexerDiagIds: [],
            });
            this.activePropStartIdx = -1;
            this.cursor = nameEnd;
            this.mode = 'JSX_OPEN_TAG';
            continue mainLoop;
          }

          // Has `=`
          let v = afterName + 1;
          while (v < N && isWhitespace(this.decoder.charAt(v))) v += 1;
          if (v >= N) {
            if (isStreaming) {
              // ATTRIBUTE_VALUE_IN_PROGRESS (`<Slider min=`)
              this.cursor = propStart;
              break mainLoop;
            }
            // EOF right after `=`
            for (let k = propStart + 1; k < N; k += 1) this.visitScalar(k);
            this.attachIncompleteEofAttributeToFrame(frame, propName, propStart, N, []);
            this.activePropStartIdx = -1;
            this.cursor = N;
            this.mode = 'JSX_OPEN_TAG';
            break mainLoop;
          }

          const vc = this.decoder.charAt(v);
          if (vc === '"' || vc === "'") {
            for (let k = propStart + 1; k <= v; k += 1) this.visitScalar(k);
            this.activeAttrStr = {
              propName,
              propStartIdx: propStart,
              quoteChar: vc,
              strStartIdx: v + 1,
              escaped: false,
            };
            this.activePropStartIdx = -1;
            this.cursor = v + 1;
            this.mode = 'JSX_ATTRIBUTE_STRING';
            continue mainLoop;
          }

          if (vc === '{') {
            for (let k = propStart + 1; k <= v; k += 1) this.visitScalar(k);
            this.activeExpr = {
              owner: 'attr',
              propName,
              propStartIdx: propStart,
              openBraceIdx: v,
              braceDepth: 1,
              subMode: 'CODE',
              escaped: false,
              tmplBraceStack: [],
              flushedExprIdx: v + 1,
              flushedExprChunks: [],
            };
            this.activePropStartIdx = -1;
            this.cursor = v + 1;
            this.mode = 'JSX_EXPRESSION';
            continue mainLoop;
          }

          // Unquoted invalid attribute value
          let k = v;
          while (
            k < N &&
            !isWhitespace(this.decoder.charAt(k)) &&
            this.decoder.charAt(k) !== '>' &&
            !this.decoder.matchStr(k, '/>')
          ) {
            k += 1;
          }
          if (k >= N && isStreaming) {
            this.cursor = propStart;
            break mainLoop;
          }
          for (let s = propStart + 1; s < k; s += 1) this.visitScalar(s);
          const unqDiag = this.diagTable.emit({
            code: 'IUI-E204',
            severity: 'error',
            category: 'syntax',
            sourceSpan: this.decoder.spanFromIndices(propStart, k),
            message: `Attribute "${propName}" must use quoted string or {expression} value`,
            recoveryAction: 'drop_prop',
            affectedBlock: frame.scopeId,
            recoverable: true,
          });
          this.attachCompletedAttributeToFrame(frame, {
            name: propName,
            valueKind: 'string',
            literalValue: this.decoder.sliceText(v, k),
            exprRaw: null,
            exprStartIdx: -1,
            exprEndIdx: -1,
            sourceSpan: this.decoder.spanFromIndices(propStart, k),
            lexerDiagIds: [unqDiag],
          });
          this.activePropStartIdx = -1;
          this.cursor = k;
          this.mode = 'JSX_OPEN_TAG';
          continue mainLoop;
        }

        case 'JSX_ATTRIBUTE_STRING': {
          // Persistent cursor state: 256KiB attribute strings scan O(Δn) with ZERO rewind!
          const attrStr = this.activeAttrStr!;
          const frame = this.jsxStack[this.jsxStack.length - 1];
          const pos = this.cursor;
          const ch = this.visitScalar(pos);

          if (attrStr.escaped) {
            attrStr.escaped = false;
            this.cursor = pos + 1;
            continue mainLoop;
          }
          if (ch === '\\') {
            if (pos + 1 >= N && !isStreaming) {
              // Trailing single `\` at final EOF inside unclosed string does not escape past EOF
              this.cursor = pos + 1;
              continue mainLoop;
            }
            attrStr.escaped = true;
            this.cursor = pos + 1;
            continue mainLoop;
          }
          if (ch === attrStr.quoteChar) {
            const literalValue = this.decoder.sliceText(attrStr.strStartIdx, pos);
            const propEndIdx = pos + 1;
            this.activeAttrStr = null;
            this.cursor = propEndIdx;
            this.attachCompletedAttributeToFrame(frame, {
              name: attrStr.propName,
              valueKind: 'string',
              literalValue,
              exprRaw: null,
              exprStartIdx: -1,
              exprEndIdx: -1,
              sourceSpan: this.decoder.spanFromIndices(attrStr.propStartIdx, propEndIdx),
              lexerDiagIds: [],
            });
            this.mode = 'JSX_OPEN_TAG';
            continue mainLoop;
          }
          this.cursor = pos + 1;
          continue mainLoop;
        }

        case 'JSX_EXPRESSION': {
          // Persistent cursor state: 256KiB nested JS expressions scan O(Δn) with ZERO rewind!
          const expr = this.activeExpr!;
          const frame = this.jsxStack[this.jsxStack.length - 1];
          const pos = this.cursor;
          const ch = this.visitScalar(pos);

          if (expr.subMode === 'CODE') {
            if (ch === '/') {
              if (pos + 1 >= N && isStreaming) break mainLoop;
              const next = this.decoder.charAt(pos + 1);
              if (next === '/') {
                this.visitScalar(pos + 1);
                expr.subMode = 'LINE_COMMENT';
                this.cursor = pos + 2;
                continue mainLoop;
              }
              if (next === '*') {
                this.visitScalar(pos + 1);
                expr.subMode = 'BLOCK_COMMENT';
                this.cursor = pos + 2;
                continue mainLoop;
              }
            } else if (ch === "'") {
              expr.subMode = 'SINGLE';
              expr.escaped = false;
              this.cursor = pos + 1;
              continue mainLoop;
            } else if (ch === '"') {
              expr.subMode = 'DOUBLE';
              expr.escaped = false;
              this.cursor = pos + 1;
              continue mainLoop;
            } else if (ch === '`') {
              expr.subMode = 'TEMPLATE';
              expr.escaped = false;
              this.cursor = pos + 1;
              continue mainLoop;
            } else if (ch === '{') {
              if (expr.tmplBraceStack.length > 0) {
                expr.tmplBraceStack[expr.tmplBraceStack.length - 1] += 1;
              } else {
                expr.braceDepth += 1;
              }
            } else if (ch === '}') {
              if (expr.tmplBraceStack.length > 0) {
                expr.tmplBraceStack[expr.tmplBraceStack.length - 1] -= 1;
                if (expr.tmplBraceStack[expr.tmplBraceStack.length - 1] === 0) {
                  expr.tmplBraceStack.pop();
                  expr.subMode = 'TEMPLATE';
                  expr.escaped = false;
                }
              } else {
                expr.braceDepth -= 1;
                if (expr.braceDepth === 0) {
                  const closeEnd = pos + 1;
                  const exprStartIdx = expr.openBraceIdx + 1;
                  const exprEndIdx = pos;
                  let exprRaw: string;
                  if (expr.flushedExprChunks.length > 0 && exprEndIdx >= expr.flushedExprIdx) {
                    if (exprEndIdx > expr.flushedExprIdx) {
                      expr.flushedExprChunks.push(this.decoder.sliceText(expr.flushedExprIdx, exprEndIdx));
                    }
                    if (expr.flushedExprChunks.length === 1) {
                      exprRaw = expr.flushedExprChunks[0];
                    } else {
                      exprRaw = expr.flushedExprChunks.join('');
                      this.assembledTextJoinBytes += Math.max(
                        0,
                        this.decoder.endByteOf(exprEndIdx) - this.decoder.startByteOf(exprStartIdx),
                      );
                    }
                  } else {
                    exprRaw = this.decoder.sliceText(exprStartIdx, exprEndIdx);
                  }
                  const finished = expr;
                  this.activeExpr = null;
                  this.cursor = closeEnd;

                  if (finished.owner === 'spread') {
                    frame.diagIds.push(
                      this.diagTable.emit({
                        code: 'IUI-E204',
                        severity: 'error',
                        category: 'component',
                        sourceSpan: this.decoder.spanFromIndices(finished.openBraceIdx, closeEnd),
                        message: 'JSX spread attributes ({...props}) are forbidden in IUI Language v1.0',
                        recoveryAction: 'drop_prop',
                        affectedBlock: frame.scopeId,
                        recoverable: true,
                      }),
                    );
                    this.mode = 'JSX_OPEN_TAG';
                  } else if (finished.owner === 'attr') {
                    this.attachCompletedAttributeToFrame(frame, {
                      name: finished.propName,
                      valueKind: 'expression',
                      literalValue: null,
                      exprRaw,
                      exprStartIdx,
                      exprEndIdx,
                      sourceSpan: this.decoder.spanFromIndices(finished.propStartIdx, closeEnd),
                      lexerDiagIds: [],
                    });
                    this.mode = 'JSX_OPEN_TAG';
                  } else {
                    this.attachCompletedChildExpression(
                      frame,
                      exprRaw,
                      exprStartIdx,
                      exprEndIdx,
                      finished.openBraceIdx,
                      closeEnd,
                    );
                    this.mode = 'JSX_CHILDREN';
                  }
                  continue mainLoop;
                }
              }
            }
            this.cursor = pos + 1;
            continue mainLoop;
          }

          if (expr.subMode === 'LINE_COMMENT') {
            if (ch === '\n' || ch === '\r') expr.subMode = 'CODE';
            this.cursor = pos + 1;
            continue mainLoop;
          }

          if (expr.subMode === 'BLOCK_COMMENT') {
            if (ch === '*') {
              if (pos + 1 >= N && isStreaming) break mainLoop;
              if (pos + 1 < N && this.decoder.charAt(pos + 1) === '/') {
                this.visitScalar(pos + 1);
                expr.subMode = 'CODE';
                this.cursor = pos + 2;
                continue mainLoop;
              }
            }
            this.cursor = pos + 1;
            continue mainLoop;
          }

          if (expr.subMode === 'SINGLE' || expr.subMode === 'DOUBLE') {
            const q = expr.subMode === 'SINGLE' ? "'" : '"';
            if (expr.escaped) expr.escaped = false;
            else if (ch === '\\') expr.escaped = true;
            else if (ch === q) expr.subMode = 'CODE';
            this.cursor = pos + 1;
            continue mainLoop;
          }

          if (expr.subMode === 'TEMPLATE') {
            if (expr.escaped) {
              expr.escaped = false;
              this.cursor = pos + 1;
              continue mainLoop;
            }
            if (ch === '\\') {
              expr.escaped = true;
              this.cursor = pos + 1;
              continue mainLoop;
            }
            if (ch === '`') {
              expr.subMode = 'CODE';
              this.cursor = pos + 1;
              continue mainLoop;
            }
            if (ch === '$') {
              if (pos + 1 >= N && isStreaming) break mainLoop;
              if (pos + 1 < N && this.decoder.charAt(pos + 1) === '{') {
                this.visitScalar(pos + 1);
                expr.tmplBraceStack.push(1);
                expr.subMode = 'CODE';
                this.cursor = pos + 2;
                continue mainLoop;
              }
            }
            this.cursor = pos + 1;
            continue mainLoop;
          }
          continue mainLoop;
        }

        case 'JSX_CHILDREN': {
          const frame = this.jsxStack[this.jsxStack.length - 1];
          const pos = this.cursor;
          const ch = this.visitScalar(pos);

          if (ch === '{') {
            this.finalizeFrameTextRun(frame, pos);
            this.activeExpr = {
              owner: 'child',
              propName: '',
              propStartIdx: pos,
              openBraceIdx: pos,
              braceDepth: 1,
              subMode: 'CODE',
              escaped: false,
              tmplBraceStack: [],
              flushedExprIdx: pos + 1,
              flushedExprChunks: [],
            };
            this.cursor = pos + 1;
            this.mode = 'JSX_EXPRESSION';
            continue mainLoop;
          }

          if (ch === '<') {
            if (pos + 1 >= N && isStreaming) {
              // Trailing `<` inside JSX children: flush non-whitespace text delta, hold `<` as PENDING_DELIMITER!
              this.flushStreamingFrameTextRunDelta(frame, pos);
              this.mode = 'PENDING_DELIMITER';
              break mainLoop;
            }

            if (this.decoder.matchStr(pos, '</')) {
              this.finalizeFrameTextRun(frame, pos);
              this.visitScalar(pos + 1);
              this.closeTagStartIdx = pos;
              this.cursor = pos + 2;
              this.mode = 'JSX_CLOSE_TAG';
              continue mainLoop;
            }

            if (
              this.decoder.matchStr(pos, '<>') ||
              (pos + 1 < N && isUpperAscii(this.decoder.charAt(pos + 1)))
            ) {
              this.finalizeFrameTextRun(frame, pos);
              if (!this.startJsxElementOrFragment(pos, N, isStreaming)) {
                break mainLoop;
              }
              continue mainLoop;
            }

            // Raw lowercase HTML tag inside JSX (`<div>...</div>` or `<script>...</script>`)
            if (pos + 1 < N && isLowerAscii(this.decoder.charAt(pos + 1))) {
              let k = pos + 1;
              while (k < N && this.decoder.charAt(k) !== '>') k += 1;
              if (k >= N && isStreaming) {
                this.flushStreamingFrameTextRunDelta(frame, pos);
                break mainLoop;
              }
              this.finalizeFrameTextRun(frame, pos);
              if (k < N) k += 1;
              for (let v = pos + 1; v < k; v += 1) this.visitScalar(v);
              const tagSlice = this.decoder
                .sliceText(pos + 1, Math.min(k, pos + 20))
                .split(/[\s/>]/)[0]
                .toLowerCase();
              const isSelfClose = k >= 2 && this.decoder.matchStr(k - 2, '/>');
              const isDanger = ACTIVE_DANGEROUS_HTML_TAGS.has(tagSlice);
              const code: 'IUI-E405' | 'IUI-E203' = isDanger ? 'IUI-E405' : 'IUI-E203';
              const msg = isDanger
                ? `Disallowed raw HTML tag <${tagSlice}> inside JSX`
                : `Raw lowercase HTML tag <${tagSlice}> is not an allowed PascalCase atomic component`;

              if (!isSelfClose) {
                this.rawHtmlIso = {
                  startIdx: pos,
                  tagEndIdx: k,
                  closeSeqLower: `</${tagSlice}>`,
                  errorCode: code,
                  message: msg,
                  context: 'jsx_child',
                };
                this.cursor = k;
                this.mode = 'RAW_HTML_ISOLATION';
                continue mainLoop;
              }

              const span = this.decoder.spanFromIndices(pos, k);
              const dId = this.diagTable.emit({
                code,
                severity: 'error',
                category: isDanger ? 'security' : 'component',
                sourceSpan: span,
                message: msg,
                recoveryAction: 'isolate_node',
                affectedBlock: frame.scopeId,
                recoverable: true,
              });
              this.attachJsxChildErrorNode(frame, code, 'isolate_node', pos, k, [dId]);
              this.cursor = k;
              continue mainLoop;
            }

            // Stray raw `<` inside JSX children
            this.finalizeFrameTextRun(frame, pos);
            const span = this.decoder.spanFromIndices(pos, pos + 1);
            const dId = this.diagTable.emit({
              code: 'IUI-E101',
              severity: 'error',
              category: 'syntax',
              sourceSpan: span,
              message: 'Unexpected raw "<" inside JSX children (use {\'<\'} expression instead)',
              recoveryAction: 'isolate_node',
              affectedBlock: frame.scopeId,
              recoverable: true,
            });
            this.attachJsxChildErrorNode(frame, 'IUI-E101', 'isolate_node', pos, pos + 1, [dId]);
            this.cursor = pos + 1;
            continue mainLoop;
          }

          // Plain JSXText scalar (bulk fast-scan when advancing at frontier)
          if (frame.textRunStartIdx === -1) {
            frame.textRunStartIdx = pos;
            frame.textRunAllWhitespace = true;
            frame.textRunFirstVisibleIdx = -1;
            frame.textRunHasLineBreak = false;
            frame.textRunEmittedNodeId = null;
            frame.textRunOrdinalIdx = -1;
            frame.textRunFlushedEndIdx = pos;
            frame.textRunChunks = [];
          }
          if (ch === '\r' || ch === '\n') {
            frame.textRunHasLineBreak = true;
          } else if (ch !== ' ' && ch !== '\t') {
            if (frame.textRunAllWhitespace) {
              frame.textRunFirstVisibleIdx = pos;
            }
            frame.textRunAllWhitespace = false;
          }
          if (pos + 1 < N && pos + 1 >= this.maxVisitedScalar) {
            const scratch = this.plainTextScanScratch;
            scratch.bytesVisited = 0;
            scratch.hasLineBreak = frame.textRunHasLineBreak;
            scratch.firstVisibleIdx = frame.textRunFirstVisibleIdx;
            const endPos = this.decoder.scanPlainJsxText(pos + 1, N, scratch);
            if (endPos > pos + 1) {
              this.lexicalBytesVisited += scratch.bytesVisited;
              this.maxVisitedScalar = endPos;
              frame.textRunHasLineBreak = scratch.hasLineBreak;
              if (scratch.firstVisibleIdx !== -1) {
                frame.textRunFirstVisibleIdx = scratch.firstVisibleIdx;
                frame.textRunAllWhitespace = false;
              }
              this.cursor = endPos;
              continue mainLoop;
            }
          }
          this.cursor = pos + 1;
          continue mainLoop;
        }

        case 'JSX_CLOSE_TAG': {
          const frame = this.jsxStack[this.jsxStack.length - 1];
          const closeStart = this.closeTagStartIdx;
          const afterSlash = closeStart + 2;

          if (frame.isFragment) {
            if (afterSlash >= N && isStreaming) {
              this.cursor = closeStart;
              break mainLoop;
            }
            if (afterSlash < N && this.decoder.charAt(afterSlash) === '>') {
              this.visitScalar(afterSlash);
              const endIdx = afterSlash + 1;
              this.closeTagStartIdx = -1;
              this.cursor = endIdx;
              this.popAndFinalizeJsxFrame(endIdx, true, isStreaming);
              continue mainLoop;
            }
            // Mismatched closing tag inside JSXFragment (scan to `>`)
            let k = afterSlash;
            while (k < N && this.decoder.charAt(k) !== '>') k += 1;
            if (k >= N && isStreaming) {
              this.cursor = closeStart;
              break mainLoop;
            }
            if (k < N) k += 1;
            for (let v = afterSlash; v < k; v += 1) this.visitScalar(v);
            frame.hadMismatch = true;
            frame.diagIds.push(
              this.diagTable.emit({
                code: 'IUI-E202',
                severity: 'error',
                category: 'syntax',
                sourceSpan: this.decoder.spanFromIndices(closeStart, k),
                message: 'Mismatched closing tag inside JSXFragment (expected "</>")',
                recoveryAction: 'isolate_block',
                affectedBlock: frame.scopeId,
                recoverable: true,
              }),
            );
            this.closeTagStartIdx = -1;
            this.cursor = k;
            if (!isStreaming) {
              frame.diagIds.push(
                this.diagTable.emit({
                  code: isTruncated ? 'IUI-E501' : 'IUI-E201',
                  severity: 'error',
                  category: isTruncated ? 'recovery' : 'syntax',
                  sourceSpan: this.decoder.spanFromIndices(frame.startIdx, k),
                  message: 'Unclosed JSXFragment at end of input',
                  recoveryAction: 'isolate_block',
                  affectedBlock: frame.scopeId,
                  recoverable: true,
                }),
              );
            }
            this.popAndFinalizeJsxFrame(k, false, isStreaming);
            continue mainLoop;
          }

          // Named element closing tag `</ComponentName>`
          let k = afterSlash;
          while (k < N && isIdentPart(this.decoder.charAt(k))) k += 1;
          const closeName = this.decoder.sliceText(afterSlash, k);
          while (k < N && isWhitespace(this.decoder.charAt(k))) k += 1;

          if (k >= N && isStreaming) {
            // PENDING_CLOSING_TAG (`</Ca`)
            this.cursor = closeStart;
            break mainLoop;
          }

          if (k < N && this.decoder.charAt(k) === '>') {
            k += 1;
            for (let v = afterSlash; v < k; v += 1) this.visitScalar(v);
            this.closeTagStartIdx = -1;
            this.cursor = k;
            if (closeName === frame.componentName) {
              this.popAndFinalizeJsxFrame(k, true, isStreaming);
            } else {
              frame.hadMismatch = true;
              frame.diagIds.push(
                this.diagTable.emit({
                  code: 'IUI-E202',
                  severity: 'error',
                  category: 'syntax',
                  sourceSpan: this.decoder.spanFromIndices(closeStart, k),
                  message: `Mismatched closing tag </${closeName}> for <${frame.componentName}>`,
                  recoveryAction: 'isolate_block',
                  affectedBlock: frame.scopeId,
                  recoverable: true,
                }),
              );
              this.popAndFinalizeJsxFrame(k, false, isStreaming);
            }
            continue mainLoop;
          }

          // Malformed closing tag (`</Card@>`)
          const endBad = Math.min(N, k + 1);
          for (let v = afterSlash; v < endBad; v += 1) this.visitScalar(v);
          frame.hadMismatch = true;
          frame.diagIds.push(
            this.diagTable.emit({
              code: 'IUI-E202',
              severity: 'error',
              category: 'syntax',
              sourceSpan: this.decoder.spanFromIndices(closeStart, endBad),
              message: `Malformed closing tag inside <${frame.componentName}>`,
              recoveryAction: 'isolate_block',
              affectedBlock: frame.scopeId,
              recoverable: true,
            }),
          );
          this.closeTagStartIdx = -1;
          this.cursor = endBad;
          this.popAndFinalizeJsxFrame(endBad, false, isStreaming);
          continue mainLoop;
        }

        case 'JSX_DEPTH_OVERFLOW_SYNC': {
          let scan = this.cursor;
          while (
            scan < N &&
            this.decoder.charAt(scan) !== '\n' &&
            this.decoder.charAt(scan) !== '\r'
          ) {
            this.visitScalar(scan);
            scan += 1;
          }
          if (scan >= N && isStreaming) {
            this.cursor = scan;
            break mainLoop;
          }
          const startIdx = this.depthOverflowStartIdx;
          this.depthOverflowStartIdx = -1;
          this.cursor = scan;
          const depthAttempted = this.jsxStack.length + 1;
          const span = this.decoder.spanFromIndices(startIdx, scan);
          const parentFrame =
            this.jsxStack.length > 0 ? this.jsxStack[this.jsxStack.length - 1] : null;
          const dId = this.diagTable.emit({
            code: 'IUI-E502',
            severity: 'error',
            category: 'limits',
            sourceSpan: span,
            message: `JSX nesting depth ${depthAttempted} exceeds maxJsxDepth (${this.limits.maxJsxDepth})`,
            recoveryAction: 'isolate_block',
            affectedBlock: parentFrame ? parentFrame.scopeId : null,
            recoverable: true,
          });
          if (parentFrame) {
            this.attachJsxChildErrorNode(parentFrame, 'IUI-E502', 'isolate_block', startIdx, scan, [dId]);
            this.mode = 'JSX_CHILDREN';
          } else {
            this.emitTopLevelErrorNode('IUI-E502', 'isolate_block', startIdx, scan, [dId]);
            this.mode = 'MARKDOWN';
          }
          continue mainLoop;
        }

        case 'RAW_HTML_ISOLATION': {
          const iso = this.rawHtmlIso!;
          const closeLen = iso.closeSeqLower.length;
          let foundAt = -1;
          const searchStart = Math.max(iso.tagEndIdx, this.cursor - closeLen);
          for (let s = searchStart; s + closeLen <= N; s += 1) {
            if (this.decoder.sliceText(s, s + closeLen).toLowerCase() === iso.closeSeqLower) {
              foundAt = s + closeLen;
              break;
            }
          }
          if (foundAt !== -1) {
            for (let v = this.cursor; v < foundAt; v += 1) this.visitScalar(v);
            this.finalizeRawHtmlIsolation(iso, foundAt);
            this.rawHtmlIso = null;
            this.cursor = foundAt;
            continue mainLoop;
          }
          for (let v = this.cursor; v < N; v += 1) this.visitScalar(v);
          this.cursor = N;
          if (!isStreaming) {
            // Matching closing HTML tag never arrived -> isolate just `<tag>` and continue parsing after `tagEndIdx`!
            this.finalizeRawHtmlIsolation(iso, iso.tagEndIdx);
            const resumeAt = iso.tagEndIdx;
            this.rawHtmlIso = null;
            this.cursor = resumeAt;
            continue mainLoop;
          }
          break mainLoop;
        }

        default:
          break mainLoop;
      }
    }

    const tLexEnd = performance.now();
    this.lexicalScanMs += tLexEnd - tLexStart;

    // Handle chunk-end streaming preview OR final stream termination!
    const tSynStart = performance.now();
    if (isStreaming) {
      this.emitChunkEndStreamingState(N);
    } else {
      this.finalizeEndOfStream(N, termination, isTruncated);
    }
    this.syntaxProcessMs += performance.now() - tSynStart;
  }

  private startJsxElementOrFragment(pos: number, N: number, isStreaming: boolean): boolean {
    const depth = this.jsxStack.length + 1;
    if (depth > this.limits.maxJsxDepth) {
      this.depthOverflowStartIdx = pos;
      this.cursor = pos + 1;
      this.mode = 'JSX_DEPTH_OVERFLOW_SYNC';
      return true;
    }

    const parentFrame = this.jsxStack.length > 0 ? this.jsxStack[this.jsxStack.length - 1] : null;
    if (this.decoder.matchStr(pos, '<>')) {
      this.visitScalar(pos + 1);
      const bScope = parentFrame ? parentFrame.blockScope : this.analyzer.ensureBlockScopeForJsx();
      const parentScopePath = parentFrame ? parentFrame.nodeId : bScope.blockId;
      const ordinalIdx = parentFrame ? parentFrame.childOrdinalCounter++ : this.nextTopIndex();
      const nodeId = `${parentScopePath}/Fragment:${ordinalIdx}`;
      this.jsxStack.push({
        isFragment: true,
        componentName: 'Fragment',
        contract: null,
        blockScope: bScope,
        scopeId: bScope.blockId,
        jsxLocalScope: { scopeKind: 'jsx_local', scopeId: bScope.blockId, parentScopeId: 'doc' },
        parentScopePath,
        ordinalIdx,
        startIdx: pos,
        localKey: null,
        nodeId,
        emittedNodeId: null,
        emittedOpenTagProgram: false,
        openTagClosed: true,
        openTagEndIdx: pos + 2,
        openingTagSpanCache: undefined,
        selfClosing: false,
        hadMismatch: false,
        attributes: [],
        events: [],
        exprEstreeMap: null,
        seenPropNames: null,
        seenLiteralSiblingKeys: null,
        committedChildren: [],
        childOrdinalCounter: 0,
        diagIds: [],
        headComponentDiagIds: [],
        transientAutoCloseDiagId: null,
        childRejectedOrErrorCount: 0,
        childDeferredExprCount: 0,
        hasInteractiveSubtree: false,
        textRunStartIdx: -1,
        textRunAllWhitespace: true,
        textRunFirstVisibleIdx: -1,
        textRunHasLineBreak: false,
        textRunEmittedNodeId: null,
        textRunOrdinalIdx: -1,
        textRunFlushedEndIdx: -1,
        textRunChunks: [],
        milestoneEvaluatedStageMask: 0,
      });
      this.openTagClosedNodeIds.add(nodeId);
      this.cursor = pos + 2;
      this.mode = 'JSX_CHILDREN';
      return true;
    }

    // PascalCase `<ComponentName`
    let i = pos + 1;
    while (i < N && isIdentPart(this.decoder.charAt(i))) {
      i += 1;
    }
    if (i >= N && isStreaming) {
      // IDENTIFIER_IN_PROGRESS (`<But` right at chunk end — hold at `pos` with ZERO premature IUI-E203!)
      this.cursor = pos;
      return false;
    }

    for (let v = pos + 1; v < i; v += 1) this.visitScalar(v);
    const componentName = this.decoder.sliceText(pos + 1, i);
    const bScope = parentFrame ? parentFrame.blockScope : this.analyzer.ensureBlockScopeForJsx();
    const parentScopePath = parentFrame ? parentFrame.nodeId : bScope.blockId;
    const ordinalIdx = parentFrame ? parentFrame.childOrdinalCounter++ : this.nextTopIndex();
    const nodeId = `${parentScopePath}/${componentName}:${ordinalIdx}`;
    const diagIds: number[] = [];

    const contract = this.analyzer.validateComponentHead(
      componentName,
      this.decoder.spanFromIndices(pos, i),
      bScope.blockId,
      parentFrame ? parentFrame.contract : null,
      diagIds,
    );

    this.jsxStack.push({
      isFragment: false,
      componentName,
      contract,
      blockScope: bScope,
      scopeId: bScope.blockId,
      jsxLocalScope: { scopeKind: 'jsx_local', scopeId: bScope.blockId, parentScopeId: 'doc' },
      parentScopePath,
      ordinalIdx,
      startIdx: pos,
      localKey: null,
      nodeId,
      emittedNodeId: null,
      emittedOpenTagProgram: false,
      openTagClosed: false,
      openTagEndIdx: -1,
      openingTagSpanCache: undefined,
      selfClosing: false,
      hadMismatch: false,
      attributes: [],
      events: [],
      exprEstreeMap: null,
      seenPropNames: null,
      seenLiteralSiblingKeys: null,
      committedChildren: [],
      childOrdinalCounter: 0,
      diagIds,
      headComponentDiagIds: diagIds.length === 0 ? [] : [...diagIds],
      transientAutoCloseDiagId: null,
      childRejectedOrErrorCount: 0,
      childDeferredExprCount: 0,
      hasInteractiveSubtree: false,
      textRunStartIdx: -1,
      textRunAllWhitespace: true,
      textRunFirstVisibleIdx: -1,
      textRunHasLineBreak: false,
      textRunEmittedNodeId: null,
      textRunOrdinalIdx: -1,
      textRunFlushedEndIdx: -1,
      textRunChunks: [],
      milestoneEvaluatedStageMask: 0,
    });
    this.cursor = i;
    this.mode = 'JSX_OPEN_TAG';
    return true;
  }

  private attachCompletedChildExpression(
    frame: OpenJsxFrame,
    exprRaw: string,
    exprStartIdx: number,
    exprEndIdx: number,
    openBraceIdx: number,
    closeEndIdx: number,
  ): void {
    const trimmed = exprRaw.trim();
    if (
      (trimmed.startsWith('/*') &&
        trimmed.endsWith('*/') &&
        trimmed.indexOf('*/') === trimmed.length - 2) ||
      trimmed.length === 0
    ) {
      return; // JSX comment `{/* ... */}` or empty `{}` skipped cleanly!
    }

    const tAst = performance.now();
    this.ensureParentFrameEmitted(frame);
    const cIdx = frame.childOrdinalCounter++;
    const span = this.decoder.spanFromIndices(openBraceIdx, closeEndIdx);
    this.checkNodeBudget(span, frame.scopeId);
    this.astNodesCreated += 1;

    const exprNodeId = `${frame.nodeId}/Expr:${cIdx}`;
    const r = this.analyzer.analyzeClosedJsxExpression(
      exprRaw,
      exprStartIdx,
      exprEndIdx,
      span,
      frame.blockScope,
      frame.nodeId,
      exprNodeId,
      'PURE_RENDER',
    );
    let exprNode = r.exprNode;
    const exprDiagIds = [...r.diagIds];
    let progDelta: GeneratedBlockProgramDelta | null = null;
    if (r.estree && exprNode.executionEligibility === 'ELIGIBLE') {
      progDelta = this.codegen.compileChildRenderExpression({
        exprNodeId,
        rawExpr: exprRaw,
        estree: r.estree,
        referencedIdentifiers: exprNode.referencedIdentifiers,
        nestedJsxElements: exprNode.nestedJsxElements,
        parentNodeId: frame.nodeId,
        ordinalIndex: cIdx,
        sourceSpan: span,
        blockScope: frame.blockScope,
        analyzer: this.analyzer,
      });
      if (progDelta.codegenFailures.length > 0) {
        const cgDiagIds = this.emitCodegenFailureDiagnostics(progDelta.codegenFailures);
        exprDiagIds.push(...cgDiagIds);
        exprNode = {
          ...exprNode,
          completionStatus: 'REJECTED',
          executionEligibility: 'BLOCKED_INVALID',
          diagnosticRefs: exprDiagIds,
        };
      }
    } else {
      progDelta = this.codegen.recordBlockedChildExpressionInstruction({
        exprNodeId,
        blockId: frame.scopeId,
        scopeId: frame.scopeId,
        parentNodeId: frame.nodeId,
        ordinalIndex: cIdx,
        completionStatus: exprNode.completionStatus,
        executionEligibility: exprNode.executionEligibility,
        sourceSpan: span,
      });
    }

    frame.committedChildren.push(exprNode);
    if (exprNode.containsJsx) {
      frame.hasInteractiveSubtree = true;
      this.hasSeenInteractiveSubtree = true;
    }
    if (exprNode.completionStatus === 'REJECTED') {
      frame.childRejectedOrErrorCount += 1;
    }

    this.diagTable.bindNodeDiagnostics(exprNodeId, exprDiagIds);
    this.collector.addOp({
      op: 'INSERT_NODE',
      node: {
        nodeId: exprNodeId,
        nodeType: 'Expression',
        parentNodeId: frame.nodeId,
        index: cIdx,
        blockId: frame.scopeId,
        scopeKind: 'jsx_local',
        scopeId: frame.scopeId,
        parentScopeId: 'doc',
        parentScopePath: frame.nodeId,
        localKey: null,
        componentName: null,
        synthetic: false,
        completionStatus: exprNode.completionStatus,
        executionEligibility: exprNode.executionEligibility,
        sourceSpan: span,
        expressionMeta: {
          raw: exprNode.raw,
          estreeKind: exprNode.estreeKind,
          referencedIdentifiers: exprNode.referencedIdentifiers,
          containsJsx: exprNode.containsJsx,
          ...(exprNode.nestedJsxElements ? { nestedJsxElements: exprNode.nestedJsxElements } : {}),
        },
      },
    });

    if (progDelta) {
      this.collector.mergeProgramDelta(progDelta);
    }
    this.astBuildUpdateMs += performance.now() - tAst;
  }

  private lockJsBlockScope(js: ActiveJsBlockState): void {
    if (!js.nodeId) {
      const { scopeId, parentScopeId, targetBlock } = this.analyzer.resolveScopeForJsBlock(
        js.scopeMode,
        js.explicitBlockName,
      );
      js.scopeId = scopeId;
      js.parentScopeId = parentScopeId;
      js.targetBlock = targetBlock;
      js.nodeId = `${scopeId}/js:${js.topIndex}`;
      for (const dId of js.diagIds) {
        const d = this.diagTable.get(dId);
        if (d && d.affectedBlock === null) d.affectedBlock = scopeId;
      }
    }
    if (js.emittedPatchNodeId !== null && js.emittedPatchNodeId !== js.nodeId) {
      const oldId = js.emittedPatchNodeId;
      js.emittedPatchNodeId = js.nodeId;
      const span = this.decoder.spanFromIndices(js.startIdx, this.decoder.length);
      this.collector.addOp({
        op: 'REPLACE_EPHEMERAL',
        targetNodeId: oldId,
        replacement: {
          nodeId: js.nodeId,
          nodeType: 'JavaScriptBlock',
          parentNodeId: null,
          index: js.topIndex,
          blockId: js.scopeId,
          scopeKind: js.scopeMode === 'document' ? 'document' : 'block',
          scopeId: js.scopeId,
          parentScopeId: js.parentScopeId,
          parentScopePath: js.scopeId,
          localKey: null,
          componentName: null,
          synthetic: false,
          completionStatus: 'PENDING',
          executionEligibility: 'DEFERRED_INCOMPLETE',
          sourceSpan: span,
          jsBlockMeta: {
            blockScopeMode: js.scopeMode,
            explicitBlockName: js.explicitBlockName,
            closed: false,
            rawCode: '',
            declarations: [],
            stateDeclarations: [],
            derivedDeclarations: [],
            resourceReferences: [],
            helperFunctions: [],
          },
        },
      });
    }
  }

  private finalizeClosedJsBlock(bodyEndIdx: number, blockEndIdx: number): void {
    const js = this.activeJs!;
    this.activeJs = null;
    this.lockJsBlockScope(js);

    if (js.transientStreamingDiagId !== null) {
      this.diagTable.retire(js.transientStreamingDiagId);
      js.transientStreamingDiagId = null;
    }

    const jsBytes = this.decoder.endByteOf(bodyEndIdx) - this.decoder.startByteOf(js.bodyStartIdx);
    let rawCode: string;
    let trailingJsDelta: string | null = null;
    if (!js.emittedOpenPatch) {
      rawCode = this.decoder.sliceText(js.bodyStartIdx, bodyEndIdx);
    } else if (bodyEndIdx >= js.flushedRawEndIdx) {
      if (bodyEndIdx > js.flushedRawEndIdx) {
        trailingJsDelta = this.decoder.sliceText(js.flushedRawEndIdx, bodyEndIdx);
        js.flushedChunks.push(trailingJsDelta);
      }
      if (js.flushedChunks.length <= 1) {
        rawCode = js.flushedChunks[0] ?? '';
      } else {
        rawCode = js.flushedChunks.join('');
        this.assembledTextJoinBytes += Math.max(0, jsBytes);
      }
    } else {
      // 1..2 provisional trailing `:` chars were flushed in prior chunk before `:::` closed
      const joined = js.flushedChunks.length <= 1 ? (js.flushedChunks[0] ?? '') : js.flushedChunks.join('');
      if (js.flushedChunks.length > 1) {
        this.assembledTextJoinBytes += Math.max(0, jsBytes);
      }
      rawCode = joined.slice(0, Math.max(0, joined.length - (js.flushedRawEndIdx - bodyEndIdx)));
    }
    const span = this.decoder.spanFromIndices(js.startIdx, blockEndIdx);
    this.checkNodeBudget(span, js.scopeId !== 'pending' ? js.scopeId : null);

    if (jsBytes > this.limits.maxJsBlockBytes) {
      js.diagIds.push(
        this.diagTable.emit({
          code: 'IUI-E504',
          severity: 'error',
          category: 'limits',
          sourceSpan: span,
          message: `JavaScript block size ${jsBytes}B exceeds maxJsBlockBytes (${this.limits.maxJsBlockBytes}B)`,
          recoveryAction: 'isolate_block',
          affectedBlock: js.scopeId !== 'pending' ? js.scopeId : null,
          recoverable: true,
        }),
      );
    }

    const analyzed = this.analyzer.analyzeClosedJsBlock({
      topIndex: js.topIndex,
      startIdx: js.startIdx,
      endIdx: blockEndIdx,
      bodyStartIdx: js.bodyStartIdx,
      bodyEndIdx,
      sourceSpan: span,
      blockScopeMode: js.scopeMode,
      explicitBlockName: js.explicitBlockName,
      rawCode,
      lexerDiagIds: js.diagIds,
      preResolvedScope: {
        scopeId: js.scopeId,
        parentScopeId: js.parentScopeId,
        targetBlock: js.targetBlock,
      },
    });

    let finalJsNode = analyzed.astNode;
    const finalJsDiagIds = [...analyzed.diagIds];
    let jsProgDelta: GeneratedBlockProgramDelta | null = null;
    if (analyzed.estree && finalJsNode.executionEligibility === 'ELIGIBLE') {
      jsProgDelta = this.codegen.compileEligibleJsBlock(
        finalJsNode,
        analyzed.estree,
        analyzed.scopeRecord,
        this.analyzer,
      );
      if (jsProgDelta.codegenFailures.length > 0) {
        const cgDiagIds = this.emitCodegenFailureDiagnostics(jsProgDelta.codegenFailures);
        finalJsDiagIds.push(...cgDiagIds);
        this.analyzer.revokeResourcePrefetches(analyzed.newResourcePrefetches);
        this.analyzer.poisonDeclarationsFromFailedFragment(
          finalJsNode.scope.scopeId,
          analyzed.scopeRecord,
          finalJsNode.declarations,
          jsProgDelta.codegenFailures[0].fragmentId,
        );
        finalJsNode = {
          ...finalJsNode,
          completionStatus: 'REJECTED',
          executionEligibility: 'BLOCKED_INVALID',
          diagnosticRefs: finalJsDiagIds,
        };
      }
    }

    const tAst = performance.now();
    this.committedTopNodes.push(finalJsNode);
    this.checkTopLevelBudget();
    this.diagTable.bindNodeDiagnostics(finalJsNode.identity.nodeId, finalJsDiagIds);

    const jsMeta: PatchNodePayload['jsBlockMeta'] = {
      blockScopeMode: finalJsNode.blockScopeMode,
      explicitBlockName: finalJsNode.explicitBlockName ?? null,
      closed: true,
      rawCode: js.emittedOpenPatch ? '' : finalJsNode.rawCode,
      declarations: finalJsNode.declarations,
      stateDeclarations: finalJsNode.stateDeclarations,
      derivedDeclarations: finalJsNode.derivedDeclarations,
      resourceReferences: finalJsNode.resourceReferences,
      helperFunctions: finalJsNode.helperFunctions,
    };

    if (!js.emittedOpenPatch) {
      this.astNodesCreated += 1;
      this.collector.addOp({
        op: 'INSERT_NODE',
        node: {
          nodeId: finalJsNode.identity.nodeId,
          nodeType: 'JavaScriptBlock',
          parentNodeId: null,
          index: js.topIndex,
          blockId: finalJsNode.identity.blockId,
          scopeKind: finalJsNode.scope.scopeKind,
          scopeId: finalJsNode.scope.scopeId,
          parentScopeId: finalJsNode.scope.parentScopeId,
          parentScopePath: finalJsNode.identity.parentScopePath,
          localKey: null,
          componentName: null,
          synthetic: false,
          completionStatus: finalJsNode.completionStatus,
          executionEligibility: finalJsNode.executionEligibility,
          sourceSpan: span,
          jsBlockMeta: { ...jsMeta, rawCode: finalJsNode.rawCode },
        },
      });
    } else {
      this.astNodesUpdated += 1;
      if (trailingJsDelta !== null && trailingJsDelta.length > 0) {
        this.collector.addOp({
          op: 'APPEND_TEXT',
          nodeId: finalJsNode.identity.nodeId,
          deltaText: trailingJsDelta,
          sourceSpan: span,
        });
      }
      this.collector.addOp({
        op: 'CONFIRM_CLOSE',
        nodeId: finalJsNode.identity.nodeId,
        completionStatus: finalJsNode.completionStatus,
        executionEligibility: finalJsNode.executionEligibility,
        sourceSpan: span,
        jsBlockMeta: jsMeta,
        ...(js.flushedRawEndIdx > bodyEndIdx
          ? { truncateTextToLength: finalJsNode.rawCode.length }
          : {}),
      });
      if (finalJsNode.completionStatus === 'REJECTED') {
        this.collector.addOp({
          op: 'ISOLATE_ERROR',
          nodeId: finalJsNode.identity.nodeId,
          completionStatus: 'REJECTED',
          executionEligibility: 'BLOCKED_INVALID',
          sourceSpan: span,
        });
      }
    }
    this.astBuildUpdateMs += performance.now() - tAst;

    if (jsProgDelta && jsProgDelta.codegenFailures.length === 0) {
      this.collector.mergeProgramDelta(jsProgDelta);
      for (const res of jsProgDelta.resources) {
        this.collector.resourcePrefetchEntries.push({
          resourceId: res.resourceId,
          declarationId: res.declarationId,
          messageId: res.messageId,
          blockId: res.blockId,
          scopeId: res.scopeId,
          name: res.name,
          nodeId: res.nodeId,
          kind: res.kind,
          normalizedParameters: res.normalizedParameters,
          dependency: [],
          authoritative: res.authoritative,
          readyForPrefetch: true,
          revision: res.revision,
          sourceSpan: res.sourceSpan,
        });
      }
    }
  }

  private finalizeRawHtmlIsolation(iso: RawHtmlIsolationState, endIdx: number): void {
    const span = this.decoder.spanFromIndices(iso.startIdx, endIdx);
    const parentFrame =
      iso.context === 'jsx_child' && this.jsxStack.length > 0
        ? this.jsxStack[this.jsxStack.length - 1]
        : null;
    const dId = this.diagTable.emit({
      code: iso.errorCode,
      severity: 'error',
      category: iso.errorCode === 'IUI-E405' ? 'security' : 'component',
      sourceSpan: span,
      message: iso.message,
      recoveryAction: iso.context === 'jsx_child' ? 'isolate_node' : 'isolate_block',
      affectedBlock: parentFrame ? parentFrame.scopeId : null,
      recoverable: true,
    });
    if (parentFrame) {
      this.attachJsxChildErrorNode(parentFrame, iso.errorCode, 'isolate_node', iso.startIdx, endIdx, [dId]);
      this.mode = 'JSX_CHILDREN';
    } else {
      this.emitTopLevelErrorNode(iso.errorCode, 'isolate_block', iso.startIdx, endIdx, [dId]);
      this.mode = 'MARKDOWN';
    }
  }

  private attachIncompleteEofAttributeToFrame(
    frame: OpenJsxFrame,
    propName: string,
    propStartIdx: number,
    endIdx: number,
    diagIds: number[],
  ): void {
    const span = this.decoder.spanFromIndices(propStartIdx, endIdx);
    if (frame.seenPropNames?.has(propName)) {
      diagIds.push(
        this.diagTable.emit({
          code: 'IUI-E205',
          severity: 'error',
          category: 'component',
          sourceSpan: span,
          message: `Duplicate attribute "${propName}" on <${frame.componentName}>`,
          recoveryAction: 'drop_prop',
          affectedBlock: frame.scopeId,
          recoverable: true,
        }),
      );
    } else {
      if (frame.seenPropNames === null) frame.seenPropNames = new Set();
      frame.seenPropNames.add(propName);
    }

    if (this.analyzer.registry.disallowedUniversalProps.has(propName)) {
      diagIds.push(
        this.diagTable.emit({
          code: 'IUI-E204',
          severity: 'error',
          category: 'security',
          sourceSpan: span,
          message: `Disallowed universal prop "${propName}" on <${frame.componentName}>`,
          recoveryAction: 'drop_prop',
          affectedBlock: frame.scopeId,
          recoverable: true,
        }),
      );
    } else if (propName !== 'key' && frame.contract) {
      if (/^on[A-Z]/.test(propName)) {
        if (!frame.contract.eventsByName.has(propName)) {
          diagIds.push(
            this.diagTable.emit({
              code: 'IUI-E206',
              severity: 'error',
              category: 'component',
              sourceSpan: span,
              message: `Event "${propName}" is not declared on <${frame.componentName}>`,
              recoveryAction: 'disable_event',
              affectedBlock: frame.scopeId,
              recoverable: true,
            }),
          );
        }
      } else if (!frame.contract.propsByName.has(propName)) {
        diagIds.push(
          this.diagTable.emit({
            code: 'IUI-E204',
            severity: 'error',
            category: 'component',
            sourceSpan: span,
            message: `Unknown prop "${propName}" on <${frame.componentName}>`,
            recoveryAction: 'drop_prop',
            affectedBlock: frame.scopeId,
            recoverable: true,
          }),
        );
      }
    }

    if (/^on[A-Z]/.test(propName)) {
      frame.events.push({
        type: 'EventBinding',
        eventName: propName,
        handlerKind: 'pending',
        expression: {
          type: 'Expression',
          raw: this.activeExpr ? this.decoder.sliceText(this.activeExpr.openBraceIdx + 1, endIdx) : '',
          estreeKind: 'Pending',
          referencedIdentifiers: [],
          containsJsx: false,
          sourceSpan: span,
          completionStatus: 'PENDING',
          executionEligibility: 'DEFERRED_INCOMPLETE',
          synthetic: false,
          scope: { scopeKind: 'jsx_local', scopeId: frame.scopeId, parentScopeId: 'doc' },
          identity: {
            nodeId: `${frame.nodeId}:eventExpr:${propName}`,
            blockId: frame.scopeId,
            parentScopePath: frame.nodeId,
            localKey: null,
            componentType: frame.componentName,
            stateDeclarationId: null,
          },
          diagnosticRefs: diagIds,
        },
        sourceSpan: span,
        completionStatus: 'PENDING',
        executionEligibility: 'DEFERRED_INCOMPLETE',
        synthetic: false,
        scope: { scopeKind: 'jsx_local', scopeId: frame.scopeId, parentScopeId: 'doc' },
        identity: {
          nodeId: `${frame.nodeId}:event:${propName}`,
          blockId: frame.scopeId,
          parentScopePath: frame.nodeId,
          localKey: null,
          componentType: frame.componentName,
          stateDeclarationId: null,
        },
        diagnosticRefs: diagIds,
      });
    } else {
      frame.attributes.push({
        type: 'Attribute',
        name: propName,
        valueKind: 'pending',
        staticTypeStatus: 'NOT_APPLICABLE',
        sourceSpan: span,
        completionStatus: 'PENDING',
        executionEligibility: 'DEFERRED_INCOMPLETE',
        synthetic: false,
        scope: { scopeKind: 'jsx_local', scopeId: frame.scopeId, parentScopeId: 'doc' },
        identity: {
          nodeId: `${frame.nodeId}:attr:${propName}`,
          blockId: frame.scopeId,
          parentScopePath: frame.nodeId,
          localKey: null,
          componentType: frame.componentName,
          stateDeclarationId: null,
        },
        diagnosticRefs: diagIds,
      });
    }
    frame.diagIds.push(...diagIds);
  }

  private emitEphemeralPendingNode(opts: {
    parentFrame: OpenJsxFrame | null;
    pendingKind: PendingNodeKind;
    lexicalBoundaryState?: LexicalBoundaryState;
    span: SourceSpan;
    diag: Diagnostic;
  }): void {
    const dId = this.diagTable.emit(opts.diag, true);
    const parentNodeId = opts.parentFrame ? opts.parentFrame.nodeId : null;
    const activeTopBeforePending =
      (this.md.emittedNodeId !== null ? 1 : 0) +
      (this.activeJs !== null ? 1 : 0) +
      (this.jsxStack.length > 0 ? 1 : 0);
    const index = opts.parentFrame
      ? opts.parentFrame.childOrdinalCounter
      : this.committedTopNodes.length + activeTopBeforePending;
    const nodeId = opts.parentFrame
      ? `${opts.parentFrame.nodeId}/Pending:${index}`
      : `doc/pending:${index}`;

    if (opts.parentFrame) {
      this.ensureParentFrameEmitted(opts.parentFrame);
    }

    this.collector.addOp({
      op: 'INSERT_NODE',
      node: {
        nodeId,
        nodeType: 'PendingNode',
        parentNodeId,
        index,
        blockId: opts.parentFrame ? opts.parentFrame.scopeId : null,
        scopeKind: opts.parentFrame ? 'jsx_local' : 'document',
        scopeId: opts.parentFrame ? opts.parentFrame.scopeId : 'doc',
        parentScopeId: opts.parentFrame ? 'doc' : null,
        parentScopePath: opts.parentFrame ? opts.parentFrame.nodeId : 'doc',
        localKey: null,
        componentName: null,
        synthetic: true,
        completionStatus: 'PENDING',
        executionEligibility: 'DEFERRED_INCOMPLETE',
        sourceSpan: opts.span,
        pendingMeta: {
          pendingKind: opts.pendingKind,
          ...(opts.lexicalBoundaryState ? { lexicalBoundaryState: opts.lexicalBoundaryState } : {}),
        },
      },
    });
    this.diagTable.bindNodeDiagnostics(nodeId, [dId]);
    this.activeEphemerals.push({
      nodeId,
      parentNodeId,
      diagIds: [dId],
      kind: 'pending_node',
    });
  }

  // -------------------- Chunk-End Streaming State & EOF Finalization --------------------

  private emitChunkEndStreamingState(N: number): void {
    // 1. Active Markdown preview (including held line-start fence/inline or trailing backslash)
    if (this.mode === 'MARKDOWN' || this.mode === 'MARKDOWN_FENCED_CODE' || this.mode === 'MARKDOWN_INLINE_CODE') {
      // Check `<But` identifier in progress right at top-level cursor!
      if (
        this.mode === 'MARKDOWN' &&
        this.cursor < N &&
        this.decoder.charAt(this.cursor) === '<' &&
        this.cursor + 1 < N &&
        isUpperAscii(this.decoder.charAt(this.cursor + 1))
      ) {
        this.flushAndCommitMd(this.cursor, false);
        this.currentPendingTailKind = 'JSX_UNCLOSED_OPEN_TAG';
        this.currentPendingTailStartByte = this.decoder.startByteOf(this.cursor);
        const compPrefix = this.decoder.sliceText(this.cursor + 1, N);
        const span = this.decoder.spanFromIndices(this.cursor, N);
        const bScope = this.analyzer.ensureBlockScopeForJsx();
        const topIdx = this.nextTopIndex();
        const nodeId = `doc/pending:${topIdx}`;
        const dId = this.diagTable.emit(
          {
            code: 'IUI-I003',
            severity: 'info',
            category: 'streaming',
            sourceSpan: span,
            message: `Component identifier "<${compPrefix}" is still in progress while streaming (IDENTIFIER_IN_PROGRESS)`,
            recoveryAction: 'hold_pending',
            affectedBlock: null,
            recoverable: true,
          },
          true,
        );
        this.collector.addOp({
          op: 'INSERT_NODE',
          node: {
            nodeId,
            nodeType: 'PendingNode',
            parentNodeId: null,
            index: topIdx,
            blockId: null,
            scopeKind: 'document',
            scopeId: 'doc',
            parentScopeId: null,
            parentScopePath: 'doc',
            localKey: null,
            componentName: null,
            synthetic: true,
            completionStatus: 'PENDING',
            executionEligibility: 'DEFERRED_INCOMPLETE',
            sourceSpan: span,
            pendingMeta: {
              pendingKind: 'JSX_UNCLOSED_OPEN_TAG',
              lexicalBoundaryState: 'IDENTIFIER_IN_PROGRESS',
            },
          },
        });
        this.diagTable.bindNodeDiagnostics(nodeId, [dId]);
        this.activeEphemerals.push({ nodeId, parentNodeId: null, diagIds: [dId], kind: 'pending_node' });
        void bScope;
      } else if (this.md.active) {
        let extraFence = false;
        let extraInline = false;
        let synthClosed = false;

        if (this.mode === 'MARKDOWN_FENCED_CODE') {
          // Check if held tail `[cursor..N)` is already a complete fence close at current stream tail (`j >= N`)
          const closeEnd =
            this.cursor < N
              ? this.matchFenceCloseOnLine(this.cursor, N, this.fenceChar, this.fenceLen)
              : -1;
          if (closeEnd === -1) {
            synthClosed = true;
            this.currentPendingTailKind = 'MARKDOWN_UNCLOSED_FENCE';
            this.currentPendingTailStartByte = this.decoder.startByteOf(
              this.fenceOpenStartIdx >= 0 ? this.fenceOpenStartIdx : this.md.startIdx,
            );
          }
        } else if (this.mode === 'MARKDOWN_INLINE_CODE') {
          let provisionallyClosed = false;
          if (this.cursor < N && this.decoder.charAt(this.cursor) === '`') {
            let run = 0;
            while (this.cursor + run < N && this.decoder.charAt(this.cursor + run) === '`') run += 1;
            if (run === this.inlineTickLen && this.cursor + run === N) provisionallyClosed = true;
          }
          if (!provisionallyClosed) {
            this.currentPendingTailKind = 'MARKDOWN_INLINE';
            this.currentPendingTailStartByte = this.decoder.startByteOf(this.inlineOpenStartIdx >= 0 ? this.inlineOpenStartIdx : this.md.startIdx);
          }
        } else if (this.cursor < N && this.decoder.charAt(this.cursor) !== '<') {
          // Held line-start fence/inline candidate `[cursor..N)`
          const fence = this.matchFenceOpenOnLine(this.cursor, N);
          if (fence) {
            extraFence = true;
            synthClosed = true;
            this.currentPendingTailKind = 'MARKDOWN_UNCLOSED_FENCE';
            this.currentPendingTailStartByte = this.decoder.startByteOf(this.cursor);
          } else if (this.hasCharInRange(this.cursor, N, '`')) {
            extraInline = true;
            this.currentPendingTailKind = 'MARKDOWN_INLINE';
            this.currentPendingTailStartByte = this.decoder.startByteOf(this.cursor);
          }
        }

        const mdPreviewEnd =
          this.mode === 'MARKDOWN' && this.cursor < N && this.decoder.charAt(this.cursor) === '<'
            ? this.cursor
            : N;
        this.emitStreamingMdPreviewUpTo(mdPreviewEnd, 'PREVIEWABLE', synthClosed, extraFence, extraInline);
      }
    }

    // 2. Trailing partial delimiter (`:`, `:::j`, `<`)
    if (this.mode === 'PENDING_DELIMITER' && this.cursor < N) {
      if (this.jsxStack.length === 0 && this.md.active && this.cursor > this.md.startIdx) {
        this.emitStreamingMdPreviewUpTo(this.cursor, 'COMMITTED', false, false, false);
      }
      const parentFrame = this.jsxStack.length > 0 ? this.jsxStack[this.jsxStack.length - 1] : null;
      this.currentPendingTailKind = 'DELIMITER_PREFIX';
      this.currentPendingTailStartByte = this.decoder.startByteOf(this.cursor);
      const span = this.decoder.spanFromIndices(this.cursor, N);
      this.emitEphemeralPendingNode({
        parentFrame,
        pendingKind: 'DELIMITER_PREFIX',
        lexicalBoundaryState: 'PENDING_DELIMITER',
        span,
        diag: {
          code: 'IUI-I002',
          severity: 'info',
          category: 'streaming',
          sourceSpan: span,
          message: parentFrame
            ? 'Pending "<" delimiter inside JSX children while streaming'
            : `Held trailing partial delimiter "${this.decoder.sliceText(this.cursor, N)}" pending next chunk`,
          recoveryAction: 'hold_pending',
          affectedBlock: parentFrame ? parentFrame.scopeId : null,
          recoverable: true,
        },
      });
    }

    // 3. Active unclosed JavaScriptBlock
    if (this.activeJs) {
      const js = this.activeJs;
      if (js.provisionalCloseAtIdx >= 0) {
        // Ends right at `:::` — leave provisionally ready for next byte or snapshot
      } else {
        let curScopeId: string;
        let curParentScopeId: string | null;
        let curNodeId: string;
        if (this.mode === 'JS_BLOCK_HEADER') {
          const peeked = this.analyzer.peekScopeForJsBlock(js.scopeMode, js.explicitBlockName);
          curScopeId = peeked.scopeId;
          curParentScopeId = peeked.parentScopeId;
          curNodeId = `${curScopeId}/js:${js.topIndex}`;
        } else {
          this.lockJsBlockScope(js);
          curScopeId = js.scopeId;
          curParentScopeId = js.parentScopeId;
          curNodeId = js.nodeId;
        }
        const unclosedReason: PendingTailKind =
          this.mode === 'JS_SINGLE_QUOTE' || this.mode === 'JS_DOUBLE_QUOTE'
            ? 'JS_UNCLOSED_STRING'
            : this.mode === 'JS_TEMPLATE' || js.templateBraceStack.length > 0
              ? 'JS_UNCLOSED_TEMPLATE'
              : this.mode === 'JS_BLOCK_COMMENT'
                ? 'JS_UNCLOSED_COMMENT'
                : 'JS_UNCLOSED_BLOCK';
        this.currentPendingTailKind = unclosedReason;
        this.currentPendingTailStartByte = this.decoder.startByteOf(js.startIdx);

        const span = this.decoder.spanFromIndices(js.startIdx, N);
        if (js.transientStreamingDiagId !== null) {
          this.diagTable.retire(js.transientStreamingDiagId);
        }
        js.transientStreamingDiagId = this.diagTable.emit(
          {
            code: 'IUI-I004',
            severity: 'info',
            category: 'streaming',
            sourceSpan: span,
            message: `Incomplete JavaScript block (${unclosedReason}) while streaming; execution strictly deferred`,
            recoveryAction: 'defer_execution',
            affectedBlock: curScopeId,
            recoverable: true,
          },
          true,
        );

        const bodyEnd = this.mode === 'JS_BLOCK_HEADER' ? js.bodyStartIdx : N;
        if (!js.emittedOpenPatch) {
          js.emittedOpenPatch = true;
          js.emittedPatchNodeId = curNodeId;
          js.flushedRawEndIdx = bodyEnd;
          const initRaw = this.mode === 'JS_BLOCK_HEADER' ? '' : this.decoder.sliceText(js.bodyStartIdx, bodyEnd);
          js.flushedChunks = initRaw.length > 0 ? [initRaw] : [];
          this.astNodesCreated += 1;
          this.collector.addOp({
            op: 'INSERT_NODE',
            node: {
              nodeId: curNodeId,
              nodeType: 'JavaScriptBlock',
              parentNodeId: null,
              index: js.topIndex,
              blockId: curScopeId,
              scopeKind: js.scopeMode === 'document' ? 'document' : 'block',
              scopeId: curScopeId,
              parentScopeId: curParentScopeId,
              parentScopePath: curScopeId,
              localKey: null,
              componentName: null,
              synthetic: false,
              completionStatus: 'PENDING',
              executionEligibility: 'DEFERRED_INCOMPLETE',
              sourceSpan: span,
              jsBlockMeta: {
                blockScopeMode: js.scopeMode,
                explicitBlockName: js.explicitBlockName,
                closed: false,
                rawCode: initRaw,
                declarations: [],
                stateDeclarations: [],
                derivedDeclarations: [],
                resourceReferences: [],
                helperFunctions: [],
              },
            },
          });
        } else if (bodyEnd > js.flushedRawEndIdx) {
          const deltaJs = this.decoder.sliceText(js.flushedRawEndIdx, bodyEnd);
          js.flushedChunks.push(deltaJs);
          this.astNodesUpdated += 1;
          this.collector.addOp({
            op: 'APPEND_TEXT',
            nodeId: curNodeId,
            deltaText: deltaJs,
            sourceSpan: span,
          });
          js.flushedRawEndIdx = bodyEnd;
        }
        this.diagTable.bindNodeDiagnostics(curNodeId, [
          ...js.diagIds,
          js.transientStreamingDiagId,
        ]);
      }
    }

    // 4. Open JSX stack frames & unclosed attribute/expression/child identifier
    if (this.jsxStack.length > 0) {
      const tailZeroSpan = this.decoder.spanFromIndices(N, N);
      for (let fIdx = 0; fIdx < this.jsxStack.length; fIdx += 1) {
        const f = this.jsxStack[fIdx];
        const parentF = fIdx > 0 ? this.jsxStack[fIdx - 1] : null;
        const wasAlreadyEmitted = f.emittedNodeId !== null;
        this.refreshFrameHeadComponentDiagSpans(f, N);
        this.ensureParentFrameEmitted(f);
        if (f.openTagClosed && !f.emittedOpenTagProgram) {
          f.emittedOpenTagProgram = true;
          if (wasAlreadyEmitted) {
            this.syncOpenFrameAttributesPatch(f);
          }
          const previewStatus = this.computeFrameStatus(f, true, true);
          const shallowOpenPreview: JSXElementNode | JSXFragmentNode = f.isFragment
            ? {
                type: 'JSXFragment',
                syntheticAutoClosed: true,
                sourceSpan: this.decoder.spanFromIndices(f.startIdx, N),
                completionStatus: previewStatus,
                executionEligibility: 'DEFERRED_INCOMPLETE',
                synthetic: false,
                scope: { scopeKind: 'jsx_local', scopeId: f.scopeId, parentScopeId: 'doc' },
                identity: {
                  nodeId: f.nodeId,
                  blockId: f.scopeId,
                  parentScopePath: f.parentScopePath,
                  localKey: null,
                  componentType: 'Fragment',
                  stateDeclarationId: null,
                },
                diagnosticRefs: f.diagIds.length === 0 ? [] : [...f.diagIds],
                children: [],
              }
            : {
                type: 'JSXElement',
                componentName: f.componentName,
                selfClosing: f.selfClosing,
                syntheticAutoClosed: true,
                sourceSpan: this.decoder.spanFromIndices(f.startIdx, N),
                completionStatus: previewStatus,
                executionEligibility: this.computeFrameEligibility(f, previewStatus),
                synthetic: false,
                scope: { scopeKind: 'jsx_local', scopeId: f.scopeId, parentScopeId: 'doc' },
                identity: {
                  nodeId: f.nodeId,
                  blockId: f.scopeId,
                  parentScopePath: f.parentScopePath,
                  localKey: f.localKey,
                  componentType: f.componentName,
                  stateDeclarationId: null,
                },
                diagnosticRefs: f.diagIds.length === 0 ? [] : [...f.diagIds],
                attributes: f.attributes,
                events: f.events,
                children: [],
              };
          let openingTagSpan = f.openingTagSpanCache;
          if (openingTagSpan === undefined && f.openTagClosed && f.openTagEndIdx >= f.startIdx) {
            openingTagSpan = this.decoder.spanFromIndices(f.startIdx, f.openTagEndIdx);
            f.openingTagSpanCache = openingTagSpan;
          }
          const progDelta = this.codegen.upsertComponentNodeInstruction({
            node: shallowOpenPreview,
            parentNodeId: parentF ? parentF.nodeId : null,
            ordinalIndex: f.ordinalIdx,
            contract: f.contract,
            blockScope: f.blockScope,
            analyzer: this.analyzer,
            exprEstreeByNodeId: f.exprEstreeMap ?? undefined,
            openingTagSpan,
          });
          if (progDelta.codegenFailures.length > 0) {
            const cgDiagIds = this.emitCodegenFailureDiagnostics(progDelta.codegenFailures);
            f.diagIds.push(...cgDiagIds);
            this.syncOpenFrameAttributesPatch(f);
          }
          this.collector.mergeProgramDelta(progDelta);
        }
        if (f.transientAutoCloseDiagId !== null) {
          const prevDiag = this.diagTable.get(f.transientAutoCloseDiagId);
          if (!prevDiag || prevDiag.sourceSpan.startByte !== tailZeroSpan.startByte) {
            this.diagTable.retire(f.transientAutoCloseDiagId);
            f.transientAutoCloseDiagId = this.diagTable.emit(
              {
                code: 'IUI-I003',
                severity: 'info',
                category: 'streaming',
                sourceSpan: tailZeroSpan,
                message: f.isFragment
                  ? 'Synthetically auto-closed JSXFragment during streaming preview'
                  : f.openTagClosed
                    ? `Synthetically auto-closed <${f.componentName}> during streaming preview`
                    : `Synthetically auto-closed incomplete opening tag <${f.componentName}> during streaming`,
                recoveryAction: 'auto_close_preview',
                affectedBlock: f.scopeId,
                recoverable: true,
              },
              true,
            );
            this.diagTable.bindNodeDiagnostics(f.nodeId, [
              ...f.diagIds,
              f.transientAutoCloseDiagId,
            ]);
          }
        }
      }
      const topFrame = this.jsxStack[this.jsxStack.length - 1];

      if (this.mode === 'JSX_CHILDREN') {
        this.flushStreamingFrameTextRunDelta(topFrame, this.cursor);
        // Check child `<But` identifier in progress at `this.cursor`
        if (
          this.cursor < N &&
          this.decoder.charAt(this.cursor) === '<' &&
          this.cursor + 1 < N &&
          isUpperAscii(this.decoder.charAt(this.cursor + 1))
        ) {
          this.currentPendingTailKind = 'JSX_UNCLOSED_OPEN_TAG';
          this.currentPendingTailStartByte = this.decoder.startByteOf(this.cursor);
          const compPrefix = this.decoder.sliceText(this.cursor + 1, N);
          const span = this.decoder.spanFromIndices(this.cursor, N);
          this.emitEphemeralPendingNode({
            parentFrame: topFrame,
            pendingKind: 'JSX_UNCLOSED_OPEN_TAG',
            lexicalBoundaryState: 'IDENTIFIER_IN_PROGRESS',
            span,
            diag: {
              code: 'IUI-I003',
              severity: 'info',
              category: 'streaming',
              sourceSpan: span,
              message: `Component identifier "<${compPrefix}" is still in progress while streaming (IDENTIFIER_IN_PROGRESS)`,
              recoveryAction: 'hold_pending',
              affectedBlock: topFrame.scopeId,
              recoverable: true,
            },
          });
        } else if (this.currentPendingTailKind === 'NONE') {
          this.currentPendingTailKind = 'JSX_UNCLOSED_ELEMENT';
          this.currentPendingTailStartByte = this.decoder.startByteOf(topFrame.startIdx);
        }
      } else if (this.mode === 'JSX_CLOSE_TAG') {
        this.currentPendingTailKind = 'JSX_UNCLOSED_ELEMENT';
        this.currentPendingTailStartByte = this.decoder.startByteOf(this.closeTagStartIdx);
      } else if (this.mode === 'PENDING_SELF_CLOSE') {
        this.currentPendingTailKind = 'JSX_UNCLOSED_OPEN_TAG';
        this.currentPendingTailStartByte = this.decoder.startByteOf(this.cursor);
      } else if (this.mode === 'JSX_OPEN_TAG') {
        this.currentPendingTailKind = 'JSX_UNCLOSED_OPEN_TAG';
        this.currentPendingTailStartByte = this.decoder.startByteOf(topFrame.startIdx);
      } else if (this.mode === 'JSX_ATTRIBUTE') {
        this.currentPendingTailKind = 'JSX_UNCLOSED_OPEN_TAG';
        this.currentPendingTailStartByte = this.decoder.startByteOf(this.activePropStartIdx);
        // Check if `=` was already seen (`<Slider min=`) -> preview pending attribute without mutating permanent frame.attributes!
        const tailText = this.decoder.sliceText(this.activePropStartIdx, N);
        const eqPos = tailText.indexOf('=');
        if (eqPos > 0) {
          const propName = tailText.slice(0, eqPos).trim();
          const span = this.decoder.spanFromIndices(this.activePropStartIdx, N);
          const extraDiags: number[] = [];
          if (this.analyzer.registry.disallowedUniversalProps.has(propName)) {
            extraDiags.push(
              this.diagTable.emit(
                {
                  code: 'IUI-E204',
                  severity: 'error',
                  category: 'security',
                  sourceSpan: span,
                  message: `Disallowed universal prop "${propName}" on <${topFrame.componentName}>`,
                  recoveryAction: 'drop_prop',
                  affectedBlock: topFrame.scopeId,
                  recoverable: true,
                },
                true,
              ),
            );
          } else if (propName !== 'key' && topFrame.contract) {
            if (/^on[A-Z]/.test(propName) && !topFrame.contract.eventsByName.has(propName)) {
              extraDiags.push(
                this.diagTable.emit(
                  {
                    code: 'IUI-E206',
                    severity: 'error',
                    category: 'component',
                    sourceSpan: span,
                    message: `Event "${propName}" is not declared on <${topFrame.componentName}>`,
                    recoveryAction: 'disable_event',
                    affectedBlock: topFrame.scopeId,
                    recoverable: true,
                  },
                  true,
                ),
              );
            } else if (!/^on[A-Z]/.test(propName) && !topFrame.contract.propsByName.has(propName)) {
              extraDiags.push(
                this.diagTable.emit(
                  {
                    code: 'IUI-E204',
                    severity: 'error',
                    category: 'component',
                    sourceSpan: span,
                    message: `Unknown prop "${propName}" on <${topFrame.componentName}>`,
                    recoveryAction: 'drop_prop',
                    affectedBlock: topFrame.scopeId,
                    recoverable: true,
                  },
                  true,
                ),
              );
            }
          }
          if (extraDiags.length > 0) {
            this.activeEphemerals.push({
              nodeId: `${topFrame.nodeId}:attr:${propName}`,
              parentNodeId: topFrame.nodeId,
              diagIds: extraDiags,
              kind: 'pending_attr',
              ownerNodeId: topFrame.nodeId,
            });
          }
          const pendingAttr = this.buildTransientPendingAttrOrEvent(topFrame, propName, '', span, extraDiags);
          this.collector.addOp({
            op: 'UPDATE_ATTRIBUTES',
            nodeId: topFrame.nodeId,
            attributes: pendingAttr.attr ? [...topFrame.attributes, pendingAttr.attr] : [...topFrame.attributes],
            events: pendingAttr.event ? [...topFrame.events, pendingAttr.event] : [...topFrame.events],
            completionStatus: extraDiags.length > 0 ? 'RECOVERABLE' : 'PREVIEWABLE',
            executionEligibility: extraDiags.length > 0 ? 'BLOCKED_INVALID' : 'DEFERRED_INCOMPLETE',
          });
          if (extraDiags.length > 0) {
            this.diagTable.bindNodeDiagnostics(topFrame.nodeId, [
              ...topFrame.diagIds,
              ...(topFrame.transientAutoCloseDiagId !== null ? [topFrame.transientAutoCloseDiagId] : []),
              ...extraDiags,
            ]);
          }
        }
      } else if (this.mode === 'JSX_ATTRIBUTE_STRING' && this.activeAttrStr) {
        this.currentPendingTailKind = 'JSX_UNCLOSED_ATTR_STRING';
        this.currentPendingTailStartByte = this.decoder.startByteOf(this.activeAttrStr.propStartIdx);
        const span = this.decoder.spanFromIndices(this.activeAttrStr.propStartIdx, N);
        const dId = this.diagTable.emit(
          {
            code: 'IUI-I003',
            severity: 'info',
            category: 'streaming',
            sourceSpan: span,
            message: `Unclosed string attribute "${this.activeAttrStr.propName}" while streaming; omitted from preview (zero fabricated value)`,
            recoveryAction: 'hold_pending',
            affectedBlock: topFrame.scopeId,
            recoverable: true,
          },
          true,
        );
        this.activeEphemerals.push({
          nodeId: `${topFrame.nodeId}:attr:${this.activeAttrStr.propName}`,
          parentNodeId: topFrame.nodeId,
          diagIds: [dId],
          kind: 'pending_attr',
          ownerNodeId: topFrame.nodeId,
        });
        const pendingAttr = this.buildTransientPendingAttrOrEvent(
          topFrame,
          this.activeAttrStr.propName,
          '',
          span,
          [dId],
        );
        this.collector.addOp({
          op: 'UPDATE_ATTRIBUTES',
          nodeId: topFrame.nodeId,
          attributes: pendingAttr.attr ? [...topFrame.attributes, pendingAttr.attr] : [...topFrame.attributes],
          events: pendingAttr.event ? [...topFrame.events, pendingAttr.event] : [...topFrame.events],
          completionStatus: 'PREVIEWABLE',
          executionEligibility: 'DEFERRED_INCOMPLETE',
        });
        this.diagTable.bindNodeDiagnostics(topFrame.nodeId, [
          ...topFrame.diagIds,
          ...(topFrame.transientAutoCloseDiagId !== null ? [topFrame.transientAutoCloseDiagId] : []),
          dId,
        ]);
      } else if (this.mode === 'JSX_EXPRESSION' && this.activeExpr) {
        this.currentPendingTailKind = 'JSX_UNCLOSED_EXPRESSION';
        this.currentPendingTailStartByte = this.decoder.startByteOf(
          this.activeExpr.owner === 'attr' ? this.activeExpr.propStartIdx : this.activeExpr.openBraceIdx,
        );
        if (this.activeExpr.owner === 'child') {
          const span = this.decoder.spanFromIndices(this.activeExpr.openBraceIdx, N);
          this.emitEphemeralPendingNode({
            parentFrame: topFrame,
            pendingKind: 'JSX_UNCLOSED_EXPRESSION',
            span,
            diag: {
              code: 'IUI-I004',
              severity: 'info',
              category: 'streaming',
              sourceSpan: span,
              message: 'Unclosed JSX child expression while streaming; execution strictly deferred',
              recoveryAction: 'defer_execution',
              affectedBlock: topFrame.scopeId,
              recoverable: true,
            },
          });
          this.collector.addOp({
            op: 'UPDATE_ATTRIBUTES',
            nodeId: topFrame.nodeId,
            completionStatus: 'PREVIEWABLE',
            executionEligibility: this.computeFrameHasError(topFrame) ? 'BLOCKED_INVALID' : 'DEFERRED_INCOMPLETE',
          });
        } else if (this.activeExpr.owner === 'attr') {
          const span = this.decoder.spanFromIndices(this.activeExpr.propStartIdx, N);
          const dId = this.diagTable.emit(
            {
              code: 'IUI-I004',
              severity: 'info',
              category: 'streaming',
              sourceSpan: span,
              message: `Unclosed expression attribute "${this.activeExpr.propName}" while streaming; execution strictly deferred`,
              recoveryAction: 'defer_execution',
              affectedBlock: topFrame.scopeId,
              recoverable: true,
            },
            true,
          );
          this.activeEphemerals.push({
            nodeId: `${topFrame.nodeId}:attr:${this.activeExpr.propName}`,
            parentNodeId: topFrame.nodeId,
            diagIds: [dId],
            kind: 'pending_attr',
            ownerNodeId: topFrame.nodeId,
          });
          let exprRaw = '';
          if (/^on[A-Z]/.test(this.activeExpr.propName)) {
            if (N > this.activeExpr.flushedExprIdx) {
              this.activeExpr.flushedExprChunks.push(
                this.decoder.sliceText(this.activeExpr.flushedExprIdx, N),
              );
              this.activeExpr.flushedExprIdx = N;
            }
            exprRaw =
              this.activeExpr.flushedExprChunks.length <= 1
                ? (this.activeExpr.flushedExprChunks[0] ?? '')
                : this.activeExpr.flushedExprChunks.join('');
          }
          const pendingAttr = this.buildTransientPendingAttrOrEvent(
            topFrame,
            this.activeExpr.propName,
            exprRaw,
            span,
            [dId],
          );
          this.collector.addOp({
            op: 'UPDATE_ATTRIBUTES',
            nodeId: topFrame.nodeId,
            attributes: pendingAttr.attr ? [...topFrame.attributes, pendingAttr.attr] : [...topFrame.attributes],
            events: pendingAttr.event ? [...topFrame.events, pendingAttr.event] : [...topFrame.events],
            completionStatus: 'PREVIEWABLE',
            executionEligibility: 'DEFERRED_INCOMPLETE',
          });
          this.diagTable.bindNodeDiagnostics(topFrame.nodeId, [
            ...topFrame.diagIds,
            ...(topFrame.transientAutoCloseDiagId !== null ? [topFrame.transientAutoCloseDiagId] : []),
            dId,
          ]);
        } else {
          // spread expression unclosed while streaming
          const span = this.decoder.spanFromIndices(this.activeExpr.openBraceIdx, N);
          const dId = this.diagTable.emit(
            {
              code: 'IUI-I004',
              severity: 'info',
              category: 'streaming',
              sourceSpan: span,
              message: 'Incomplete expression inside JSX opening tag while streaming',
              recoveryAction: 'defer_execution',
              affectedBlock: topFrame.scopeId,
              recoverable: true,
            },
            true,
          );
          this.activeEphemerals.push({
            nodeId: `${topFrame.nodeId}:spread`,
            parentNodeId: topFrame.nodeId,
            diagIds: [dId],
            kind: 'pending_attr',
            ownerNodeId: topFrame.nodeId,
          });
        }
      }
    }

    // 5. Mid-stream JSX depth overflow immediate diagnostic (before newline arrives)
    if (this.mode === 'JSX_DEPTH_OVERFLOW_SYNC' && this.depthOverflowStartIdx >= 0) {
      const depthAttempted = this.jsxStack.length + 1;
      const span = this.decoder.spanFromIndices(this.depthOverflowStartIdx, N);
      const parentFrame = this.jsxStack.length > 0 ? this.jsxStack[this.jsxStack.length - 1] : null;
      const dId = this.diagTable.emit(
        {
          code: 'IUI-E502',
          severity: 'error',
          category: 'limits',
          sourceSpan: span,
          message: `JSX nesting depth ${depthAttempted} exceeds maxJsxDepth (${this.limits.maxJsxDepth})`,
          recoveryAction: 'isolate_block',
          affectedBlock: null,
          recoverable: true,
        },
        true,
      );
      this.activeEphemerals.push({
        nodeId: parentFrame ? `${parentFrame.nodeId}:depth_overflow` : 'doc:depth_overflow',
        parentNodeId: parentFrame ? parentFrame.nodeId : null,
        diagIds: [dId],
        kind: 'pending_attr',
        ownerNodeId: parentFrame ? parentFrame.nodeId : undefined,
      });
    }

    // 6. Trailing incomplete UTF-8 multibyte sequence (`IUI-I001`)
    if (this.decoder.hasIncompleteTail) {
      this.currentPendingTailKind = 'UTF8_INCOMPLETE_SEQUENCE';
      this.currentPendingTailStartByte = this.decoder.incompleteTailStartByte;
      const span = this.decoder.spanFromBytes(this.decoder.incompleteTailStartByte, this.decoder.totalBytes);
      this.emitEphemeralPendingNode({
        parentFrame: null,
        pendingKind: 'UTF8_INCOMPLETE_SEQUENCE',
        lexicalBoundaryState: 'UTF8_INCOMPLETE_SEQUENCE',
        span,
        diag: {
          code: 'IUI-I001',
          severity: 'info',
          category: 'streaming',
          sourceSpan: span,
          message: 'Trailing incomplete UTF-8 multibyte sequence held pending next byte chunk',
          recoveryAction: 'hold_pending',
          affectedBlock: null,
          recoverable: true,
        },
      });
    }
  }

  private buildTransientPendingAttrOrEvent(
    frame: OpenJsxFrame,
    propName: string,
    exprRaw: string,
    span: SourceSpan,
    diagIds: readonly number[],
  ): { attr?: AttributeNode; event?: EventBindingNode } {
    if (/^on[A-Z]/.test(propName)) {
      return {
        event: {
          type: 'EventBinding',
          eventName: propName,
          handlerKind: 'pending',
          expression: {
            type: 'Expression',
            raw: exprRaw,
            estreeKind: 'Pending',
            referencedIdentifiers: [],
            containsJsx: false,
            sourceSpan: span,
            completionStatus: 'PENDING',
            executionEligibility: 'DEFERRED_INCOMPLETE',
            synthetic: false,
            scope: { scopeKind: 'jsx_local', scopeId: frame.scopeId, parentScopeId: 'doc' },
            identity: {
              nodeId: `${frame.nodeId}:eventExpr:${propName}`,
              blockId: frame.scopeId,
              parentScopePath: frame.nodeId,
              localKey: null,
              componentType: frame.componentName,
              stateDeclarationId: null,
            },
            diagnosticRefs: diagIds,
          },
          sourceSpan: span,
          completionStatus: 'PENDING',
          executionEligibility: 'DEFERRED_INCOMPLETE',
          synthetic: false,
          scope: { scopeKind: 'jsx_local', scopeId: frame.scopeId, parentScopeId: 'doc' },
          identity: {
            nodeId: `${frame.nodeId}:event:${propName}`,
            blockId: frame.scopeId,
            parentScopePath: frame.nodeId,
            localKey: null,
            componentType: frame.componentName,
            stateDeclarationId: null,
          },
          diagnosticRefs: diagIds,
        },
      };
    }
    return {
      attr: {
        type: 'Attribute',
        name: propName,
        valueKind: 'pending',
        staticTypeStatus: 'NOT_APPLICABLE',
        sourceSpan: span,
        completionStatus: 'PENDING',
        executionEligibility: 'DEFERRED_INCOMPLETE',
        synthetic: false,
        scope: { scopeKind: 'jsx_local', scopeId: frame.scopeId, parentScopeId: 'doc' },
        identity: {
          nodeId: `${frame.nodeId}:attr:${propName}`,
          blockId: frame.scopeId,
          parentScopePath: frame.nodeId,
          localKey: null,
          componentType: frame.componentName,
          stateDeclarationId: null,
        },
        diagnosticRefs: diagIds,
      },
    };
  }

  private finalizeEndOfStream(N: number, termination: StreamTermination, isTruncated: boolean): void {
    this.currentPendingTailKind = 'NONE';
    this.currentPendingTailStartByte = this.decoder.totalBytes;

    // 1. Flush any open Markdown (including unclosed fenced code -> IUI-W102)
    if (this.md.active) {
      if (this.mode === 'MARKDOWN_FENCED_CODE') {
        this.md.syntheticAutoClosed = true;
        this.md.diagIds.push(
          this.diagTable.emit({
            code: 'IUI-W102',
            severity: 'warning',
            category: 'syntax',
            sourceSpan: this.decoder.spanFromIndices(this.md.startIdx, N),
            message: 'Unclosed Markdown fenced code block at end of input; synthetically auto-closed',
            recoveryAction: 'auto_close_preview',
            affectedBlock: null,
            recoverable: true,
          }),
        );
      }
      this.flushAndCommitMd(N, true);
      this.mode = 'MARKDOWN';
    }

    // 2. Finalize any unclosed JavaScriptBlock -> REJECTED + BLOCKED_INVALID (IUI-E401 or IUI-E501)
    if (this.activeJs) {
      const js = this.activeJs;
      this.activeJs = null;
      this.lockJsBlockScope(js);
      if (js.transientStreamingDiagId !== null) {
        this.diagTable.retire(js.transientStreamingDiagId);
        js.transientStreamingDiagId = null;
      }

      const unclosedReason =
        this.mode === 'JS_SINGLE_QUOTE' || this.mode === 'JS_DOUBLE_QUOTE'
          ? 'JS_UNCLOSED_STRING'
          : this.mode === 'JS_TEMPLATE' || js.templateBraceStack.length > 0
            ? 'JS_UNCLOSED_TEMPLATE'
            : this.mode === 'JS_BLOCK_COMMENT'
              ? 'JS_UNCLOSED_COMMENT'
              : 'JS_UNCLOSED_BLOCK';

      const span = this.decoder.spanFromIndices(js.startIdx, N);
      this.checkNodeBudget(span, js.scopeId);

      if (this.mode === 'JS_BLOCK_HEADER' && !js.headerInvalid) {
        // E.g. unclosed quote or trailing `scope=` in header at EOF
        js.diagIds.push(
          this.diagTable.emit({
            code: 'IUI-E102',
            severity: 'error',
            category: 'lexical',
            sourceSpan: span,
            message: `Incomplete :::js block header at ${termination}`,
            recoveryAction: 'isolate_block',
            affectedBlock: js.scopeId,
            recoverable: true,
          }),
        );
      } else {
        js.diagIds.push(
          this.diagTable.emit({
            code: isTruncated ? 'IUI-E501' : 'IUI-E401',
            severity: 'error',
            category: isTruncated ? 'recovery' : 'syntax',
            sourceSpan: span,
            message: `Unclosed JavaScript block (${unclosedReason}) at ${termination}`,
            recoveryAction: 'isolate_block',
            affectedBlock: js.scopeId,
            recoverable: true,
          }),
        );
      }

      let rawCode = '';
      if (this.mode !== 'JS_BLOCK_HEADER') {
        if (!js.emittedOpenPatch) {
          rawCode = this.decoder.sliceText(js.bodyStartIdx, N);
        } else {
          if (N > js.flushedRawEndIdx) {
            js.flushedChunks.push(this.decoder.sliceText(js.flushedRawEndIdx, N));
            js.flushedRawEndIdx = N;
          }
          if (js.flushedChunks.length <= 1) {
            rawCode = js.flushedChunks[0] ?? '';
          } else {
            rawCode = js.flushedChunks.join('');
            this.assembledTextJoinBytes += Math.max(
              0,
              this.decoder.endByteOf(N) - this.decoder.startByteOf(js.bodyStartIdx),
            );
          }
        }
      }
      const jsNode: JavaScriptBlockNode = {
        type: 'JavaScriptBlock',
        sourceSpan: span,
        completionStatus: 'REJECTED',
        executionEligibility: 'BLOCKED_INVALID',
        synthetic: false,
        scope: {
          scopeKind: js.scopeMode === 'document' ? 'document' : 'block',
          scopeId: js.scopeId,
          parentScopeId: js.parentScopeId,
          declaredSymbols: [],
        },
        identity: {
          nodeId: js.nodeId,
          blockId: js.scopeId,
          parentScopePath: js.scopeId,
          localKey: null,
          componentType: null,
          stateDeclarationId: null,
        },
        diagnosticRefs: [...js.diagIds],
        blockScopeMode: js.scopeMode,
        explicitBlockName: js.explicitBlockName,
        closed: false,
        rawCode,
        declarations: [],
        stateDeclarations: [],
        derivedDeclarations: [],
        resourceReferences: [],
        helperFunctions: [],
      };
      this.committedTopNodes.push(jsNode);
      this.checkTopLevelBudget();
      this.diagTable.bindNodeDiagnostics(js.nodeId, jsNode.diagnosticRefs);

      if (!js.emittedOpenPatch) {
        this.astNodesCreated += 1;
        this.collector.addOp({
          op: 'INSERT_NODE',
          node: {
            nodeId: js.nodeId,
            nodeType: 'JavaScriptBlock',
            parentNodeId: null,
            index: js.topIndex,
            blockId: js.scopeId,
            scopeKind: jsNode.scope.scopeKind,
            scopeId: js.scopeId,
            parentScopeId: js.parentScopeId,
            parentScopePath: js.scopeId,
            localKey: null,
            componentName: null,
            synthetic: false,
            completionStatus: 'REJECTED',
            executionEligibility: 'BLOCKED_INVALID',
            sourceSpan: span,
            jsBlockMeta: {
              blockScopeMode: js.scopeMode,
              explicitBlockName: js.explicitBlockName,
              closed: false,
              rawCode,
              declarations: [],
              stateDeclarations: [],
              derivedDeclarations: [],
              resourceReferences: [],
              helperFunctions: [],
            },
          },
        });
      } else {
        this.astNodesUpdated += 1;
        if (N > js.flushedRawEndIdx && this.mode !== 'JS_BLOCK_HEADER') {
          this.collector.addOp({
            op: 'APPEND_TEXT',
            nodeId: js.nodeId,
            deltaText: this.decoder.sliceText(js.flushedRawEndIdx, N),
            sourceSpan: span,
          });
        }
        this.collector.addOp({
          op: 'ISOLATE_ERROR',
          nodeId: js.nodeId,
          completionStatus: 'REJECTED',
          executionEligibility: 'BLOCKED_INVALID',
          sourceSpan: span,
        });
      }
      this.mode = 'MARKDOWN';
    }

    // 3. Finalize any unclosed JSX attribute/expression and pop remaining open JSX frames LIFO
    if (this.jsxStack.length > 0) {
      const topFrame = this.jsxStack[this.jsxStack.length - 1];
      const errCode: 'IUI-E501' | 'IUI-E201' = isTruncated ? 'IUI-E501' : 'IUI-E201';
      const errCat = isTruncated ? 'recovery' : 'syntax';

      if (this.mode === 'JSX_ATTRIBUTE_STRING' && this.activeAttrStr) {
        const dId = this.diagTable.emit({
          code: errCode,
          severity: 'error',
          category: errCat,
          sourceSpan: this.decoder.spanFromIndices(this.activeAttrStr.propStartIdx, N),
          message: `Unclosed string attribute "${this.activeAttrStr.propName}" on <${topFrame.componentName}>`,
          recoveryAction: 'isolate_block',
          affectedBlock: topFrame.scopeId,
          recoverable: true,
        });
        this.attachIncompleteEofAttributeToFrame(
          topFrame,
          this.activeAttrStr.propName,
          this.activeAttrStr.propStartIdx,
          N,
          [dId],
        );
        this.activeAttrStr = null;
      } else if (this.mode === 'JSX_EXPRESSION' && this.activeExpr) {
        if (this.activeExpr.owner === 'attr') {
          const dId = this.diagTable.emit({
            code: errCode,
            severity: 'error',
            category: errCat,
            sourceSpan: this.decoder.spanFromIndices(this.activeExpr.propStartIdx, N),
            message: `Unclosed expression attribute "${this.activeExpr.propName}" on <${topFrame.componentName}>`,
            recoveryAction: 'isolate_block',
            affectedBlock: topFrame.scopeId,
            recoverable: true,
          });
          this.attachIncompleteEofAttributeToFrame(
            topFrame,
            this.activeExpr.propName,
            this.activeExpr.propStartIdx,
            N,
            [dId],
          );
        } else if (this.activeExpr.owner === 'spread') {
          topFrame.diagIds.push(
            this.diagTable.emit({
              code: 'IUI-E204',
              severity: 'error',
              category: 'component',
              sourceSpan: this.decoder.spanFromIndices(this.activeExpr.openBraceIdx, N),
              message: 'JSX spread attributes ({...props}) are forbidden in IUI Language v1.0',
              recoveryAction: 'drop_prop',
              affectedBlock: topFrame.scopeId,
              recoverable: true,
            }),
          );
        } else {
          const dId = this.diagTable.emit({
            code: errCode,
            severity: 'error',
            category: errCat,
            sourceSpan: this.decoder.spanFromIndices(this.activeExpr.openBraceIdx, N),
            message: `Unclosed JSX expression inside <${topFrame.isFragment ? 'Fragment' : topFrame.componentName}>`,
            recoveryAction: 'isolate_block',
            affectedBlock: topFrame.scopeId,
            recoverable: true,
          });
          this.attachJsxChildErrorNode(
            topFrame,
            errCode,
            'isolate_block',
            this.activeExpr.openBraceIdx,
            N,
            [dId],
          );
        }
        this.activeExpr = null;
      }

      while (this.jsxStack.length > 0) {
        const cur = this.jsxStack[this.jsxStack.length - 1];
        if (!cur.hadMismatch || cur.isFragment) {
          cur.diagIds.push(
            this.diagTable.emit({
              code: errCode,
              severity: 'error',
              category: errCat,
              sourceSpan: this.decoder.spanFromIndices(cur.startIdx, N),
              message: cur.isFragment
                ? 'Unclosed JSXFragment at end of input'
                : !cur.openTagClosed
                  ? `Unclosed opening tag <${cur.componentName}> at ${termination}`
                  : `Unclosed JSX element <${cur.componentName}> at ${termination}`,
              recoveryAction: 'isolate_block',
              affectedBlock: cur.scopeId,
              recoverable: true,
            }),
          );
        }
        this.popAndFinalizeJsxFrame(N, false, false);
      }
      this.mode = 'MARKDOWN';
    }

    // 4. At EOF (!isStreaming), transition any top-level JSX subtrees that had error diagnostics during STREAMING
    //    from streaming `'RECOVERABLE'` to final `'REJECTED'` (matching Phase 01 spec!)
    for (let i = 0; i < this.committedTopNodes.length; i += 1) {
      const node = this.committedTopNodes[i];
      if (node.type === 'JSXElement' || node.type === 'JSXFragment') {
        const promoted = this.promoteStreamingErroredJsxToRejectedAtEof(node, isTruncated);
        if (promoted !== node) {
          this.committedTopNodes[i] = promoted;
        }
      }
    }
  }

  private promoteStreamingErroredJsxToRejectedAtEof(
    node: JSXElementNode | JSXFragmentNode,
    isTruncated: boolean,
  ): JSXElementNode | JSXFragmentNode {
    let childChanged = false;
    const nextChildren = node.children.map((ch) => {
      if (ch.type === 'JSXElement' || ch.type === 'JSXFragment') {
        const sub = this.promoteStreamingErroredJsxToRejectedAtEof(ch, isTruncated);
        if (sub !== ch) childChanged = true;
        return sub;
      }
      return ch;
    });

    let nextDiagRefs = node.diagnosticRefs;
    if (node.type === 'JSXFragment' && node.syntheticAutoClosed) {
      const hasE201Or501 = nextDiagRefs.some((id) => {
        const c = this.diagTable.get(id)?.code;
        return c === 'IUI-E201' || c === 'IUI-E501';
      });
      if (!hasE201Or501) {
        const eofFragDiag = this.diagTable.emit({
          code: isTruncated ? 'IUI-E501' : 'IUI-E201',
          severity: 'error',
          category: isTruncated ? 'recovery' : 'syntax',
          sourceSpan: node.sourceSpan,
          message: 'Unclosed JSXFragment at end of input',
          recoveryAction: 'isolate_block',
          affectedBlock: node.scope.scopeId,
          recoverable: true,
        });
        nextDiagRefs = [...nextDiagRefs, eofFragDiag];
        this.diagTable.bindNodeDiagnostics(node.identity.nodeId, nextDiagRefs);
        childChanged = true;
      }
    }

    const hasErr =
      this.analyzer.hasErrorDiag(nextDiagRefs) ||
      nextChildren.some((c) => c.completionStatus === 'REJECTED' || c.type === 'ErrorNode');

    const shouldPromoteThisNode = hasErr && node.completionStatus === 'RECOVERABLE';
    if (!shouldPromoteThisNode && !childChanged) return node;

    if (shouldPromoteThisNode) {
      this.collector.addOp({
        op: 'ISOLATE_ERROR',
        nodeId: node.identity.nodeId,
        completionStatus: 'REJECTED',
        executionEligibility: 'BLOCKED_INVALID',
        sourceSpan: node.sourceSpan,
      });
      this.collector.mergeProgramDelta(
        this.codegen.promoteComponentNodeToRejected(node.identity.nodeId, node.sourceSpan),
      );
    }

    return {
      ...node,
      diagnosticRefs: nextDiagRefs,
      completionStatus: shouldPromoteThisNode ? 'REJECTED' : node.completionStatus,
      executionEligibility: shouldPromoteThisNode ? 'BLOCKED_INVALID' : node.executionEligibility,
      children: nextChildren,
    };
  }

  // -------------------- O(1) Active Frontier Inspection & Explicit Snapshot Export --------------------

  buildActiveFrontierSummary(): {
    activeNodeCount: number;
    hasValidCommittedOrPreview: boolean;
    hasPendingOrPreview: boolean;
    hasJsOrUi: boolean;
    hasBlockedJsOrUi: boolean;
    hasDeferredJsOrUi: boolean;
  } {
    const N = this.decoder.length;
    let activeNodeCount = 0;
    let hasValidCommittedOrPreview = false;
    let hasPendingOrPreview = false;
    let hasJsOrUi = false;
    let hasBlockedJsOrUi = false;
    let hasDeferredJsOrUi = false;

    if (
      this.mode === 'MARKDOWN' ||
      this.mode === 'MARKDOWN_FENCED_CODE' ||
      this.mode === 'MARKDOWN_INLINE_CODE'
    ) {
      if (
        this.mode === 'MARKDOWN' &&
        this.cursor < N &&
        this.decoder.charAt(this.cursor) === '<' &&
        this.cursor + 1 < N &&
        isUpperAscii(this.decoder.charAt(this.cursor + 1))
      ) {
        activeNodeCount += 1;
        hasPendingOrPreview = true;
      } else if (this.md.active && N > this.md.startIdx) {
        const hasVisibleMd =
          this.advanceMdNonTriviaCheck(N) ||
          this.md.containsFencedCode ||
          this.md.containsInlineCode ||
          this.md.escapedRawHtmlCount > 0 ||
          this.md.diagIds.length > 0;
        if (hasVisibleMd) {
          activeNodeCount += 1;
          hasValidCommittedOrPreview = true;
          hasPendingOrPreview = true;
        }
      }
    }

    if (this.mode === 'PENDING_DELIMITER' && this.jsxStack.length === 0 && this.cursor < N) {
      if (
        this.md.active &&
        this.cursor > this.md.startIdx &&
        ((this.md.firstNonTriviaIdx !== -1 && this.md.firstNonTriviaIdx < this.cursor) ||
          this.md.containsFencedCode ||
          this.md.containsInlineCode ||
          this.md.escapedRawHtmlCount > 0 ||
          this.md.diagIds.length > 0)
      ) {
        activeNodeCount += 1;
        hasValidCommittedOrPreview = true;
      }
      activeNodeCount += 1;
      hasPendingOrPreview = true;
    }

    if (this.activeJs) {
      activeNodeCount += 1;
      hasPendingOrPreview = true;
      hasJsOrUi = true;
      hasDeferredJsOrUi = true;
    }

    if (this.jsxStack.length > 0) {
      activeNodeCount += 1;
      hasPendingOrPreview = true;
      hasJsOrUi = true;
      let stackHasErr = false;
      let stackHasDeferred = false;
      for (const f of this.jsxStack) {
        if (this.analyzer.hasErrorDiag(f.diagIds) || f.childRejectedOrErrorCount > 0) {
          stackHasErr = true;
        }
        if (
          f.isFragment ||
          f.childDeferredExprCount > 0 ||
          f.attributes.some((a) => a.executionEligibility === 'DEFERRED_INCOMPLETE') ||
          f.events.some((e) => e.executionEligibility === 'DEFERRED_INCOMPLETE')
        ) {
          stackHasDeferred = true;
        }
      }
      if (
        this.mode === 'JSX_ATTRIBUTE_STRING' ||
        this.mode === 'JSX_EXPRESSION' ||
        this.mode === 'PENDING_DELIMITER' ||
        (this.mode === 'JSX_CHILDREN' && this.cursor < N && this.decoder.charAt(this.cursor) === '<') ||
        (this.mode === 'JSX_ATTRIBUTE' &&
          this.activePropStartIdx >= 0 &&
          this.hasCharInRange(this.activePropStartIdx, N, '='))
      ) {
        stackHasDeferred = true;
      }
      if (stackHasErr) {
        hasBlockedJsOrUi = true;
      } else {
        hasValidCommittedOrPreview = true;
        if (stackHasDeferred) {
          hasDeferredJsOrUi = true;
        }
      }
    }

    if (this.decoder.hasIncompleteTail) {
      activeNodeCount += 1;
      hasPendingOrPreview = true;
    }

    return {
      activeNodeCount,
      hasValidCommittedOrPreview,
      hasPendingOrPreview,
      hasJsOrUi,
      hasBlockedJsOrUi,
      hasDeferredJsOrUi,
    };
  }

  drainFrontierMilestoneCandidates(needed: {
    needParseable: boolean;
    needPreviewable: boolean;
    needVisible: boolean;
    needInteractive: boolean;
  }): TopLevelNode[] {
    const onlyInteractiveNeeded =
      !needed.needParseable &&
      !needed.needPreviewable &&
      !needed.needVisible &&
      needed.needInteractive;
    const out: TopLevelNode[] = [];
    if (this.stepFrontierMilestoneCandidates.length > 0) {
      if (onlyInteractiveNeeded) {
        for (let i = 0; i < this.stepFrontierMilestoneCandidates.length; i += 1) {
          if (this.stepFrontierInteractiveFlags[i]) {
            out.push(this.stepFrontierMilestoneCandidates[i]);
          }
        }
      } else {
        out.push(...this.stepFrontierMilestoneCandidates);
      }
      this.stepFrontierMilestoneCandidates.length = 0;
      this.stepFrontierInteractiveFlags.length = 0;
    }
    const N = this.decoder.length;

    if (
      this.md.active &&
      N > this.md.startIdx &&
      this.md.firstNonTriviaIdx !== -1 &&
      this.md.firstNonTriviaIdx < N &&
      !this.md.milestoneReported &&
      (needed.needParseable || needed.needPreviewable || needed.needVisible)
    ) {
      this.md.milestoneReported = true;
      out.push({
        type: 'Markdown',
        sourceSpan: this.decoder.spanFromIndices(this.md.startIdx, N),
        completionStatus: 'PREVIEWABLE',
        executionEligibility: 'NOT_APPLICABLE',
        synthetic: false,
        scope: { scopeKind: 'document', scopeId: 'doc', parentScopeId: null },
        identity: {
          nodeId: this.md.emittedNodeId ?? `doc/md:${this.committedTopNodes.length}`,
          blockId: null,
          parentScopePath: 'doc',
          localKey: null,
          componentType: null,
          stateDeclarationId: null,
        },
        diagnosticRefs: [],
        raw: 'x',
        containsFencedCode: this.md.containsFencedCode,
        containsInlineCode: this.md.containsInlineCode,
        escapedRawHtmlCount: this.md.escapedRawHtmlCount,
      });
    }

    if (this.activeJs && needed.needParseable && !this.activeJs.milestoneReported) {
      this.activeJs.milestoneReported = true;
      out.push({
        type: 'JavaScriptBlock',
        sourceSpan: this.decoder.spanFromIndices(this.activeJs.startIdx, N),
        completionStatus: 'PENDING',
        executionEligibility: 'DEFERRED_INCOMPLETE',
        synthetic: false,
        scope: {
          scopeKind: this.activeJs.scopeMode === 'document' ? 'document' : 'block',
          scopeId: this.activeJs.scopeId,
          parentScopeId: this.activeJs.parentScopeId,
          declaredSymbols: [],
        },
        identity: {
          nodeId: this.activeJs.nodeId,
          blockId: this.activeJs.scopeId,
          parentScopePath: this.activeJs.scopeId,
          localKey: null,
          componentType: null,
          stateDeclarationId: null,
        },
        diagnosticRefs: [],
        blockScopeMode: this.activeJs.scopeMode,
        explicitBlockName: this.activeJs.explicitBlockName,
        closed: false,
        rawCode: '',
        declarations: [],
        stateDeclarations: [],
        derivedDeclarations: [],
        resourceReferences: [],
        helperFunctions: [],
      });
    }

    if (this.jsxStack.length > 0) {
      const top = this.jsxStack[this.jsxStack.length - 1];
      const textEnd = this.mode === 'PENDING_DELIMITER' ? this.cursor : N;
      const hasNonWhitespaceText =
        top.textRunStartIdx !== -1 &&
        textEnd > top.textRunStartIdx &&
        top.textRunFirstVisibleIdx !== -1 &&
        top.textRunFirstVisibleIdx < textEnd;

      // Encode top frame's milestone-relevant structural stage into a compact 3-bit mask:
      // bit 0 = created/parseable, bit 1 = openTagClosed, bit 2 = hasNonWhitespaceText
      const stageMask =
        1 | (top.openTagClosed ? 2 : 0) | (hasNonWhitespaceText ? 4 : 0);

      // Only materialize a lightweight O(1) frontier summary node (ZERO sliceText!) when top's
      // milestone-relevant stage mask actually advanced AND a still-unreached milestone could match it!
      const topCanAffectInteractive =
        !top.isFragment &&
        top.openTagClosed &&
        (top.events.length > 0 || Boolean(top.seenPropNames?.has('bind')));

      const relevantToUnreached =
        needed.needParseable ||
        needed.needPreviewable ||
        needed.needVisible ||
        (needed.needInteractive && topCanAffectInteractive);

      if (relevantToUnreached && (top.milestoneEvaluatedStageMask & stageMask) !== stageMask) {
        top.milestoneEvaluatedStageMask |= stageMask;
        const activeTextChildren: JSXChildNode[] = [];
        if (hasNonWhitespaceText) {
          // O(1) non-whitespace summary placeholder ('x') — ZERO decoder.sliceText on growing historical text!
          activeTextChildren.push({
            type: 'Text',
            value: 'x',
            sourceSpan: this.decoder.spanFromIndices(top.textRunStartIdx, textEnd),
            completionStatus: 'COMMITTED',
            executionEligibility: 'NOT_APPLICABLE',
            synthetic: false,
            scope: { scopeKind: 'jsx_local', scopeId: top.scopeId, parentScopeId: 'doc' },
            identity: {
              nodeId: top.textRunEmittedNodeId ?? `${top.nodeId}/Text:${top.childOrdinalCounter}`,
              blockId: top.scopeId,
              parentScopePath: top.nodeId,
              localKey: null,
              componentType: null,
              stateDeclarationId: null,
            },
            diagnosticRefs: [],
          });
        }

        const hasErr = this.analyzer.hasErrorDiag(top.diagIds) || top.childRejectedOrErrorCount > 0;
        const status: CompletionStatus = hasErr ? 'RECOVERABLE' : 'PREVIEWABLE';
        const elig: ExecutionEligibility = hasErr
          ? 'BLOCKED_INVALID'
          : !top.openTagClosed || top.childDeferredExprCount > 0
            ? 'DEFERRED_INCOMPLETE'
            : 'ELIGIBLE';

        if (top.isFragment) {
          out.push({
            type: 'JSXFragment',
            syntheticAutoClosed: true,
            sourceSpan: this.decoder.spanFromIndices(top.startIdx, N),
            completionStatus: status,
            executionEligibility: 'DEFERRED_INCOMPLETE',
            synthetic: false,
            scope: { scopeKind: 'jsx_local', scopeId: top.scopeId, parentScopeId: 'doc' },
            identity: {
              nodeId: top.nodeId,
              blockId: top.scopeId,
              parentScopePath: top.parentScopePath,
              localKey: null,
              componentType: 'Fragment',
              stateDeclarationId: null,
            },
            diagnosticRefs: [...top.diagIds],
            children: activeTextChildren,
          });
        } else {
          out.push({
            type: 'JSXElement',
            componentName: top.componentName,
            selfClosing: top.selfClosing,
            syntheticAutoClosed: true,
            sourceSpan: this.decoder.spanFromIndices(top.startIdx, N),
            completionStatus: status,
            executionEligibility: elig,
            synthetic: false,
            scope: { scopeKind: 'jsx_local', scopeId: top.scopeId, parentScopeId: 'doc' },
            identity: {
              nodeId: top.nodeId,
              blockId: top.scopeId,
              parentScopePath: top.parentScopePath,
              localKey: top.localKey,
              componentType: top.componentName,
              stateDeclarationId: null,
            },
            diagnosticRefs: [...top.diagIds],
            attributes: top.attributes,
            events: top.events,
            children: activeTextChildren,
          });
        }
      }
    }

    return out;
  }

  buildCurrentTopLevelSnapshot(isStreaming: boolean): TopLevelNode[] {
    const out: TopLevelNode[] = [...this.committedTopNodes];
    const N = this.decoder.length;

    // 1. Active Markdown or top-level `<But` identifier in progress
    if (
      isStreaming &&
      (this.mode === 'MARKDOWN' ||
        this.mode === 'MARKDOWN_FENCED_CODE' ||
        this.mode === 'MARKDOWN_INLINE_CODE')
    ) {
      if (
        this.mode === 'MARKDOWN' &&
        this.cursor < N &&
        this.decoder.charAt(this.cursor) === '<' &&
        this.cursor + 1 < N &&
        isUpperAscii(this.decoder.charAt(this.cursor + 1))
      ) {
        const eph = this.activeEphemerals[0];
        out.push({
          type: 'PendingNode',
          pendingKind: 'JSX_UNCLOSED_OPEN_TAG',
          lexicalBoundaryState: 'IDENTIFIER_IN_PROGRESS',
          sourceSpan: this.decoder.spanFromIndices(this.cursor, N),
          completionStatus: 'PENDING',
          executionEligibility: 'DEFERRED_INCOMPLETE',
          synthetic: true,
          scope: { scopeKind: 'document', scopeId: 'doc', parentScopeId: null },
          identity: {
            nodeId: eph?.nodeId ?? `doc/pending:${out.length}`,
            blockId: null,
            parentScopePath: 'doc',
            localKey: null,
            componentType: null,
            stateDeclarationId: null,
          },
          diagnosticRefs: eph ? [...eph.diagIds] : [],
        });
      } else if (this.md.active && N > this.md.startIdx) {
        const mdSnapEnd =
          this.mode === 'MARKDOWN' && this.cursor < N && this.decoder.charAt(this.cursor) === '<'
            ? this.cursor
            : N;
        if (mdSnapEnd > this.md.startIdx) {
          const raw = this.decoder.sliceText(this.md.startIdx, mdSnapEnd);
          const extraFence =
            this.mode === 'MARKDOWN' && this.cursor < mdSnapEnd && this.matchFenceOpenOnLine(this.cursor, mdSnapEnd) !== null;
          const extraInline =
            !extraFence &&
            this.mode === 'MARKDOWN' &&
            this.cursor < mdSnapEnd &&
            this.decoder.sliceText(this.cursor, mdSnapEnd).includes('`');
          const synthClosed =
            extraFence ||
            (this.mode === 'MARKDOWN_FENCED_CODE' &&
              (this.cursor >= mdSnapEnd ||
                this.matchFenceCloseOnLine(this.cursor, mdSnapEnd, this.fenceChar, this.fenceLen) === -1));
          if (
            raw.trim().length > 0 ||
            this.md.containsFencedCode ||
            this.md.containsInlineCode ||
            extraFence ||
            extraInline ||
            this.md.escapedRawHtmlCount > 0 ||
            this.md.diagIds.length > 0
          ) {
            out.push({
              type: 'Markdown',
              sourceSpan: this.decoder.spanFromIndices(this.md.startIdx, mdSnapEnd),
              completionStatus: 'PREVIEWABLE',
              executionEligibility: 'NOT_APPLICABLE',
              synthetic: false,
              ...(synthClosed ? { syntheticAutoClosed: true } : {}),
              scope: { scopeKind: 'document', scopeId: 'doc', parentScopeId: null },
              identity: {
                nodeId: this.md.emittedNodeId ?? `doc/md:${out.length}`,
                blockId: null,
                parentScopePath: 'doc',
                localKey: null,
                componentType: null,
                stateDeclarationId: null,
              },
              diagnosticRefs: [...this.md.diagIds],
              raw,
              containsFencedCode: this.md.containsFencedCode || extraFence,
              containsInlineCode: this.md.containsInlineCode || extraInline,
              escapedRawHtmlCount: this.md.escapedRawHtmlCount,
            });
          }
        }
      }
    }

    // 2. Top-level trailing partial delimiter (plus provisionally COMMITTED active Markdown before `this.cursor`)
    if (isStreaming && this.mode === 'PENDING_DELIMITER' && this.jsxStack.length === 0 && this.cursor < N) {
      if (this.md.active && this.cursor > this.md.startIdx) {
        const mdRaw = this.decoder.sliceText(this.md.startIdx, this.cursor);
        if (
          mdRaw.trim().length > 0 ||
          this.md.containsFencedCode ||
          this.md.containsInlineCode ||
          this.md.escapedRawHtmlCount > 0 ||
          this.md.diagIds.length > 0
        ) {
          out.push({
            type: 'Markdown',
            sourceSpan: this.decoder.spanFromIndices(this.md.startIdx, this.cursor),
            completionStatus: 'COMMITTED',
            executionEligibility: 'NOT_APPLICABLE',
            synthetic: false,
            ...(this.md.syntheticAutoClosed ? { syntheticAutoClosed: true } : {}),
            scope: { scopeKind: 'document', scopeId: 'doc', parentScopeId: null },
            identity: {
              nodeId: this.md.emittedNodeId ?? `doc/md:${out.length}`,
              blockId: null,
              parentScopePath: 'doc',
              localKey: null,
              componentType: null,
              stateDeclarationId: null,
            },
            diagnosticRefs: [...this.md.diagIds],
            raw: mdRaw,
            containsFencedCode: this.md.containsFencedCode,
            containsInlineCode: this.md.containsInlineCode,
            escapedRawHtmlCount: this.md.escapedRawHtmlCount,
          });
        }
      }
      const eph = this.activeEphemerals.find((e) => e.parentNodeId === null);
      out.push({
        type: 'PendingNode',
        pendingKind: 'DELIMITER_PREFIX',
        lexicalBoundaryState: 'PENDING_DELIMITER',
        sourceSpan: this.decoder.spanFromIndices(this.cursor, N),
        completionStatus: 'PENDING',
        executionEligibility: 'DEFERRED_INCOMPLETE',
        synthetic: true,
        scope: { scopeKind: 'document', scopeId: 'doc', parentScopeId: null },
        identity: {
          nodeId: eph?.nodeId ?? `doc/pending:${out.length}`,
          blockId: null,
          parentScopePath: 'doc',
          localKey: null,
          componentType: null,
          stateDeclarationId: null,
        },
        diagnosticRefs: eph ? [...eph.diagIds] : [],
      });
    }

    // 3. Active JavaScriptBlock
    if (isStreaming && this.activeJs) {
      const js = this.activeJs;
      if (js.provisionalCloseAtIdx >= 0) {
        // Note: if snapshotted right at `:::js ... :::` before next byte, finalize it cleanly!
        this.finalizeClosedJsBlock(js.provisionalCloseAtIdx, js.provisionalCloseAtIdx + 3);
        this.cursor = js.provisionalCloseAtIdx + 3;
        this.mode = 'MARKDOWN';
        return this.buildCurrentTopLevelSnapshot(isStreaming);
      }
      const snapScope =
        this.mode === 'JS_BLOCK_HEADER'
          ? this.analyzer.peekScopeForJsBlock(js.scopeMode, js.explicitBlockName)
          : (this.lockJsBlockScope(js), { scopeId: js.scopeId, parentScopeId: js.parentScopeId });
      const snapNodeId =
        this.mode === 'JS_BLOCK_HEADER' ? `${snapScope.scopeId}/js:${js.topIndex}` : js.nodeId;
      out.push({
        type: 'JavaScriptBlock',
        sourceSpan: this.decoder.spanFromIndices(js.startIdx, N),
        completionStatus: 'PENDING',
        executionEligibility: 'DEFERRED_INCOMPLETE',
        synthetic: false,
        scope: {
          scopeKind: js.scopeMode === 'document' ? 'document' : 'block',
          scopeId: snapScope.scopeId,
          parentScopeId: snapScope.parentScopeId,
          declaredSymbols: [],
        },
        identity: {
          nodeId: snapNodeId,
          blockId: snapScope.scopeId,
          parentScopePath: snapScope.scopeId,
          localKey: null,
          componentType: null,
          stateDeclarationId: null,
        },
        diagnosticRefs: [
          ...js.diagIds,
          ...(js.transientStreamingDiagId !== null ? [js.transientStreamingDiagId] : []),
        ],
        blockScopeMode: js.scopeMode,
        explicitBlockName: js.explicitBlockName,
        closed: false,
        rawCode: this.mode === 'JS_BLOCK_HEADER' ? '' : this.decoder.sliceText(js.bodyStartIdx, N),
        declarations: [],
        stateDeclarations: [],
        derivedDeclarations: [],
        resourceReferences: [],
        helperFunctions: [],
      });
    }

    // 4. Active open JSX stack (synthetically auto-closed bottom-up without mutating jsxStack!)
    if (isStreaming && this.jsxStack.length > 0) {
      let childPreviewFromBelow: JSXElementNode | JSXFragmentNode | null = null;
      for (let idx = this.jsxStack.length - 1; idx >= 0; idx -= 1) {
        const frame = this.jsxStack[idx];
        const isTop = idx === this.jsxStack.length - 1;
        const extraChildren: JSXChildNode[] = [];
        const extraAttrs: AttributeNode[] = [];
        const extraEvents: EventBindingNode[] = [];
        const extraDiags: number[] = [];

        if (frame.transientAutoCloseDiagId !== null) {
          extraDiags.push(frame.transientAutoCloseDiagId);
        }

        if (isTop) {
          // Include active non-indentation JSXText preview
          if (frame.textRunStartIdx !== -1 && N > frame.textRunStartIdx) {
            const textEnd = this.mode === 'PENDING_DELIMITER' ? this.cursor : N;
            if (textEnd > frame.textRunStartIdx && !(frame.textRunAllWhitespace && frame.textRunHasLineBreak)) {
              const cIdx = frame.textRunEmittedNodeId ? frame.textRunOrdinalIdx : frame.childOrdinalCounter;
              extraChildren.push({
                type: 'Text',
                value: this.decoder.sliceText(frame.textRunStartIdx, textEnd),
                sourceSpan: this.decoder.spanFromIndices(frame.textRunStartIdx, textEnd),
                completionStatus: 'COMMITTED',
                executionEligibility: 'NOT_APPLICABLE',
                synthetic: false,
                scope: { scopeKind: 'jsx_local', scopeId: frame.scopeId, parentScopeId: 'doc' },
                identity: {
                  nodeId: frame.textRunEmittedNodeId ?? `${frame.nodeId}/Text:${cIdx}`,
                  blockId: frame.scopeId,
                  parentScopePath: frame.nodeId,
                  localKey: null,
                  componentType: null,
                  stateDeclarationId: null,
                },
                diagnosticRefs: [],
              });
            }
          }

          // Include ephemeral child PendingNode (`<`, `<But`, `{unclosedExpr`)
          for (const eph of this.activeEphemerals) {
            if (eph.kind === 'pending_node' && eph.parentNodeId === frame.nodeId) {
              const pk: PendingNodeKind =
                this.mode === 'JSX_EXPRESSION'
                  ? 'JSX_UNCLOSED_EXPRESSION'
                  : this.mode === 'PENDING_DELIMITER'
                    ? 'DELIMITER_PREFIX'
                    : 'JSX_UNCLOSED_OPEN_TAG';
              const lbs: LexicalBoundaryState | undefined =
                pk === 'DELIMITER_PREFIX'
                  ? 'PENDING_DELIMITER'
                  : pk === 'JSX_UNCLOSED_OPEN_TAG'
                    ? 'IDENTIFIER_IN_PROGRESS'
                    : undefined;
              const pStart = this.mode === 'JSX_EXPRESSION' && this.activeExpr ? this.activeExpr.openBraceIdx : this.cursor;
              const pNode: PendingNode = {
                type: 'PendingNode',
                pendingKind: pk,
                ...(lbs ? { lexicalBoundaryState: lbs } : {}),
                sourceSpan: this.decoder.spanFromIndices(pStart, N),
                completionStatus: 'PENDING',
                executionEligibility: 'DEFERRED_INCOMPLETE',
                synthetic: true,
                scope: { scopeKind: 'jsx_local', scopeId: frame.scopeId, parentScopeId: 'doc' },
                identity: {
                  nodeId: eph.nodeId,
                  blockId: frame.scopeId,
                  parentScopePath: frame.nodeId,
                  localKey: null,
                  componentType: null,
                  stateDeclarationId: null,
                },
                diagnosticRefs: [...eph.diagIds],
              };
              extraChildren.push(pNode);
            } else if (eph.kind === 'pending_attr' && eph.ownerNodeId === frame.nodeId) {
              extraDiags.push(...eph.diagIds);
            }
          }

          // Include pending unclosed attribute / event on topFrame
          if (this.mode === 'JSX_ATTRIBUTE_STRING' && this.activeAttrStr) {
            const eph = this.activeEphemerals.find((e) => e.kind === 'pending_attr');
            const built = this.buildTransientPendingAttrOrEvent(
              frame,
              this.activeAttrStr.propName,
              '',
              this.decoder.spanFromIndices(this.activeAttrStr.propStartIdx, N),
              eph ? eph.diagIds : [],
            );
            if (built.attr) extraAttrs.push(built.attr);
            if (built.event) extraEvents.push(built.event);
          } else if (this.mode === 'JSX_EXPRESSION' && this.activeExpr && this.activeExpr.owner === 'attr') {
            const eph = this.activeEphemerals.find((e) => e.kind === 'pending_attr');
            const built = this.buildTransientPendingAttrOrEvent(
              frame,
              this.activeExpr.propName,
              this.decoder.sliceText(this.activeExpr.openBraceIdx + 1, N),
              this.decoder.spanFromIndices(this.activeExpr.propStartIdx, N),
              eph ? eph.diagIds : [],
            );
            if (built.attr) extraAttrs.push(built.attr);
            if (built.event) extraEvents.push(built.event);
          } else if (this.mode === 'JSX_ATTRIBUTE' && this.activePropStartIdx >= 0) {
            const tailText = this.decoder.sliceText(this.activePropStartIdx, N);
            const eqPos = tailText.indexOf('=');
            if (eqPos > 0) {
              const propName = tailText.slice(0, eqPos).trim();
              const built = this.buildTransientPendingAttrOrEvent(
                frame,
                propName,
                '',
                this.decoder.spanFromIndices(this.activePropStartIdx, N),
                [],
              );
              if (built.attr) extraAttrs.push(built.attr);
              if (built.event) extraEvents.push(built.event);
            }
          }
        }

        if (childPreviewFromBelow) {
          extraChildren.push(childPreviewFromBelow);
        }

        childPreviewFromBelow = this.materializeFrameAst(
          frame,
          N,
          true,
          true,
          extraChildren,
          extraAttrs,
          extraEvents,
          extraDiags,
        );
      }

      if (childPreviewFromBelow) {
        out.push(childPreviewFromBelow);
      }
    }

    // 5. Trailing incomplete UTF-8 sequence
    if (isStreaming && this.decoder.hasIncompleteTail) {
      const eph = this.activeEphemerals.find((e) => e.nodeId.startsWith('doc/pending:'));
      out.push({
        type: 'PendingNode',
        pendingKind: 'UTF8_INCOMPLETE_SEQUENCE',
        lexicalBoundaryState: 'UTF8_INCOMPLETE_SEQUENCE',
        sourceSpan: this.decoder.spanFromBytes(this.decoder.incompleteTailStartByte, this.decoder.totalBytes),
        completionStatus: 'PENDING',
        executionEligibility: 'DEFERRED_INCOMPLETE',
        synthetic: true,
        scope: { scopeKind: 'document', scopeId: 'doc', parentScopeId: null },
        identity: {
          nodeId: eph?.nodeId ?? `doc/pending:${out.length}`,
          blockId: null,
          parentScopePath: 'doc',
          localKey: null,
          componentType: null,
          stateDeclarationId: null,
        },
        diagnosticRefs: eph ? [...eph.diagIds] : [],
      });
    }

    return out;
  }

  dispose(): void {
    this.committedTopNodes.length = 0;
    this.openTagClosedNodeIds.clear();
    this.jsxStack.length = 0;
    this.activeEphemerals.length = 0;
    this.activeJs = null;
    this.activeAttrStr = null;
    this.activeExpr = null;
    this.rawHtmlIso = null;
    this.md = this.createEmptyMd();
  }
}
