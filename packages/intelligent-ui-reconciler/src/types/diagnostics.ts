/**
 * Phase 04 Structured Reconciler Diagnostics & Redaction.
 *
 * Zero DOM / Vue / React / QuickJS dependencies. Pure JSON-serializable records.
 * Attribution: [PROJECT_DECISION] + [ENGINEERING_INFERENCE].
 */

import type { SourceSpan } from '@campus-shopping/intelligent-ui-compiler';

export type ReconcilerErrorCode =
  | 'IUI-RC-KEY-001'
  | 'IUI-RC-DUP-KEY-002'
  | 'IUI-RC-UNKEYED-003'
  | 'IUI-RC-CONTRACT-004'
  | 'IUI-RC-BOUNDARY-005'
  | 'IUI-RC-STALE-006'
  | 'IUI-RC-PATCH-007'
  | 'IUI-RC-EVENT-008'
  | 'IUI-RC-ISOLATE-009';

export type ReconcilerDiagnosticCategory =
  | 'ILLEGAL_NODE_KEY'
  | 'DUPLICATE_SIBLING_KEY'
  | 'UNKEYED_DYNAMIC_INTERACTIVE_NODE'
  | 'INPUT_CONTRACT_VIOLATION'
  | 'SECURITY_OR_QUOTA_BOUNDARY'
  | 'STALE_OR_DISORDERED_SNAPSHOT'
  | 'UI_PATCH_PROTOCOL_VIOLATION'
  | 'STALE_OR_REVOKED_EVENT_TARGET'
  | 'LOCAL_SUBTREE_ISOLATION';

export type ReconcilerDiagnosticSeverity = 'error' | 'warning' | 'info';

export type ReconcilerRecoveryAction =
  | 'reject_node_or_batch'
  | 'disambiguate_and_isolate_duplicate'
  | 'conservative_transient_invalidation'
  | 'ignore_stale_or_duplicate'
  | 'request_full_snapshot_resync'
  | 'atomic_batch_rollback'
  | 'drop_invalid_event'
  | 'preserve_healthy_siblings';

export interface ReconcilerDiagnostic {
  readonly errorCode: ReconcilerErrorCode;
  readonly category: ReconcilerDiagnosticCategory;
  readonly severity: ReconcilerDiagnosticSeverity;
  readonly recoveryAction: ReconcilerRecoveryAction;
  readonly message: string;
  readonly sessionId: string;
  readonly messageId: string;
  readonly scopedNodeId?: string;
  readonly compilerNodeId?: string;
  readonly programRevision?: number;
  readonly runtimeRevision?: number;
  readonly sourceSpan?: SourceSpan;
}

const SENSITIVE_PATTERNS: readonly RegExp[] = [
  /(?:Bearer|Basic)\s+[A-Za-z0-9._~+/-]+=*/gi,
  /sk-[A-Za-z0-9]{16,}/g,
  /(?:api[_-]?key|token|secret|password|cookie)\s*[:=]\s*[^\s,;'"`]+/gi,
  /[A-Za-z]:\\[^\s'"`]+/g,
  /\/(?:home|Users|var|etc|tmp)\/[^\s'"`]+/g,
];

export function redactReconcilerDiagnosticMessage(raw: string, maxLen = 360): string {
  let clean = raw;
  for (const re of SENSITIVE_PATTERNS) {
    clean = clean.replace(re, '[REDACTED]');
  }
  if (clean.length > maxLen) {
    clean = `${clean.slice(0, maxLen)}...`;
  }
  return clean;
}

export function createReconcilerDiagnostic(params: {
  readonly errorCode: ReconcilerErrorCode;
  readonly category: ReconcilerDiagnosticCategory;
  readonly severity: ReconcilerDiagnosticSeverity;
  readonly recoveryAction: ReconcilerRecoveryAction;
  readonly rawMessage: string;
  readonly sessionId: string;
  readonly messageId: string;
  readonly scopedNodeId?: string;
  readonly compilerNodeId?: string;
  readonly programRevision?: number;
  readonly runtimeRevision?: number;
  readonly sourceSpan?: SourceSpan;
}): ReconcilerDiagnostic {
  return Object.freeze({
    errorCode: params.errorCode,
    category: params.category,
    severity: params.severity,
    recoveryAction: params.recoveryAction,
    message: redactReconcilerDiagnosticMessage(params.rawMessage),
    sessionId: params.sessionId,
    messageId: params.messageId,
    ...(params.scopedNodeId !== undefined ? { scopedNodeId: params.scopedNodeId } : {}),
    ...(params.compilerNodeId !== undefined ? { compilerNodeId: params.compilerNodeId } : {}),
    ...(params.programRevision !== undefined ? { programRevision: params.programRevision } : {}),
    ...(params.runtimeRevision !== undefined ? { runtimeRevision: params.runtimeRevision } : {}),
    ...(params.sourceSpan !== undefined ? { sourceSpan: params.sourceSpan } : {}),
  });
}
