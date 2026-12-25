/**
 * Structured source-location-mapped diagnostics for the Phase 02 server-side
 * incremental compiler.
 *
 * Explicitly separates:
 * - `recoverable: true`  (temporarily incomplete streaming input: unclosed JSX/JS/fence/attr/string)
 * - `recoverable: false` (definitive illegal/invalid input: security violation, syntax error, resource cap)
 *
 * NOTE (Attribution): Diagnostic schema and codes are our engineering design,
 * NOT claimed to be OpenAI internal compiler formats.
 */

import type { CompileWarning } from '../protocol/index.ts';

export type DiagnosticSeverity = 'info' | 'warning' | 'error';
export type DiagnosticPhase = 'lex' | 'parse' | 'security' | 'compile' | 'session';

export type DiagnosticCode =
  | 'INCOMPLETE_JS_BLOCK'
  | 'INCOMPLETE_JSX_TAG'
  | 'INCOMPLETE_JSX_ATTRIBUTE'
  | 'INCOMPLETE_STRING_OR_TEMPLATE'
  | 'INCOMPLETE_CODE_FENCE'
  | 'INCOMPLETE_EXPRESSION'
  | 'AUTO_CLOSED_JSX'
  | 'UTF8_STREAM_PENDING'
  | 'UNKNOWN_COMPONENT_DOWNGRADED'
  | 'SPREAD_ATTR_IGNORED'
  | 'DISALLOWED_EVENT_IGNORED'
  | 'MARKDOWN_FALLBACK'
  | 'JSX_PARSE_ERROR'
  | 'JS_SYNTAX_ERROR'
  | 'JS_INCOMPLETE_DEFERRED'
  | 'COMPILER_SECURITY_REJECT'
  | 'MAX_DEPTH_EXCEEDED'
  | 'MAX_BLOCKS_EXCEEDED'
  | 'OVERSIZED_MESSAGE'
  | 'COMPILE_TIMEOUT'
  | 'SESSION_CANCELLED';

export interface SourceLocation {
  /** 0-based UTF-16 code unit offset within full source */
  readonly offset: number;
  /** 1-based line number */
  readonly line: number;
  /** 1-based column number */
  readonly column: number;
}

export interface CompilerDiagnostic {
  readonly code: DiagnosticCode | string;
  readonly severity: DiagnosticSeverity;
  readonly phase: DiagnosticPhase;
  readonly message: string;
  readonly recoverable: boolean;
  readonly blockId?: string;
  readonly start?: SourceLocation;
  readonly end?: SourceLocation;
}

/**
 * Computes 1-based (line, column) for a 0-based offset within `source`.
 * Keeps a bounded scan only over the relevant prefix when reporting diagnostics.
 */
export function offsetToLocation(source: string, offset: number): SourceLocation {
  const clamped = Math.max(0, Math.min(offset, source.length));
  let line = 1;
  let lastNl = -1;
  for (let i = 0; i < clamped; i++) {
    if (source.charCodeAt(i) === 10) {
      line += 1;
      lastNl = i;
    }
  }
  return {
    offset: clamped,
    line,
    column: clamped - lastNl,
  };
}

export function makeDiagnostic(input: {
  code: DiagnosticCode | string;
  severity: DiagnosticSeverity;
  phase: DiagnosticPhase;
  message: string;
  recoverable: boolean;
  blockId?: string;
  source?: string;
  startOffset?: number;
  endOffset?: number;
}): CompilerDiagnostic {
  const start =
    input.source !== undefined && input.startOffset !== undefined
      ? offsetToLocation(input.source, input.startOffset)
      : undefined;
  const end =
    input.source !== undefined && input.endOffset !== undefined
      ? offsetToLocation(input.source, input.endOffset)
      : undefined;
  return {
    code: input.code,
    severity: input.severity,
    phase: input.phase,
    message: input.message,
    recoverable: input.recoverable,
    ...(input.blockId ? { blockId: input.blockId } : {}),
    ...(start ? { start } : {}),
    ...(end ? { end } : {}),
  };
}

export function diagnosticsToWarnings(diagnostics: readonly CompilerDiagnostic[]): CompileWarning[] {
  return diagnostics
    .filter((d) => d.severity !== 'info')
    .map((d) => ({
      code: d.code,
      message: d.start ? `${d.message} (at ${d.start.line}:${d.start.column})` : d.message,
      ...(d.blockId ? { blockId: d.blockId } : {}),
    }));
}
