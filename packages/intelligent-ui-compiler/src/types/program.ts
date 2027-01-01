/**
 * Platform-Agnostic Versioned JavaScript Program Representation & Runtime Handover Contract.
 *
 * Epistemic Attribution:
 * - [OFFICIAL_FACT]: OpenAI's server-side compiler builds a JavaScript program for each response
 *   consumed by an isolated client runtime.
 * - [ENGINEERING_INFERENCE]: State initializers must execute at most once per semantic state slot
 *   so subsequent streaming updates never overwrite user-mutated values; derived/render evaluation
 *   requires a read-only write barrier while event execution requires atomic rollback transactions.
 * - [PROJECT_DECISION]: Concrete `ProgramManifest` (`iui-program/1.0`) & `ProgramFragment` descriptors
 *   for Phase 03 QuickJS-NG WASM handover.
 */

import type {
  CompletionStatus,
  DiagnosticCode,
  EvaluationContext,
  ExecutionEligibility,
  RecoveryAction,
  ResourceKind,
  SourceSpan,
  StaticTypeStatus,
} from './ast.js';
import type { StateIdentity } from '../identity/stateIdentity.js';

export const PROGRAM_MANIFEST_VERSION = 'iui-program/1.0' as const;

export type CompilationFailureCategory =
  | 'USER_MODEL_INPUT_ERROR'
  | 'STATIC_SEMANTIC_REJECTION'
  | 'GENERATED_CODE_VERIFICATION_ERROR'
  | 'COMPILER_INTERNAL_DEFECT'
  | 'UNRECOVERABLE_INFRASTRUCTURE_ERROR';

export type CompilationStage =
  | 'UTF8_DECODE'
  | 'LEXICAL_SCAN'
  | 'ESTREE_PARSE'
  | 'STATIC_SEMANTICS'
  | 'JSX_LOWERING'
  | 'ES2022_CODEGEN_VERIFY';

export interface CodegenIsolationFailure {
  readonly failureCategory: CompilationFailureCategory;
  readonly diagnosticCode: DiagnosticCode;
  readonly sourceSpan: SourceSpan;
  readonly affectedBlock: string | null;
  readonly fragmentId: string;
  readonly targetNodeId: string;
  readonly compilationStage: CompilationStage;
  readonly recoveryAction: RecoveryAction;
  readonly message: string;
  readonly observableInternalReason?: string;
}

export type ProgramFragmentKind =
  | 'scope_logic'
  | 'prop_expression'
  | 'render_expression'
  | 'event_handler';

export type EventDeliveryMode = 'continuous_coalesceable' | 'discrete_barrier';

export interface ProgramDependency {
  readonly fromId: string;
  readonly toId: string;
  readonly kind:
    | 'reads_state'
    | 'reads_derived'
    | 'reads_resource'
    | 'calls_helper'
    | 'binds_state'
    | 'uses_scope';
}

export interface SourceMapping {
  readonly targetId: string;
  readonly targetKind:
    | 'fragment'
    | 'state'
    | 'derived'
    | 'event'
    | 'component'
    | 'resource';
  readonly sourceSpan: SourceSpan;
  /**
   * For JSX elements/fragments whose opening tag completed (`openTagClosed === true`),
   * records the exact `[startByte, openTagEndByte)` opening-tag span independently of the
   * full element `sourceSpan` (`P02-R2-03`).
   */
  readonly openingTagSpan?: SourceSpan;
}

export interface ResourceTargetBindingDelta {
  readonly op: 'BIND_RESOURCE_TARGET' | 'UNBIND_RESOURCE_TARGET';
  readonly resourceId: string;
  readonly declarationId: string;
  readonly messageId: string;
  readonly scopeId: string;
  readonly targetComponentNodeId: string;
  readonly propName?: string;
  readonly resourceRevision: number;
}

export interface StateDeclarationDescriptor {
  readonly stateDeclarationId: string;
  readonly name: string;
  readonly scopeId: string;
  readonly blockId: string;
  readonly stateIdentity: StateIdentity;
  readonly initializerKind: 'literal' | 'array' | 'object' | 'expression';
  readonly initializerCode: string;
  readonly staticInitType: string;
  readonly serializable: boolean;
  readonly initPolicy: 'INIT_ONCE_PRESERVE_USER_STATE';
  readonly fragmentId: string;
  readonly sourceSpan: SourceSpan;
}

export interface DerivedDeclarationDescriptor {
  readonly derivedDeclarationId: string;
  readonly name: string;
  readonly scopeId: string;
  readonly blockId: string;
  readonly expressionCode: string;
  readonly dependencies: readonly string[];
  readonly pure: boolean;
  readonly requiresReadOnlyBarrier: true;
  readonly fragmentId: string;
  readonly sourceSpan: SourceSpan;
}

export interface EventFunctionDescriptor {
  readonly eventId: string;
  readonly targetNodeId: string;
  readonly blockId: string;
  readonly scopeId: string;
  readonly componentType: string;
  readonly eventName: string;
  readonly handlerKind: 'arrow_function' | 'function_reference';
  readonly referencedFunctionName: string | null;
  readonly deliveryMode: EventDeliveryMode;
  readonly payloadType: string;
  readonly transactional: true;
  readonly rollbackOnException: true;
  readonly fragmentId: string;
  readonly readyWhenFragmentIds: readonly string[];
  readonly sourceSpan: SourceSpan;
}

export interface ResourceDescriptor {
  readonly resourceId: string;
  readonly declarationId: string;
  readonly nodeId: string;
  readonly messageId: string;
  readonly blockId: string;
  readonly scopeId: string;
  readonly name: string;
  readonly kind: ResourceKind;
  readonly normalizedParameters: Readonly<Record<string, unknown>>;
  readonly authoritative: boolean;
  readonly readOnly: true;
  readonly targetComponentNodeIds: readonly string[];
  readonly readyForPrefetch: boolean;
  readonly revision: number;
  readonly sourceSpan: SourceSpan;
}

export interface RuntimePropValidationRequirement {
  readonly nodeId: string;
  readonly componentType: string;
  readonly propName: string;
  readonly expectedValueType: string | readonly string[];
  readonly enumValues?: readonly string[];
  readonly fragmentId: string;
  readonly sourceSpan: SourceSpan;
}

export type ComponentPropBinding =
  | {
      readonly kind: 'static_literal';
      readonly propName: string;
      readonly value: string | number | boolean | null;
      readonly staticTypeStatus: StaticTypeStatus;
    }
  | {
      readonly kind: 'state_bind';
      readonly propName: string;
      readonly stateDeclarationId: string;
      readonly symbolName: string;
      readonly bindValueType: string | null;
      readonly staticTypeStatus: StaticTypeStatus;
    }
  | {
      readonly kind: 'resource_bind';
      readonly propName: string;
      readonly resourceId: string;
      readonly symbolName: string;
      readonly staticTypeStatus: StaticTypeStatus;
    }
  | {
      readonly kind: 'expression_thunk';
      readonly propName: string;
      readonly fragmentId: string;
      readonly containsJsx: boolean;
      readonly staticTypeStatus: StaticTypeStatus;
    };

export interface ComponentEventRef {
  readonly eventName: string;
  readonly eventId: string;
  readonly fragmentId: string;
  readonly deliveryMode: EventDeliveryMode;
}

export interface ComponentInstruction {
  readonly nodeId: string;
  readonly blockId: string | null;
  readonly scopeId: string;
  readonly parentNodeId: string | null;
  readonly ordinalIndex: number;
  readonly instructionKind: 'markdown' | 'element' | 'fragment' | 'text' | 'expression' | 'error';
  readonly componentType: string | null;
  readonly localKey: string | null;
  readonly textContent?: string;
  readonly expressionFragmentId?: string;
  readonly errorCode?: string;
  readonly props: readonly ComponentPropBinding[];
  readonly events: readonly ComponentEventRef[];
  readonly childNodeIds: readonly string[];
  readonly syntheticAutoClosed: boolean;
  readonly completionStatus: CompletionStatus;
  readonly executionEligibility: ExecutionEligibility;
  readonly sourceSpan: SourceSpan;
}

export interface ProgramFragment {
  readonly fragmentId: string;
  readonly fragmentVersion: number;
  readonly kind: ProgramFragmentKind;
  readonly scopeId: string;
  readonly blockId: string;
  readonly targetNodeId: string;
  readonly executionContext: EvaluationContext;
  readonly readOnlyWriteBarrier: boolean;
  readonly transactional: boolean;
  readonly immutable: boolean;
  readonly exportedSymbols: readonly string[];
  readonly requiredScopeIds: readonly string[];
  readonly requiredFragmentIds: readonly string[];
  readonly code: string;
  readonly codeHash: string;
  readonly syntaxVerifiedEs2022: boolean;
  readonly sourceSpan: SourceSpan;
}

export interface HostBridgeContract {
  readonly allowedCapabilities: readonly [
    'readonly_catalog_snapshot',
    'readonly_resource_prefetch',
    'commerce_draft_intent',
  ];
  readonly directNetworkEgressAllowed: false;
  readonly domAccessAllowed: false;
  readonly directTransactionWriteAllowed: false;
}

export interface ProgramManifest {
  readonly manifestVersion: typeof PROGRAM_MANIFEST_VERSION;
  readonly protocolIdentifier: 'iui-lang/1.0';
  readonly languageVersion: '1.0.0';
  readonly sessionId: string;
  readonly messageId: string;
  readonly conversationId: string;
  readonly tenantId: string | null;
  readonly revision: number;
  readonly documentScopeSymbols: readonly string[];
  readonly blockScopeIds: readonly string[];
  readonly topLevelNodeIds: readonly string[];
  readonly fragments: readonly ProgramFragment[];
  readonly stateDeclarations: readonly StateDeclarationDescriptor[];
  readonly derivedDeclarations: readonly DerivedDeclarationDescriptor[];
  readonly eventHandlers: readonly EventFunctionDescriptor[];
  readonly resources: readonly ResourceDescriptor[];
  readonly componentInstructions: readonly ComponentInstruction[];
  readonly dependencies: readonly ProgramDependency[];
  readonly runtimeValidations: readonly RuntimePropValidationRequirement[];
  readonly sourceMappings: readonly SourceMapping[];
  readonly hostBridgeContract: HostBridgeContract;
}
