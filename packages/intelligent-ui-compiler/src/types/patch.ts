/**
 * BlockPatchEnvelope v1.0 — Versioned True Incremental Streaming Patch Protocol.
 *
 * Epistemic Attribution:
 * - [OFFICIAL_FACT]: Server streams incremental compiled partial program & auto-closed UI updates.
 * - [ENGINEERING_INFERENCE]: Incremental patches must reference stable node IDs, carry monotonic
 *   sequence/baseRevision chains, never delete/recreate nodes upon real tag closure, and never
 *   retransmit already-committed historical AST or JavaScript fragments.
 * - [PROJECT_DECISION]: `iui-patch/1.0` JSON envelope schema and 10 structured operation kinds.
 */

import type {
  CompletionStatus,
  Diagnostic,
  ExecutionEligibility,
  LexicalBoundaryState,
  LineEndingStyle,
  PendingNodeKind,
  PendingTailKind,
  ResourceKind,
  SourceSpan,
  StreamTermination,
} from './ast.js';
import type {
  ComponentInstruction,
  DerivedDeclarationDescriptor,
  EventFunctionDescriptor,
  ProgramDependency,
  ProgramFragment,
  ResourceTargetBindingDelta,
  RuntimePropValidationRequirement,
  SourceMapping,
  StateDeclarationDescriptor,
} from './program.js';
import type { StateIdentity } from '../identity/stateIdentity.js';
import type { FirstFrameMilestones } from './session.js';

export const PATCH_PROTOCOL_VERSION = 'iui-patch/1.0' as const;

export interface PatchNodePayload {
  readonly nodeId: string;
  readonly nodeType:
    | 'Markdown'
    | 'JavaScriptBlock'
    | 'JSXElement'
    | 'JSXFragment'
    | 'Text'
    | 'Expression'
    | 'ErrorNode'
    | 'PendingNode';
  readonly parentNodeId: string | null;
  readonly index: number;
  readonly blockId: string | null;
  readonly scopeKind: 'document' | 'block' | 'jsx_local' | 'function_local';
  readonly scopeId: string;
  readonly parentScopeId: string | null;
  readonly parentScopePath: string;
  readonly localKey: string | null;
  readonly componentName: string | null;
  readonly selfClosing?: boolean;
  readonly synthetic: boolean;
  readonly syntheticAutoClosed?: boolean;
  readonly completionStatus: CompletionStatus;
  readonly executionEligibility: ExecutionEligibility;
  readonly sourceSpan: SourceSpan;
  // Type-specific fields (carries ONLY this node's initial own payload, zero historical siblings)
  readonly initialText?: string;
  readonly containsFencedCode?: boolean;
  readonly containsInlineCode?: boolean;
  readonly escapedRawHtmlCount?: number;
  readonly jsBlockMeta?: {
    readonly blockScopeMode: 'block' | 'document';
    readonly explicitBlockName: string | null;
    readonly closed: boolean;
    readonly rawCode: string;
    readonly declarations: readonly string[];
    readonly stateDeclarations: readonly import('./ast.js').StateDeclarationNode[];
    readonly derivedDeclarations: readonly import('./ast.js').DerivedDeclarationNode[];
    readonly resourceReferences: readonly import('./ast.js').ResourceReferenceNode[];
    readonly helperFunctions: readonly string[];
  };
  readonly expressionMeta?: {
    readonly raw: string;
    readonly estreeKind: string;
    readonly referencedIdentifiers: readonly string[];
    readonly containsJsx: boolean;
    readonly nestedJsxElements?: readonly import('./ast.js').JSXElementNode[];
  };
  readonly attributes?: readonly import('./ast.js').AttributeNode[];
  readonly events?: readonly import('./ast.js').EventBindingNode[];
  readonly errorMeta?: {
    readonly errorCode: string;
    readonly recoveryAction: string;
    readonly rawSnippetRedacted: string;
  };
  readonly pendingMeta?: {
    readonly pendingKind: PendingNodeKind;
    readonly lexicalBoundaryState?: LexicalBoundaryState;
  };
}

export type PatchOperation =
  | {
      readonly op: 'INSERT_NODE';
      readonly node: PatchNodePayload;
    }
  | {
      readonly op: 'UPDATE_ATTRIBUTES';
      readonly nodeId: string;
      readonly attributes?: readonly import('./ast.js').AttributeNode[];
      readonly events?: readonly import('./ast.js').EventBindingNode[];
      readonly completionStatus?: CompletionStatus;
      readonly executionEligibility?: ExecutionEligibility;
      readonly syntheticAutoClosed?: boolean;
      readonly sourceSpan?: SourceSpan;
      readonly containsFencedCode?: boolean;
      readonly containsInlineCode?: boolean;
      readonly escapedRawHtmlCount?: number;
    }
  | {
      readonly op: 'APPEND_TEXT';
      readonly nodeId: string;
      readonly deltaText: string;
      readonly sourceSpan: SourceSpan;
      readonly completionStatus?: CompletionStatus;
      readonly syntheticAutoClosed?: boolean;
      readonly containsFencedCode?: boolean;
      readonly containsInlineCode?: boolean;
      readonly escapedRawHtmlCount?: number;
    }
  | {
      readonly op: 'REPLACE_EPHEMERAL';
      readonly targetNodeId: string;
      readonly replacement: PatchNodePayload;
    }
  | {
      readonly op: 'CONFIRM_CLOSE';
      readonly nodeId: string;
      readonly selfClosing?: boolean;
      readonly completionStatus: CompletionStatus;
      readonly executionEligibility: ExecutionEligibility;
      readonly sourceSpan: SourceSpan;
      readonly jsBlockMeta?: PatchNodePayload['jsBlockMeta'];
      readonly truncateTextToLength?: number;
    }
  | {
      readonly op: 'REMOVE_EPHEMERAL';
      readonly nodeId: string;
      readonly parentNodeId: string | null;
      readonly reason: string;
    }
  | {
      readonly op: 'ISOLATE_ERROR';
      readonly nodeId: string;
      readonly completionStatus: 'RECOVERABLE' | 'REJECTED';
      readonly executionEligibility: 'BLOCKED_INVALID';
      readonly sourceSpan?: SourceSpan;
      readonly convertToErrorNode?: {
        readonly errorCode: string;
        readonly recoveryAction: string;
        readonly rawSnippetRedacted: string;
      };
      readonly truncateTextToLength?: number;
    }
  | {
      readonly op: 'UPDATE_COMMIT_BOUNDARY';
      readonly totalBytes: number;
      readonly hasBom: boolean;
      readonly lineEndingStyle: LineEndingStyle;
      readonly documentSpan: SourceSpan;
      readonly documentCompletionStatus: CompletionStatus;
      readonly documentExecutionEligibility: ExecutionEligibility;
      readonly newlyDeclaredDocumentSymbols: readonly string[];
      readonly committedByteOffset: number;
      readonly newlyCommittedNodeIds: readonly string[];
      readonly pendingTailStartByte: number;
      readonly pendingTailKind: PendingTailKind;
      readonly firstFrameMilestones?: Partial<FirstFrameMilestones>;
    }
  | {
      readonly op: 'STREAM_COMPLETE';
      readonly reason: 'EOF_NORMAL';
      readonly totalBytes: number;
      readonly finalDocumentStatus: CompletionStatus;
      readonly finalExecutionEligibility: ExecutionEligibility;
    }
  | {
      readonly op: 'STREAM_TERMINATED_ABNORMAL';
      readonly reason: 'EOF_TRUNCATED_TOKEN_LIMIT' | 'EOF_ABORTED_NETWORK' | 'REJECTED_LIMIT';
      readonly totalBytes: number;
      readonly finalDocumentStatus: CompletionStatus;
      readonly finalExecutionEligibility: ExecutionEligibility;
      readonly rejectAllChildren?: boolean;
    };

export interface IndexedDiagnostic {
  readonly id: number;
  readonly diagnostic: Diagnostic;
}

export interface NodeDiagnosticBinding {
  readonly nodeId: string;
  readonly diagnosticIds: readonly number[];
}

export interface DiagnosticsDelta {
  readonly added: readonly IndexedDiagnostic[];
  readonly retiredIds: readonly number[];
  readonly nodeBindings: readonly NodeDiagnosticBinding[];
}

export interface ResourcePrefetchDeltaEntry {
  readonly resourceId: string;
  readonly declarationId: string;
  readonly messageId: string;
  readonly blockId: string;
  readonly scopeId?: string;
  readonly name?: string;
  readonly nodeId: string;
  readonly kind: ResourceKind;
  readonly normalizedParameters: Readonly<Record<string, unknown>>;
  readonly dependency: readonly string[];
  readonly authoritative: boolean;
  readonly readyForPrefetch: boolean;
  readonly revision: number;
  readonly sourceSpan?: SourceSpan;
  readonly targetComponentNodeIds?: readonly string[];
}

export interface ProgramDelta {
  readonly commitFragments: readonly ProgramFragment[];
  readonly retireFragmentIds: readonly string[];
  readonly stateDeclarations: readonly StateDeclarationDescriptor[];
  readonly derivedDeclarations: readonly DerivedDeclarationDescriptor[];
  readonly eventDescriptors: readonly EventFunctionDescriptor[];
  readonly componentInstructions: readonly ComponentInstruction[];
  readonly dependencies: readonly ProgramDependency[];
  readonly runtimeValidations: readonly RuntimePropValidationRequirement[];
  readonly sourceMappings: readonly SourceMapping[];
  readonly resourceBindings?: readonly ResourceTargetBindingDelta[];
}

export interface BlockPatchEnvelope {
  readonly protocolVersion: typeof PATCH_PROTOCOL_VERSION;
  readonly languageVersion: '1.0.0';
  readonly protocolIdentifier: 'iui-lang/1.0';
  readonly messageId: string;
  readonly sessionId: string;
  readonly stateIdentity: StateIdentity;
  readonly sequence: number;
  readonly baseRevision: number;
  readonly revision: number;
  readonly envelopeHash: string;
  readonly operations: readonly PatchOperation[];
  readonly programDelta: ProgramDelta;
  readonly diagnosticsDelta: DiagnosticsDelta;
  readonly resourcePrefetchDelta: readonly ResourcePrefetchDeltaEntry[];
  readonly termination: {
    readonly state: StreamTermination;
    readonly isFinal: boolean;
  };
  readonly metricsReference: {
    readonly sequence: number;
    readonly inputBytesTotal: number;
    readonly deltaInputBytes: number;
    readonly operationCount: number;
    readonly patchComputeMs: number;
  };
}
