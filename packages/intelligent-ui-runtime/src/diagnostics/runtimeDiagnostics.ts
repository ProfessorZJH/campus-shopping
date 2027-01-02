/**
 * Phase 03 Structured Runtime Diagnostics, SourceMapping Resolution & Sensitive Info Redaction.
 *
 * Strictly distinguishes all 12 mandatory runtime error categories, maps back to Phase 02
 * `SourceMapping` (`sourceSpan` & `openingTagSpan`), records optional fields ONLY when applicable,
 * and scrubs internal stack frames, host file paths, credentials, and raw private data.
 */

import type { SourceMapping, SourceSpan } from '@campus-shopping/intelligent-ui-compiler';

export type RuntimeErrorCategory =
  | 'ABI_INCOMPATIBLE'
  | 'FRAGMENT_CONFLICT'
  | 'DEPENDENCY_NOT_READY'
  | 'PROGRAM_EXECUTION_ERROR'
  | 'DYNAMIC_PROP_INVALID'
  | 'READONLY_BARRIER_VIOLATION'
  | 'EVENT_TRANSACTION_FAILURE'
  | 'CPU_TIMEOUT'
  | 'MEMORY_LIMIT_EXCEEDED'
  | 'STACK_LIMIT_EXCEEDED'
  | 'RESOURCE_INVALID'
  | 'WORKER_LIFECYCLE_ERROR'
  | 'BOUNDARY_VALIDATION_ERROR';

export type RuntimeErrorCode =
  | 'IUI-RT-ABI-001'
  | 'IUI-RT-FRAG-002'
  | 'IUI-RT-DEP-003'
  | 'IUI-RT-EXEC-004'
  | 'IUI-RT-VAL-005'
  | 'IUI-RT-BARRIER-006'
  | 'IUI-RT-TX-007'
  | 'IUI-RT-CPU-008'
  | 'IUI-RT-MEM-009'
  | 'IUI-RT-STACK-010'
  | 'IUI-RT-RES-011'
  | 'IUI-RT-WORKER-012'
  | 'IUI-RT-BOUNDARY-013';

export type RuntimeRecoverability =
  | 'recoverable_local'
  | 'recoverable_transaction_rollback'
  | 'recoverable_vm_rebuild'
  | 'recoverable_worker_restart'
  | 'non_recoverable_protocol';

export type RuntimeRecoveryAction =
  | 'reject_manifest_or_patch'
  | 'defer_until_dependencies_ready'
  | 'isolate_fragment'
  | 'isolate_expression_unit'
  | 'isolate_prop_or_subtree'
  | 'rollback_event_transaction'
  | 'rebuild_vm_from_checkpoint'
  | 'restart_worker_from_checkpoint'
  | 'drop_stale_or_invalid_resource'
  | 'reject_revoked_event';

export interface RuntimeDiagnostic {
  readonly errorCode: RuntimeErrorCode;
  readonly category: RuntimeErrorCategory;
  readonly recoverability: RuntimeRecoverability;
  readonly recoveryAction: RuntimeRecoveryAction;
  readonly message: string;
  readonly sessionId?: string;
  readonly messageId?: string;
  readonly blockId?: string;
  readonly fragmentId?: string;
  readonly nodeId?: string;
  readonly stateDeclarationId?: string;
  readonly eventId?: string;
  readonly resourceId?: string;
  readonly programRevision?: number;
  readonly sourceSpan?: SourceSpan;
  readonly openingTagSpan?: SourceSpan;
  /** Duration in milliseconds associated with execution or recovery when applicable. */
  readonly duration?: number;
}

export interface BuildRuntimeDiagnosticInput {
  readonly errorCode: RuntimeErrorCode;
  readonly category: RuntimeErrorCategory;
  readonly recoverability: RuntimeRecoverability;
  readonly recoveryAction: RuntimeRecoveryAction;
  readonly rawMessage: string;
  readonly sessionId?: string | null;
  readonly messageId?: string | null;
  readonly blockId?: string | null;
  readonly fragmentId?: string | null;
  readonly nodeId?: string | null;
  readonly stateDeclarationId?: string | null;
  readonly eventId?: string | null;
  readonly resourceId?: string | null;
  readonly programRevision?: number | null;
  readonly sourceSpan?: SourceSpan | null;
  readonly openingTagSpan?: SourceSpan | null;
  readonly duration?: number | null;
}

/**
 * Scrubs internal V8/QuickJS stack traces, host filesystem paths, URLs with credentials,
 * bearer tokens, cookies, and secret key-value pairs before exposing diagnostic messages.
 */
export function redactRuntimeDiagnosticMessage(raw: string): string {
  if (!raw) return 'Runtime execution error';
  // Keep only the headline message before multi-line internal stack frames (`\n    at ...`)
  const firstFrameIdx = raw.search(/\r?\n\s+at\s+/);
  let text = firstFrameIdx >= 0 ? raw.slice(0, firstFrameIdx) : raw;

  // Strip Windows drive paths, file:// URIs, and Unix host user/system directories
  text = text.replace(/file:\/\/\/[^\s"')\]]+/gi, '[REDACTED_PATH]');
  text = text.replace(/\b[A-Za-z]:[\\/][^\s"')\]]+/g, '[REDACTED_PATH]');
  text = text.replace(/\/(?:Users|home|root|var|tmp|etc|opt|mnt)\/[^\s"')\]]+/g, '[REDACTED_PATH]');

  // Strip Authorization / Bearer / Cookie / secret / token / password values
  text = text.replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED_TOKEN]');
  text = text.replace(/\bCookie\s*:\s*[^\r\n;]+/gi, 'Cookie: [REDACTED_COOKIE]');
  text = text.replace(
    /\b(authorization|api[_-]?key|access[_-]?token|refresh[_-]?token|secret|password|passwd|session[_-]?id)\s*([:=])\s*([^\s,;'"}\]]+)/gi,
    '$1$2[REDACTED_CREDENTIAL]',
  );
  // Strip raw 11-digit phone numbers or email-like PII if accidentally thrown by model code
  text = text.replace(/\b1[3-9]\d{9}\b/g, '[REDACTED_PHONE]');
  text = text.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[REDACTED_EMAIL]');

  text = text.replace(/\s+/g, ' ').trim();
  if (text.length > 360) {
    text = `${text.slice(0, 357)}...`;
  }
  return text || 'Runtime execution error';
}

/**
 * Builds an immutable `RuntimeDiagnostic` containing ONLY applicable fields (zero `null` or `undefined` noise).
 */
export function createRuntimeDiagnostic(input: BuildRuntimeDiagnosticInput): RuntimeDiagnostic {
  const out: Record<string, unknown> = {
    errorCode: input.errorCode,
    category: input.category,
    recoverability: input.recoverability,
    recoveryAction: input.recoveryAction,
    message: redactRuntimeDiagnosticMessage(input.rawMessage),
  };

  if (typeof input.sessionId === 'string' && input.sessionId.length > 0) {
    out.sessionId = input.sessionId;
  }
  if (typeof input.messageId === 'string' && input.messageId.length > 0) {
    out.messageId = input.messageId;
  }
  if (typeof input.blockId === 'string' && input.blockId.length > 0) {
    out.blockId = input.blockId;
  }
  if (typeof input.fragmentId === 'string' && input.fragmentId.length > 0) {
    out.fragmentId = input.fragmentId;
  }
  if (typeof input.nodeId === 'string' && input.nodeId.length > 0) {
    out.nodeId = input.nodeId;
  }
  if (typeof input.stateDeclarationId === 'string' && input.stateDeclarationId.length > 0) {
    out.stateDeclarationId = input.stateDeclarationId;
  }
  if (typeof input.eventId === 'string' && input.eventId.length > 0) {
    out.eventId = input.eventId;
  }
  if (typeof input.resourceId === 'string' && input.resourceId.length > 0) {
    out.resourceId = input.resourceId;
  }
  if (typeof input.programRevision === 'number' && Number.isFinite(input.programRevision)) {
    out.programRevision = input.programRevision;
  }
  if (input.sourceSpan) {
    out.sourceSpan = { ...input.sourceSpan };
  }
  if (input.openingTagSpan) {
    out.openingTagSpan = { ...input.openingTagSpan };
  }
  if (typeof input.duration === 'number' && Number.isFinite(input.duration) && input.duration >= 0) {
    out.duration = Number(input.duration.toFixed(4));
  }

  return Object.freeze(out as unknown as RuntimeDiagnostic);
}

/**
 * Lookup table indexing Phase 02 `SourceMapping` entries by `(targetKind, targetId)` while
 * preserving `openingTagSpan` across `CONFIRM_CLOSE` span updates (`P02-R2-03` / `R3`).
 */
export class SourceMappingIndex {
  private readonly byKey = new Map<string, SourceMapping>();

  upsert(mapping: SourceMapping): void {
    const key = `${mapping.targetKind}::${mapping.targetId}`;
    const prev = this.byKey.get(key);
    if (mapping.openingTagSpan === undefined && prev?.openingTagSpan !== undefined) {
      this.byKey.set(
        key,
        Object.freeze({
          targetId: mapping.targetId,
          targetKind: mapping.targetKind,
          sourceSpan: { ...mapping.sourceSpan },
          openingTagSpan: { ...prev.openingTagSpan },
        }),
      );
    } else {
      this.byKey.set(
        key,
        Object.freeze({
          targetId: mapping.targetId,
          targetKind: mapping.targetKind,
          sourceSpan: { ...mapping.sourceSpan },
          ...(mapping.openingTagSpan ? { openingTagSpan: { ...mapping.openingTagSpan } } : {}),
        }),
      );
    }
  }

  remove(targetKind: SourceMapping['targetKind'], targetId: string): void {
    this.byKey.delete(`${targetKind}::${targetId}`);
  }

  resolve(
    targetKind: SourceMapping['targetKind'],
    targetId: string | null | undefined,
  ): SourceMapping | undefined {
    if (!targetId) return undefined;
    return this.byKey.get(`${targetKind}::${targetId}`);
  }

  exportAll(): SourceMapping[] {
    return Array.from(this.byKey.values());
  }

  loadAll(mappings: readonly SourceMapping[]): void {
    this.byKey.clear();
    for (const m of mappings) {
      this.upsert(m);
    }
  }
}
