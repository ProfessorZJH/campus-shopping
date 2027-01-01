/**
 * Platform-Agnostic Normative AST & Diagnostic Types for IUI Language Specification v1.0.
 *
 * Epistemic Attribution:
 * - [OFFICIAL_FACT]: OpenAI streams Markdown + JSX + delimited JS through a server-side compiler.
 * - [ENGINEERING_INFERENCE]: Streaming completionStatus must remain orthogonal to JS executionEligibility.
 * - [PROJECT_DECISION]: 14 normative AST node shapes, 31 IUI-* diagnostic codes, and UTF-8 [startByte, endByte) spans
 *   inherited from Phase 01 frozen `ast.schema.json` and `diagnostic.schema.json`.
 *
 * Strictly platform-independent: zero Vue, React, HTMLElement, DOM, or host closure references.
 */

export type StreamTermination =
  | 'STREAMING'
  | 'EOF_NORMAL'
  | 'EOF_TRUNCATED_TOKEN_LIMIT'
  | 'EOF_ABORTED_NETWORK';

export type LineEndingStyle = 'none' | 'lf' | 'crlf' | 'mixed';

export type CompletionStatus =
  | 'PENDING'
  | 'PREVIEWABLE'
  | 'COMMITTED'
  | 'RECOVERABLE'
  | 'REJECTED';

export type ExecutionEligibility =
  | 'NOT_APPLICABLE'
  | 'DEFERRED_INCOMPLETE'
  | 'ELIGIBLE'
  | 'BLOCKED_INVALID';

export type PendingTailKind =
  | 'NONE'
  | 'UTF8_INCOMPLETE_SEQUENCE'
  | 'DELIMITER_PREFIX'
  | 'MARKDOWN_UNCLOSED_FENCE'
  | 'MARKDOWN_INLINE'
  | 'JS_UNCLOSED_BLOCK'
  | 'JS_UNCLOSED_STRING'
  | 'JS_UNCLOSED_TEMPLATE'
  | 'JS_UNCLOSED_COMMENT'
  | 'JSX_UNCLOSED_OPEN_TAG'
  | 'JSX_UNCLOSED_ATTR_STRING'
  | 'JSX_UNCLOSED_EXPRESSION'
  | 'JSX_UNCLOSED_ELEMENT';

export type PendingNodeKind =
  | 'UTF8_INCOMPLETE_SEQUENCE'
  | 'DELIMITER_PREFIX'
  | 'JS_UNCLOSED_BLOCK'
  | 'JSX_UNCLOSED_OPEN_TAG'
  | 'JSX_UNCLOSED_ATTR_STRING'
  | 'JSX_UNCLOSED_EXPRESSION';

export type LexicalBoundaryState =
  | 'IDENTIFIER_IN_PROGRESS'
  | 'ATTRIBUTE_NAME_IN_PROGRESS'
  | 'ATTRIBUTE_VALUE_IN_PROGRESS'
  | 'PENDING_SELF_CLOSE'
  | 'PENDING_CLOSING_TAG'
  | 'PENDING_BLOCK_HEADER'
  | 'PENDING_SCOPE_VALUE'
  | 'PENDING_DELIMITER'
  | 'UTF8_INCOMPLETE_SEQUENCE';

export type StaticTypeStatus =
  | 'STATIC_VALID'
  | 'STATIC_INVALID'
  | 'RUNTIME_VALIDATION_REQUIRED'
  | 'NOT_APPLICABLE';

export type EvaluationContext =
  | 'PURE_DERIVED'
  | 'PURE_RENDER'
  | 'PURE_PROP'
  | 'EVENT_HANDLER'
  | 'INITIALIZATION';

export type ResourceKind =
  | 'catalog.sku'
  | 'catalog.snapshot'
  | 'media.product_image'
  | 'merchant.hours';

export interface SourceSpan {
  readonly startByte: number;
  readonly endByte: number;
  readonly startLine: number;
  readonly startColumn: number;
  readonly endLine: number;
  readonly endColumn: number;
}

export interface ScopeInfo {
  readonly scopeKind: 'document' | 'block' | 'jsx_local' | 'function_local';
  readonly scopeId: string;
  readonly parentScopeId: string | null;
  readonly declaredSymbols?: readonly string[];
  readonly referencedSymbols?: readonly string[];
}

export interface StateIdentityTemplate {
  readonly instanceId: string;
  readonly stateNamespaceSuffix: string;
}

export interface IdentityInfo {
  readonly nodeId: string;
  readonly blockId: string | null;
  readonly parentScopePath: string;
  readonly localKey: string | null;
  readonly componentType: string | null;
  readonly stateDeclarationId: string | null;
  readonly stateIdentityTemplate?: StateIdentityTemplate;
}

export interface CommitBoundary {
  readonly committedByteOffset: number;
  readonly committedNodeIds: readonly string[];
  readonly pendingTailStartByte: number;
  readonly pendingTailKind: PendingTailKind;
}

export type DiagnosticCode =
  | 'IUI-I001'
  | 'IUI-I002'
  | 'IUI-I003'
  | 'IUI-I004'
  | 'IUI-W101'
  | 'IUI-W102'
  | 'IUI-E101'
  | 'IUI-E102'
  | 'IUI-E201'
  | 'IUI-E202'
  | 'IUI-E203'
  | 'IUI-E204'
  | 'IUI-E205'
  | 'IUI-E206'
  | 'IUI-E207'
  | 'IUI-E301'
  | 'IUI-E302'
  | 'IUI-E303'
  | 'IUI-E304'
  | 'IUI-E305'
  | 'IUI-E306'
  | 'IUI-E401'
  | 'IUI-E402'
  | 'IUI-E403'
  | 'IUI-E404'
  | 'IUI-E405'
  | 'IUI-E406'
  | 'IUI-E501'
  | 'IUI-E502'
  | 'IUI-E503'
  | 'IUI-E504';

export type DiagnosticSeverity = 'info' | 'warning' | 'error';

export type DiagnosticCategory =
  | 'streaming'
  | 'lexical'
  | 'syntax'
  | 'component'
  | 'scope'
  | 'state'
  | 'security'
  | 'resource'
  | 'limits'
  | 'recovery';

export type RecoveryAction =
  | 'none'
  | 'hold_pending'
  | 'auto_close_preview'
  | 'defer_execution'
  | 'escape_as_text'
  | 'drop_prop'
  | 'disable_event'
  | 'isolate_node'
  | 'isolate_block'
  | 'reject_block'
  | 'reject_document';

export interface Diagnostic {
  readonly code: DiagnosticCode;
  readonly severity: DiagnosticSeverity;
  readonly category: DiagnosticCategory;
  readonly sourceSpan: SourceSpan;
  readonly message: string;
  readonly recoveryAction: RecoveryAction;
  affectedBlock: string | null;
  readonly recoverable: boolean;
  readonly detail?: Readonly<Record<string, unknown>>;
}

export interface ResourcePrefetchEntry {
  readonly declarationId: string;
  readonly resourceKind: ResourceKind;
  readonly params: Readonly<Record<string, unknown>>;
  readonly blockId: string;
  readonly readyForPrefetch: boolean;
}

export interface BaseAstNode {
  readonly sourceSpan: SourceSpan;
  readonly completionStatus: CompletionStatus;
  readonly executionEligibility: ExecutionEligibility;
  readonly synthetic: boolean;
  readonly scope: ScopeInfo;
  readonly identity: IdentityInfo;
  readonly diagnosticRefs: readonly number[];
}

export interface MarkdownNode extends BaseAstNode {
  readonly type: 'Markdown';
  readonly executionEligibility: 'NOT_APPLICABLE';
  readonly syntheticAutoClosed?: boolean;
  readonly raw: string;
  readonly containsFencedCode: boolean;
  readonly containsInlineCode: boolean;
  readonly escapedRawHtmlCount: number;
}

export interface StateDeclarationNode extends BaseAstNode {
  readonly type: 'StateDeclaration';
  readonly name: string;
  readonly initializerRaw: string;
  readonly initializerKind: 'literal' | 'array' | 'object' | 'expression';
  readonly serializable: boolean;
}

export interface DerivedDeclarationNode extends BaseAstNode {
  readonly type: 'DerivedDeclaration';
  readonly name: string;
  readonly expressionRaw: string;
  readonly dependencies: readonly string[];
  readonly pure: boolean;
}

export interface ResourceReferenceNode extends BaseAstNode {
  readonly type: 'ResourceReference';
  readonly name: string;
  readonly resourceKind: ResourceKind;
  readonly params: Readonly<Record<string, unknown>>;
  readonly readOnly: true;
  readonly authoritative: boolean;
}

export interface JavaScriptBlockNode extends BaseAstNode {
  readonly type: 'JavaScriptBlock';
  readonly blockScopeMode: 'block' | 'document';
  readonly explicitBlockName?: string | null;
  readonly closed: boolean;
  readonly rawCode: string;
  readonly declarations: readonly string[];
  readonly stateDeclarations: readonly StateDeclarationNode[];
  readonly derivedDeclarations: readonly DerivedDeclarationNode[];
  readonly resourceReferences: readonly ResourceReferenceNode[];
  readonly helperFunctions: readonly string[];
}

export interface ExpressionNode extends BaseAstNode {
  readonly type: 'Expression';
  readonly raw: string;
  readonly estreeKind: string;
  readonly referencedIdentifiers: readonly string[];
  readonly containsJsx: boolean;
  readonly nestedJsxElements?: readonly JSXElementNode[];
}

export interface AttributeNode extends BaseAstNode {
  readonly type: 'Attribute';
  readonly name: string;
  readonly valueKind: 'string' | 'boolean_shorthand' | 'expression' | 'pending';
  readonly staticTypeStatus?: StaticTypeStatus;
  readonly literalValue?: string | number | boolean | null;
  readonly expression?: ExpressionNode;
}

export interface EventBindingNode extends BaseAstNode {
  readonly type: 'EventBinding';
  readonly eventName: string;
  readonly handlerKind: 'arrow_function' | 'function_reference' | 'pending' | 'invalid';
  readonly expression: ExpressionNode;
}

export interface TextNode extends BaseAstNode {
  readonly type: 'Text';
  readonly value: string;
  readonly executionEligibility: 'NOT_APPLICABLE';
}

export interface ErrorNode extends BaseAstNode {
  readonly type: 'ErrorNode';
  readonly errorCode: string;
  readonly recoveryAction: string;
  readonly rawSnippetRedacted: string;
  readonly completionStatus: 'RECOVERABLE' | 'REJECTED';
  readonly executionEligibility: 'BLOCKED_INVALID';
}

export interface PendingNode extends BaseAstNode {
  readonly type: 'PendingNode';
  readonly pendingKind: PendingNodeKind;
  readonly lexicalBoundaryState?: LexicalBoundaryState;
  readonly completionStatus: 'PENDING';
  readonly executionEligibility: 'DEFERRED_INCOMPLETE';
  readonly synthetic: true;
}

export interface JSXElementNode extends BaseAstNode {
  readonly type: 'JSXElement';
  readonly componentName: string;
  readonly selfClosing: boolean;
  readonly syntheticAutoClosed: boolean;
  readonly attributes: readonly AttributeNode[];
  readonly events: readonly EventBindingNode[];
  readonly children: readonly JSXChildNode[];
}

export interface JSXFragmentNode extends BaseAstNode {
  readonly type: 'JSXFragment';
  readonly syntheticAutoClosed: boolean;
  readonly children: readonly JSXChildNode[];
}

export type JSXChildNode =
  | JSXElementNode
  | JSXFragmentNode
  | TextNode
  | ExpressionNode
  | ErrorNode
  | PendingNode;

export type TopLevelNode =
  | MarkdownNode
  | JavaScriptBlockNode
  | JSXElementNode
  | JSXFragmentNode
  | ErrorNode
  | PendingNode;

export interface SourceMeta {
  readonly totalBytes: number;
  readonly hasBom: boolean;
  readonly lineEndingStyle: LineEndingStyle;
  readonly streamTermination: StreamTermination;
}

export interface DocumentNode extends BaseAstNode {
  readonly type: 'Document';
  readonly specVersion: '1.0.0';
  readonly astSchemaVersion: '1.0.0';
  readonly sourceMeta: SourceMeta;
  readonly commitBoundary: CommitBoundary;
  readonly children: readonly TopLevelNode[];
  readonly diagnostics: readonly Diagnostic[];
  readonly resourcePrefetchPlan?: readonly ResourcePrefetchEntry[];
  readonly extensions?: Readonly<Record<string, unknown>>;
}
