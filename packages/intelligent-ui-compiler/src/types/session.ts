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
  parserInputBytes: number;
  semanticNodesVisited: number;
  astNodesCreated: number;
  astNodesUpdated: number;
  astNodesReused: number;
  fullDocumentReparseCount: number;
  unitCloseAnalysisCount: number;
  unitCloseAnalysisBytes: number;
  codegenBytes: number;
  serializedBytes: number;
  patchPayloadBytes: number;
  wireBytes: number;
  pendingTailBytes: number;
  peakRetainedBytes: number;
  pushCount: number;
  emittedPatchCount: number;
  timingsMs: StageTimingsMs;
  firstFrameMilestones: FirstFrameMilestones;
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
