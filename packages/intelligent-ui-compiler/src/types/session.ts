/**
 * Persistent Incremental Compiler Session API, Resource Limits, First-Frame Milestones & Metrics.
 */

import type {
  CompletionStatus,
  DocumentNode,
  ExecutionEligibility,
  PendingTailKind,
  StreamTermination,
} from './ast.js';
import type { BlockPatchEnvelope } from './patch.js';
import type { ProgramManifest } from './program.js';

export type TerminationReason =
  | 'EOF_NORMAL'
  | 'EOF_TRUNCATED_TOKEN_LIMIT'
  | 'EOF_ABORTED_NETWORK';

export interface ResourceLimits {
  readonly maxDocumentBytes: number;
  readonly maxJsxDepth: number;
  readonly maxAstNodes: number;
  readonly maxTopLevelBlocks: number;
  readonly maxJsBlockBytes: number;
  readonly maxPropsPerElement: number;
  readonly maxStateDeclarationsPerBlock: number;
}

export const DEFAULT_RESOURCE_LIMITS: ResourceLimits = Object.freeze({
  maxDocumentBytes: 262144,
  maxJsxDepth: 32,
  maxAstNodes: 2000,
  maxTopLevelBlocks: 64,
  maxJsBlockBytes: 32768,
  maxPropsPerElement: 32,
  maxStateDeclarationsPerBlock: 64,
});

export interface CompilerSessionOptions {
  readonly protocolIdentifier?: string;
  readonly specVersion?: string;
  readonly sessionId: string;
  readonly messageId: string;
  readonly conversationId?: string;
  readonly tenantId?: string | null;
  readonly instanceId?: string;
  readonly componentRegistryVersion?: string;
  readonly resourceLimits?: Partial<ResourceLimits>;
  /**
   * Optional bounded patch coalescing threshold in bytes during high-frequency pushes;
   * defaults to 0 (emit patch immediately on every meaningful state change without waiting for EOF).
   */
  readonly minCoalesceBytes?: number;
  /**
   * Deterministic fault-injection hook for verifying post-lowering ES2022 codegen syntax isolation
   * through the real production pipeline (Phase 02 R1 Section 9 & Regression #22).
   */
  readonly debugCodegenCorruptHook?: (info: {
    readonly fragmentId: string;
    readonly kind: string;
    readonly scopeId: string;
    readonly generatedCode: string;
  }) => string;
}

export interface MilestoneRecord {
  readonly reached: boolean;
  readonly relMs: number | null;
  readonly pushIndex: number | null;
  readonly byteOffset: number | null;
  readonly triggerNodeId: string | null;
  readonly verificationScope: 'COMPILER_PROVEN' | 'REQUIRES_BROWSER_AND_RUNTIME';
}

export interface FirstFrameMilestones {
  readonly FIRST_PARSEABLE_NODE: MilestoneRecord;
  readonly FIRST_PREVIEWABLE_STRUCTURE: MilestoneRecord;
  readonly FIRST_VISIBLE_CONTENT_CANDIDATE: MilestoneRecord;
  readonly FIRST_INTERACTIVE_PROGRAM_READY: MilestoneRecord;
  readonly FIRST_BROWSER_PAINT: MilestoneRecord;
  readonly FIRST_SUCCESSFUL_USER_INTERACTION: MilestoneRecord;
  readonly STREAM_FINISHED: {
    readonly reached: boolean;
    readonly relMs: number | null;
    readonly reason: StreamTermination;
  };
}

export interface StageTimingsMs {
  utf8DecodeMs: number;
  lexicalScanMs: number;
  syntaxProcessMs: number;
  estreeParseMs: number;
  staticSemanticsMs: number;
  dependencyGraphMs: number;
  astBuildUpdateMs: number;
  programCodegenMs: number;
  patchBuildMs: number;
  serializationMs: number;
  adapterIpcMs: number;
  finishMs: number;
  totalWallMs: number;
  totalCpuUserMs: number;
  totalCpuSystemMs: number;
}

export interface CompilerMetrics {
  inputBytes: number;
  decodedBytes: number;
  lexicalBytesVisited: number;
  historicalBytesRevisited: number;
  /** P02-01B explicit lexical cursor revisit bytes (`idx < maxVisitedScalar`). */
  historicalLexicalBytesRevisited: number;

  /** P02-01B hot-path IncrementalUtf8Decoder.sliceText invocation count (excludes explicit snapshot exports). */
  sliceTextCalls: number;
  /** P02-01B hot-path UTF-16 code units returned by IncrementalUtf8Decoder.sliceText (`str.length`). */
  sliceTextRequestedCodeUnits: number;
  /** P02-01B hot-path UTF-8 bytes spanned by IncrementalUtf8Decoder.sliceText (`endByte - startByte` in O(1)). */
  sliceTextRequestedBytes: number;
  /** P02-01B hot-path UTF-8 bytes re-materialized from already-sliced historical byte intervals `[0, maxSlicedEndByte)`. */
  historicalTextBytesMaterialized: number;
  /** P02-01B number of page/chunk array `.join('')` calls inside IncrementalUtf8Decoder.sliceText. */
  decoderPageJoins: number;
  /** P02-01B total hot-path UTF-8 text bytes materialized (`sliceTextRequestedBytes` + multi-chunk string assembly joins). */
  textMaterializationBytes: number;
  /** P02-01B UTF-8 text bytes materialized specifically while constructing First-Frame frontier candidates. */
  frontierCandidateTextBytes: number;
  /** P02-01B AST / candidate nodes visited by FirstFrameTracker milestone evaluation. */
  milestoneNodesVisited: number;

  parserInputBytes: number;
  /** P02-01B UTF-8 bytes re-parsed across overlapping Acorn parser intervals. */
  reparsedHistoricalBytes: number;
  semanticNodesVisited: number;
  astNodesCreated: number;
  astNodesUpdated: number;
  astNodesReused: number;
  fullDocumentReparseCount: number;
  unitCloseAnalysisCount: number;
  unitCloseAnalysisBytes: number;

  /** P02-01B explicit `exportAstSnapshot()` / `exportProgramSnapshot()` call count. */
  snapshotExportCount: number;
  /** P02-01B UTF-8 JSON bytes produced by explicit `exportAstSnapshot()` / `exportProgramSnapshot()` calls. */
  snapshotExportBytes: number;

  codegenBytes: number;
  /** P02-01B generated ES2022 ProgramFragment UTF-8 code bytes. */
  programCodegenBytes: number;
  serializedBytes: number;
  /** P02-01B serialized BlockPatchEnvelope UTF-8 JSON bytes. */
  serializedEnvelopeBytes: number;
  patchPayloadBytes: number;
  wireBytes: number;
  /** P02-01B actual HTTP/SSE/TCP bytes received over loopback transport when attached. */
  actualLoopbackReceivedBytes: number;

  pendingTailBytes: number;
  peakRetainedBytes: number;
  pushCount: number;
  emittedPatchCount: number;
  timingsMs: StageTimingsMs;
  firstFrameMilestones: FirstFrameMilestones;
}

export interface SerializedEnvelope {
  readonly json: string;
  readonly utf8Bytes: number;
}

export interface CompileDelta {
  readonly sessionId: string;
  readonly messageId: string;
  readonly state: StreamTermination;
  readonly revision: number;
  readonly documentStatus: CompletionStatus;
  readonly executionEligibility: ExecutionEligibility;
  readonly committedByteOffset: number;
  readonly committedNodeCount: number;
  readonly newlyCommittedNodeIds: readonly string[];
  readonly pendingTailStartByte: number;
  readonly pendingTailKind: PendingTailKind;
  readonly envelope: BlockPatchEnvelope | null;
  readonly serializedEnvelope: SerializedEnvelope | null;
}

export interface CompilerSession {
  readonly sessionId: string;
  readonly messageId: string;
  readonly protocolIdentifier: 'iui-lang/1.0';
  readonly specVersion: '1.0.0';
  readonly componentRegistryVersion: string;
  readonly resourceLimits: ResourceLimits;
  readonly isFinished: boolean;
  readonly isDisposed: boolean;

  pushBytes(chunk: Uint8Array): CompileDelta;
  finish(reason?: TerminationReason): CompileDelta;
  cancel(): CompileDelta;
  getMetrics(): CompilerMetrics;
  recordWireBytes(wireBytesDelta: number, serializationBytesDelta?: number, adapterMsDelta?: number): void;

  /**
   * Explicit checkpoint / final export ONLY — never invoked implicitly inside pushBytes().
   */
  exportAstSnapshot(): DocumentNode;
  exportProgramSnapshot(): ProgramManifest;
  dispose(): void;
}
