/**
 * Phase 05 Formal Generation Session Lifecycle & Streaming Transport Protocol.
 *
 * Strictly separates all 7 identity/version dimensions (NEVER conflated):
 * 1. `generationSessionId` — server-side LLM generation session ID
 * 2. `identity` (`StateIdentity`) — 5-field message isolation tuple
 * 3. `sourceRevision` — cumulative raw model source revision
 * 4. `programVersion` — compiled `ProgramUpdate` version
 * 5. `renderSequence` — QuickJS / `HostReconciler` monotonic render counter
 * 6. `eventSequence` — user interaction event counter
 * 7. `transportSeq` — SSE frame sequence number (monotonic, deduped, replayable)
 *
 * NOTE (Attribution): These lifecycle states and SSE event envelopes are our project's
 * engineering design, NOT claimed to be OpenAI internal protocols.
 */

import type { StateIdentity } from '../protocol/index.ts';
import type { BlockDeltaUpdate } from '../compiler/delta.ts';
import type { CompilerDiagnostic } from '../compiler/diagnostics.ts';

export type GenerationSessionStatus =
  | 'CREATED'
  | 'GENERATING'
  | 'STREAMING'
  | 'COMPLETED'
  | 'CANCELLED'
  | 'FAILED';

export const TERMINAL_SESSION_STATUSES: ReadonlySet<GenerationSessionStatus> = new Set([
  'COMPLETED',
  'CANCELLED',
  'FAILED',
]);

export function isTerminalSessionStatus(status: GenerationSessionStatus): boolean {
  return TERMINAL_SESSION_STATUSES.has(status);
}

export type GenerationErrorCode =
  | 'PROVIDER_UNCONFIGURED'
  | 'PROVIDER_TIMEOUT'
  | 'PROVIDER_RATE_LIMITED'
  | 'PROVIDER_AUTH_ERROR'
  | 'PROVIDER_HTTP_ERROR'
  | 'PROVIDER_NETWORK_ERROR'
  | 'PROVIDER_EMPTY_RESPONSE'
  | 'PROVIDER_TRUNCATED'
  | 'PROVIDER_ABORTED'
  | 'STREAM_INCOMPLETE'
  | 'FINAL_SYNTAX_ERROR'
  | 'UNKNOWN_COMPONENT'
  | 'INVALID_PROP'
  | 'COMPILER_SECURITY_REJECT'
  | 'JS_RUNTIME_ERROR'
  | 'NETWORK_DISCONNECT'
  | 'MAX_SESSIONS_EXCEEDED'
  | 'SOURCE_SIZE_EXCEEDED'
  | 'SESSION_NOT_FOUND'
  | 'INTERNAL_ERROR';

export interface TokenUsage {
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly reasoningTokens: number;
  readonly totalTokens: number;
}

export interface ProviderIdentity {
  readonly kind: 'live' | 'mock-test';
  readonly name: 'openai' | 'deepseek' | 'openai-compatible' | 'mock-fault-injector';
  readonly model: string;
  readonly baseUrlRedacted: string;
  readonly degradedReason?: string;
}

export interface GenerationTimings {
  startedAt: number;
  modelFirstTokenMs: number | null;
  firstVisibleTextMs: number | null;
  firstUiComponentMs: number | null;
  firstCompileMs: number | null;
  totalMs: number | null;
}

export interface GenerationMetrics {
  readonly timings: GenerationTimings;
  readonly tokenUsage: TokenUsage;
  readonly sseBytes: number;
  readonly sourceChars: number;
  readonly reasoningChars: number;
  readonly rawTokenChunks: number;
  readonly compileCount: number;
  readonly coalescedChunks: number;
  readonly repairAttempts: number;
  readonly maxRepairAttempts: number;
  readonly reconnects: number;
  readonly backpressurePauses: number;
  readonly slowConsumerDrops: number;
  readonly peakRssMb: number;
}

export interface RepairRecord {
  readonly attempt: number;
  readonly reason: string;
  readonly errorCode: GenerationErrorCode;
  readonly diagnosticsCount: number;
  readonly startedAt: string;
  readonly succeeded?: boolean;
}

export type GenerationSseEventType =
  | 'session'
  | 'state'
  | 'reasoning'
  | 'source_chunk'
  | 'delta'
  | 'resync_snapshot'
  | 'diagnostic'
  | 'repair_attempt'
  | 'usage'
  | 'heartbeat'
  | 'done'
  | 'cancelled'
  | 'error';

export interface GenerationSseEnvelope<TPayload = unknown> {
  readonly transportSeq: number;
  readonly generationSessionId: string;
  readonly identity: StateIdentity;
  readonly sourceRevision: number;
  readonly programVersion: number;
  readonly event: GenerationSseEventType;
  readonly timestamp: number;
  readonly payload: TPayload;
}

export interface GenerationSessionSummary {
  readonly sessionId: string;
  readonly identity: StateIdentity;
  readonly status: GenerationSessionStatus;
  readonly provider: ProviderIdentity;
  readonly sourceRevision: number;
  readonly programVersion: number;
  readonly lastTransportSeq: number;
  readonly oldestReplaySeq: number;
  readonly replayBufferSize: number;
  readonly metrics: GenerationMetrics;
  readonly repairs: readonly RepairRecord[];
  readonly errorCode?: GenerationErrorCode;
  readonly errorMessage?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface GenerationDeltaPayload {
  readonly delta: BlockDeltaUpdate;
  readonly preservedLastValid: boolean;
}

export interface GenerationDiagnosticPayload {
  readonly diagnostics: readonly CompilerDiagnostic[];
  readonly errorCode: GenerationErrorCode;
  readonly preservedLastValid: boolean;
}

export interface GenerationTerminalSnapshot {
  readonly event: 'done' | 'cancelled' | 'error';
  readonly summary: GenerationSessionSummary;
  readonly errorCode?: GenerationErrorCode;
  readonly errorMessage?: string;
}

export interface GenerationResyncSnapshotPayload {
  readonly snapshot: BlockDeltaUpdate | null;
  readonly sourceSoFar: string;
  readonly reasoningSoFar: string;
  readonly status: GenerationSessionStatus;
  readonly tokenUsage: TokenUsage;
  readonly repairs: readonly RepairRecord[];
  readonly diagnostics: readonly CompilerDiagnostic[];
  readonly terminal?: GenerationTerminalSnapshot;
}

export interface GenerationStartRequest {
  readonly identity?: StateIdentity;
  readonly prompt: string;
  readonly history?: ReadonlyArray<{ role: 'user' | 'assistant'; content: string }>;
  /** Explicit provider mode: `'auto'` tries live env config ONLY (never silently falls back to mock!). */
  readonly providerMode?: 'auto' | 'live' | 'mock';
  /** Only honored when `providerMode === 'mock'` for deterministic testing. */
  readonly mockScenario?: string;
  readonly mockFault?:
    | 'none'
    | 'slow'
    | 'burst'
    | 'mid_disconnect'
    | 'duplicate_events'
    | 'missing_delta'
    | 'timeout'
    | 'rate_limit'
    | 'empty'
    | 'truncated'
    | 'bad_syntax_then_repair'
    | 'forbidden_code'
    | 'unknown_component';
  readonly temperature?: number;
  readonly maxTokens?: number;
  readonly coalesceMs?: number;
  readonly maxRepairAttempts?: number;
  readonly timeoutMs?: number;
}

export const GENERATION_LIMITS = Object.freeze({
  maxConcurrentSessions: 16,
  maxReplayEvents: 256,
  maxReplayBytes: 1024 * 1024,
  maxSubscriberPendingBytes: 128 * 1024,
  maxSubscriberPendingEvents: 64,
  maxPendingChunkBytes: 128 * 1024,
  defaultCoalesceMs: 40,
  maxCoalesceMs: 500,
  defaultHeartbeatMs: 5000,
  defaultTimeoutMs: 60_000,
  maxTimeoutMs: 120_000,
  defaultMaxTokens: 2048,
  maxAllowedTokens: 8192,
  defaultMaxRepairAttempts: 1,
  maxAllowedRepairAttempts: 2,
  sessionRetentionMs: 5 * 60 * 1000,
  disconnectGraceMs: 60_000,
  maxHistoryMessages: 12,
  maxPromptChars: 16_000,
});
