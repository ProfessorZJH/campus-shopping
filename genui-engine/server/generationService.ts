/**
 * Phase 05 Generation Session Manager & Formal SSE Transport Service.
 *
 * Manages:
 * - Full lifecycle: CREATED -> GENERATING -> STREAMING -> COMPLETED | CANCELLED | FAILED
 * - Bounded SSE replay buffer (`maxReplayEvents`, `maxReplayBytes`) + `Last-Event-ID` resume
 * - Gap recovery via `resync_snapshot` (never re-calls LLM on reconnect!)
 * - Adaptive coalescing: first visible chunk flushes immediately; bursts coalesce safely
 * - Heartbeats, idle/expiry cleanup, strict concurrency cap, and explicit cancel vs disconnect
 * - Bounded self-repair attempts (never bypasses security rejections, never infinite retry)
 *
 * Security invariant: Server NEVER executes model-authored JS (`executesModelJs: false`).
 */

import http from 'node:http';
import crypto from 'node:crypto';
import {
  createStateIdentity,
  PROTOCOL_LIMITS,
  validateStateIdentity,
  type StateIdentity,
} from '../protocol/index.ts';
import { IncrementalCompilerSession } from '../compiler/index.ts';
import { computeDeltaHash, type BlockDeltaUpdate } from '../compiler/delta.ts';
import type { CompilerDiagnostic } from '../compiler/diagnostics.ts';
import {
  buildGenerationSystemPrompt,
  buildRepairUserPrompt,
  GENERATION_PROMPT_VERSION,
} from '../generation/promptContract.ts';
import {
  GENERATION_LIMITS,
  isTerminalSessionStatus,
  type GenerationErrorCode,
  type GenerationMetrics,
  type GenerationResyncSnapshotPayload,
  type GenerationSessionStatus,
  type GenerationSessionSummary,
  type GenerationSseEnvelope,
  type GenerationSseEventType,
  type GenerationStartRequest,
  type GenerationTerminalSnapshot,
  type ProviderIdentity,
  type RepairRecord,
  type TokenUsage,
} from '../generation/sessionProtocol.ts';
import {
  DeterministicMockStreamProvider,
  OpenAiCompatibleStreamProvider,
  ProviderStreamError,
  resolveLiveProviderConfig,
  type ChatMessage,
  type LlmProviderAdapter,
} from './providers.ts';

interface ReplayItem {
  readonly seq: number;
  readonly bytes: number;
  readonly serialized: string;
}

interface Subscriber {
  readonly id: string;
  readonly res: http.ServerResponse;
  /** Live pending queue (bounded by maxSubscriberPendingEvents / maxSubscriberPendingBytes). */
  pending: ReplayItem[];
  pendingBytes: number;
  /** Live events emitted while this replay subscriber remained blocked waiting for `'drain'`. */
  liveEventsWhileDraining: number;
  liveBytesWhileDraining: number;
  /** Next replay transportSeq to pull from `rec.replay`. `null` = caught up (live mode). */
  replayCursor: number | null;
  /** True when a `resync_snapshot` frame is deferred until the socket is writable. */
  needsResync: boolean;
  resyncIncludeSnapshot: boolean;
  draining: boolean;
  endWhenDrained: boolean;
  closed: boolean;
  onDrain: () => void;
  onClose: () => void;
  onError: () => void;
}

interface SessionRecord {
  readonly id: string;
  readonly identity: StateIdentity;
  readonly provider: LlmProviderAdapter;
  readonly providerIdentity: ProviderIdentity;
  readonly abortController: AbortController;
  readonly compiler: IncrementalCompilerSession;
  readonly subscribers: Map<string, Subscriber>;
  readonly replay: ReplayItem[];
  readonly repairs: RepairRecord[];
  readonly createdAt: string;
  readonly startedAt: number;
  readonly request: GenerationStartRequest;

  status: GenerationSessionStatus;
  updatedAt: string;
  finishedAt: number | null;
  lastTransportSeq: number;
  replayBytes: number;
  sourceRevision: number;
  sourceSoFar: string;
  reasoningSoFar: string;
  lastDiagnostics: CompilerDiagnostic[];
  lastSnapshotDelta: BlockDeltaUpdate | null;
  errorCode?: GenerationErrorCode;
  errorMessage?: string;
  heartbeatTimer: ReturnType<typeof setInterval> | null;
  midDisconnectInjected: boolean;
  missingDeltaInjected: boolean;
  duplicateInjected: boolean;
  providerCalls: number;
  metrics: {
    modelFirstTokenMs: number | null;
    firstVisibleTextMs: number | null;
    firstUiComponentMs: number | null;
    firstCompileMs: number | null;
    totalMs: number | null;
    tokenUsage: TokenUsage;
    sseBytes: number;
    rawTokenChunks: number;
    compileCount: number;
    coalescedChunks: number;
    repairAttempts: number;
    maxRepairAttempts: number;
    reconnects: number;
    backpressurePauses: number;
    slowConsumerDrops: number;
    peakRssMb: number;
  };
}

function nowRssMb(): number {
  return Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2));
}

function classifyDiagnosticsError(diagnostics: readonly CompilerDiagnostic[]): GenerationErrorCode {
  for (const d of diagnostics) {
    if (d.code === 'COMPILER_SECURITY_REJECT' || d.code === 'FORBIDDEN_PROP') return 'COMPILER_SECURITY_REJECT';
  }
  for (const d of diagnostics) {
    if (d.code === 'UNKNOWN_COMPONENT' || d.code === 'UNKNOWN_COMPONENT_DOWNGRADED') return 'UNKNOWN_COMPONENT';
    if (d.code === 'INVALID_PROP_VALUE') return 'INVALID_PROP';
    if (d.severity === 'error') return 'FINAL_SYNTAX_ERROR';
  }
  return 'STREAM_INCOMPLETE';
}

function hasSecurityRejection(diagnostics: readonly CompilerDiagnostic[]): boolean {
  return diagnostics.some(
    (d) => d.code === 'COMPILER_SECURITY_REJECT' || d.code === 'FORBIDDEN_PROP',
  );
}

function hasHardCompileError(diagnostics: readonly CompilerDiagnostic[]): boolean {
  return diagnostics.some((d) => d.severity === 'error');
}

function looksLikeUiComponent(source: string): boolean {
  return /<(?:Stack|Row|Grid|Button|Slider|Input|Select|Checkbox|Metric|Progress|Badge|BarChart|Alert|Heading|Text|box|button|text)\b/.test(source);
}

function sanitizeHistory(
  raw: GenerationStartRequest['history'],
): ChatMessage[] {
  if (!Array.isArray(raw)) return [];
  const out: ChatMessage[] = [];
  for (const item of raw.slice(-GENERATION_LIMITS.maxHistoryMessages)) {
    if (!item || (item.role !== 'user' && item.role !== 'assistant')) continue;
    if (typeof item.content !== 'string' || item.content.length === 0) continue;
    out.push({ role: item.role, content: item.content.slice(0, GENERATION_LIMITS.maxPromptChars) });
  }
  return out;
}

export class GenerationSessionService {
  private readonly sessions = new Map<string, SessionRecord>();
  private readonly sweepTimer: ReturnType<typeof setInterval>;
  private readonly customLiveProvider?: LlmProviderAdapter;
  private readonly customMockProvider?: LlmProviderAdapter;
  private readonly heartbeatMs: number;
  private readonly maxSubscriberPendingBytes: number;
  private readonly maxSubscriberPendingEvents: number;
  private totalCreated = 0;
  private totalDisposed = 0;

  constructor(options?: {
    liveProvider?: LlmProviderAdapter;
    mockProvider?: LlmProviderAdapter;
    heartbeatMs?: number;
    maxSubscriberPendingBytes?: number;
    maxSubscriberPendingEvents?: number;
  }) {
    this.customLiveProvider = options?.liveProvider;
    this.customMockProvider = options?.mockProvider;
    this.heartbeatMs = Math.max(500, options?.heartbeatMs ?? GENERATION_LIMITS.defaultHeartbeatMs);
    this.maxSubscriberPendingBytes = Math.max(
      256,
      options?.maxSubscriberPendingBytes ?? GENERATION_LIMITS.maxSubscriberPendingBytes,
    );
    this.maxSubscriberPendingEvents = Math.max(
      1,
      options?.maxSubscriberPendingEvents ?? GENERATION_LIMITS.maxSubscriberPendingEvents,
    );
    this.sweepTimer = setInterval(() => this.sweepExpiredSessions(), 30_000);
    if (typeof this.sweepTimer.unref === 'function') this.sweepTimer.unref();
  }

  getPublicConfig(): {
    liveConfigured: boolean;
    providerKind: 'live' | 'unconfigured';
    providerName: string;
    model: string | null;
    baseUrlRedacted: string | null;
    promptVersion: string;
    executesModelJs: false;
    limits: typeof GENERATION_LIMITS;
  } {
    if (this.customLiveProvider) {
      return {
        liveConfigured: true,
        providerKind: 'live',
        providerName: this.customLiveProvider.identity.name,
        model: this.customLiveProvider.identity.model,
        baseUrlRedacted: this.customLiveProvider.identity.baseUrlRedacted,
        promptVersion: GENERATION_PROMPT_VERSION,
        executesModelJs: false,
        limits: GENERATION_LIMITS,
      };
    }
    const cfg = resolveLiveProviderConfig();
    if (!cfg) {
      return {
        liveConfigured: false,
        providerKind: 'unconfigured',
        providerName: 'unconfigured',
        model: null,
        baseUrlRedacted: null,
        promptVersion: GENERATION_PROMPT_VERSION,
        executesModelJs: false,
        limits: GENERATION_LIMITS,
      };
    }
    return {
      liveConfigured: true,
      providerKind: 'live',
      providerName: cfg.name,
      model: cfg.model,
      baseUrlRedacted: cfg.baseUrlRedacted,
      promptVersion: GENERATION_PROMPT_VERSION,
      executesModelJs: false,
      limits: GENERATION_LIMITS,
    };
  }

  getStats() {
    let running = 0;
    for (const s of this.sessions.values()) {
      if (!isTerminalSessionStatus(s.status)) running += 1;
    }
    return {
      activeSessions: running,
      retainedSessions: this.sessions.size,
      totalCreated: this.totalCreated,
      totalDisposed: this.totalDisposed,
    };
  }

  private resolveProvider(mode: GenerationStartRequest['providerMode']): LlmProviderAdapter {
    if (mode === 'mock') {
      return this.customMockProvider ?? new DeterministicMockStreamProvider();
    }
    // `auto` and `live` NEVER silently fall back to mock!
    if (this.customLiveProvider) return this.customLiveProvider;
    const cfg = resolveLiveProviderConfig();
    if (!cfg) {
      throw new ProviderStreamError(
        'PROVIDER_UNCONFIGURED',
        'No live LLM API key is configured on the server (set GENUI_LLM_API_KEY, DEEPSEEK_API_KEY, OPENAI_API_KEY, or LLM_API_KEY). Refusing to silently fall back to mock output.',
      );
    }
    return new OpenAiCompatibleStreamProvider(cfg);
  }

  startSession(rawRequest: GenerationStartRequest): GenerationSessionSummary {
    this.sweepExpiredSessions();
    let runningCount = 0;
    for (const s of this.sessions.values()) {
      if (!isTerminalSessionStatus(s.status)) runningCount += 1;
    }
    if (runningCount >= GENERATION_LIMITS.maxConcurrentSessions) {
      throw new ProviderStreamError(
        'MAX_SESSIONS_EXCEEDED',
        `Concurrent generation session cap (${GENERATION_LIMITS.maxConcurrentSessions}) reached.`,
      );
    }
    if (!rawRequest || typeof rawRequest.prompt !== 'string' || rawRequest.prompt.trim().length === 0) {
      throw new ProviderStreamError('INTERNAL_ERROR', 'prompt must be a non-empty string.');
    }
    if (rawRequest.prompt.length > GENERATION_LIMITS.maxPromptChars) {
      throw new ProviderStreamError(
        'SOURCE_SIZE_EXCEEDED',
        `prompt length exceeds ${GENERATION_LIMITS.maxPromptChars} characters.`,
      );
    }

    const identity = rawRequest.identity
      ? (() => {
          const check = validateStateIdentity(rawRequest.identity);
          if (!check.ok) throw new ProviderStreamError('INTERNAL_ERROR', `${check.code}: ${check.reason}`);
          return check.value;
        })()
      : createStateIdentity({
          conversationId: 'genui-chat',
          messageId: `msg-${crypto.randomUUID().slice(0, 8)}`,
          instanceId: 'inst-1',
        });

    const provider = this.resolveProvider(rawRequest.providerMode ?? 'auto');
    const sessionId = crypto.randomUUID();
    const abortController = new AbortController();
    const nowIso = new Date().toISOString();
    const maxRepairAttempts = Math.max(
      0,
      Math.min(
        GENERATION_LIMITS.maxAllowedRepairAttempts,
        Number(rawRequest.maxRepairAttempts ?? GENERATION_LIMITS.defaultMaxRepairAttempts),
      ),
    );

    const record: SessionRecord = {
      id: sessionId,
      identity,
      provider,
      providerIdentity: provider.identity,
      abortController,
      compiler: new IncrementalCompilerSession(identity, { signal: abortController.signal }),
      subscribers: new Map(),
      replay: [],
      repairs: [],
      createdAt: nowIso,
      updatedAt: nowIso,
      startedAt: Date.now(),
      finishedAt: null,
      request: rawRequest,
      status: 'CREATED',
      lastTransportSeq: 0,
      replayBytes: 0,
      sourceRevision: 0,
      sourceSoFar: '',
      reasoningSoFar: '',
      lastDiagnostics: [],
      lastSnapshotDelta: null,
      heartbeatTimer: null,
      midDisconnectInjected: false,
      missingDeltaInjected: false,
      duplicateInjected: false,
      providerCalls: 0,
      metrics: {
        modelFirstTokenMs: null,
        firstVisibleTextMs: null,
        firstUiComponentMs: null,
        firstCompileMs: null,
        totalMs: null,
        tokenUsage: { promptTokens: 0, completionTokens: 0, reasoningTokens: 0, totalTokens: 0 },
        sseBytes: 0,
        rawTokenChunks: 0,
        compileCount: 0,
        coalescedChunks: 0,
        repairAttempts: 0,
        maxRepairAttempts,
        reconnects: 0,
        backpressurePauses: 0,
        slowConsumerDrops: 0,
        peakRssMb: nowRssMb(),
      },
    };

    this.sessions.set(sessionId, record);
    this.totalCreated += 1;

    record.heartbeatTimer = setInterval(() => {
      if (isTerminalSessionStatus(record.status)) {
        if (record.heartbeatTimer) {
          clearInterval(record.heartbeatTimer);
          record.heartbeatTimer = null;
        }
        return;
      }
      if (record.subscribers.size > 0) {
        this.emitEvent(record, 'heartbeat', { status: record.status, ts: Date.now() }, { recordInReplay: false });
      }
    }, this.heartbeatMs);
    if (typeof record.heartbeatTimer.unref === 'function') record.heartbeatTimer.unref();

    // Launch generation asynchronously so caller receives sessionId immediately
    void this.runSessionLoop(record);
    return this.toSummary(record);
  }

  getSummary(sessionId: string): GenerationSessionSummary | null {
    const rec = this.sessions.get(sessionId);
    return rec ? this.toSummary(rec) : null;
  }

  getSessionDebug(sessionId: string): {
    summary: GenerationSessionSummary;
    rawSource: string;
    reasoning: string;
    diagnostics: readonly CompilerDiagnostic[];
    providerCalls: number;
  } | null {
    const rec = this.sessions.get(sessionId);
    if (!rec) return null;
    return {
      summary: this.toSummary(rec),
      rawSource: rec.sourceSoFar,
      reasoning: rec.reasoningSoFar,
      diagnostics: rec.lastDiagnostics,
      providerCalls: rec.providerCalls,
    };
  }

  cancelSession(sessionId: string): GenerationSessionSummary | null {
    const rec = this.sessions.get(sessionId);
    if (!rec) return null;
    if (!isTerminalSessionStatus(rec.status)) {
      rec.compiler.cancel();
      rec.abortController.abort();
      this.transitionTerminal(rec, 'CANCELLED', 'PROVIDER_ABORTED', 'Cancelled by user.');
    }
    return this.toSummary(rec);
  }

  private detachSubscriber(rec: SessionRecord, sub: Subscriber, mode: 'none' | 'end' | 'destroy'): void {
    if (sub.closed) return;
    sub.closed = true;
    sub.pending = [];
    sub.pendingBytes = 0;
    sub.liveEventsWhileDraining = 0;
    sub.liveBytesWhileDraining = 0;
    sub.replayCursor = null;
    sub.needsResync = false;
    sub.resyncIncludeSnapshot = false;
    sub.draining = false;
    sub.endWhenDrained = false;
    sub.res.removeListener('drain', sub.onDrain);
    sub.res.removeListener('close', sub.onClose);
    sub.res.removeListener('error', sub.onError);
    rec.subscribers.delete(sub.id);
    if (mode === 'destroy') {
      if (!sub.res.destroyed) sub.res.destroy();
    } else if (mode === 'end') {
      if (!sub.res.writableEnded && !sub.res.destroyed) sub.res.end();
    }
  }

  private findReplayItemAtOrAfter(rec: SessionRecord, minSeq: number): ReplayItem | null {
    const replay = rec.replay;
    let lo = 0;
    let hi = replay.length - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (replay[mid].seq >= minSeq) {
        found = mid;
        hi = mid - 1;
      } else {
        lo = mid + 1;
      }
    }
    return found === -1 ? null : replay[found];
  }

  private buildResyncSnapshotItem(rec: SessionRecord, includeSnapshot: boolean): ReplayItem {
    const snap = includeSnapshot ? (rec.lastSnapshotDelta ?? rec.compiler.createSnapshotDelta()) : null;
    const terminal = isTerminalSessionStatus(rec.status) ? this.buildTerminalSnapshot(rec) : undefined;
    const payload: GenerationResyncSnapshotPayload = {
      snapshot: snap,
      sourceSoFar: rec.sourceSoFar,
      reasoningSoFar: rec.reasoningSoFar,
      status: rec.status,
      tokenUsage: { ...rec.metrics.tokenUsage },
      repairs: [...rec.repairs],
      diagnostics: [...rec.lastDiagnostics],
      ...(terminal ? { terminal } : {}),
    };
    const resyncEnv: GenerationSseEnvelope<GenerationResyncSnapshotPayload> = {
      transportSeq: rec.lastTransportSeq,
      generationSessionId: rec.id,
      identity: rec.identity,
      sourceRevision: rec.sourceRevision,
      programVersion: rec.lastSnapshotDelta?.programVersion ?? rec.compiler.metrics.programVersion,
      event: 'resync_snapshot',
      timestamp: Date.now(),
      payload,
    };
    const serialized = `id: ${resyncEnv.transportSeq}\nevent: resync_snapshot\ndata: ${JSON.stringify(resyncEnv)}\n\n`;
    return {
      seq: resyncEnv.transportSeq,
      bytes: Buffer.byteLength(serialized, 'utf8'),
      serialized,
    };
  }

  private writeImmediate(rec: SessionRecord, sub: Subscriber, item: ReplayItem): boolean {
    if (sub.closed) return false;
    if (sub.res.writableEnded || sub.res.destroyed) {
      this.detachSubscriber(rec, sub, 'none');
      return false;
    }
    let ok = true;
    try {
      ok = sub.res.write(item.serialized);
      rec.metrics.sseBytes += item.bytes;
    } catch {
      this.detachSubscriber(rec, sub, 'none');
      return false;
    }
    if (!ok) {
      sub.draining = true;
      rec.metrics.backpressurePauses += 1;
      return false;
    }
    return true;
  }

  private pumpSubscriber(rec: SessionRecord, sub: Subscriber): void {
    while (!sub.closed && !sub.draining) {
      if (sub.res.writableEnded || sub.res.destroyed) {
        this.detachSubscriber(rec, sub, 'none');
        return;
      }

      if (sub.needsResync) {
        const includeSnap = sub.resyncIncludeSnapshot;
        sub.pending = [];
        sub.pendingBytes = 0;
        sub.replayCursor = null;
        sub.needsResync = false;
        sub.resyncIncludeSnapshot = false;
        const resyncItem = this.buildResyncSnapshotItem(rec, includeSnap);
        if (!this.writeImmediate(rec, sub, resyncItem)) return;
        continue;
      }

      if (sub.replayCursor !== null) {
        const oldestSeq = rec.replay.length > 0 ? rec.replay[0].seq : rec.lastTransportSeq + 1;
        // If replay buffer evicted past our cursor while draining, seamlessly upgrade to snapshot recovery.
        if (rec.lastTransportSeq > 0 && sub.replayCursor < oldestSeq) {
          sub.needsResync = true;
          sub.resyncIncludeSnapshot = true;
          continue;
        }
        const nextItem = this.findReplayItemAtOrAfter(rec, sub.replayCursor);
        if (nextItem) {
          sub.replayCursor = nextItem.seq + 1;
          if (!this.writeImmediate(rec, sub, nextItem)) return;
          continue;
        }
        // Caught up to live head of `rec.replay`.
        sub.replayCursor = null;
      }

      if (sub.pending.length > 0) {
        const next = sub.pending.shift()!;
        sub.pendingBytes -= next.bytes;
        if (!this.writeImmediate(rec, sub, next)) return;
        continue;
      }

      if (sub.endWhenDrained && !sub.closed) {
        this.detachSubscriber(rec, sub, 'end');
      }
      return;
    }
  }

  private flushSubscriberDrain(rec: SessionRecord, sub: Subscriber): void {
    if (sub.closed) return;
    sub.draining = false;
    sub.liveEventsWhileDraining = 0;
    sub.liveBytesWhileDraining = 0;
    this.pumpSubscriber(rec, sub);
  }

  private writeToSubscriber(rec: SessionRecord, sub: Subscriber, item: ReplayItem): boolean {
    if (sub.closed) return false;
    if (sub.res.writableEnded || sub.res.destroyed) {
      this.detachSubscriber(rec, sub, 'none');
      return false;
    }
    if (sub.draining) {
      if (
        sub.pending.length + 1 > this.maxSubscriberPendingEvents ||
        sub.pendingBytes + item.bytes > this.maxSubscriberPendingBytes
      ) {
        rec.metrics.slowConsumerDrops += 1;
        this.detachSubscriber(rec, sub, 'destroy');
        return false;
      }
      sub.pending.push(item);
      sub.pendingBytes += item.bytes;
      return true;
    }
    return this.writeImmediate(rec, sub, item);
  }

  private buildTerminalSnapshot(rec: SessionRecord): GenerationTerminalSnapshot {
    const summary = this.toSummary(rec);
    if (rec.status === 'COMPLETED') {
      return { event: 'done', summary };
    }
    if (rec.status === 'CANCELLED') {
      return { event: 'cancelled', summary };
    }
    return {
      event: 'error',
      summary,
      errorCode: rec.errorCode ?? 'INTERNAL_ERROR',
      errorMessage: rec.errorMessage ?? 'Generation failed.',
    };
  }

  attachSubscriber(
    sessionId: string,
    res: http.ServerResponse,
    afterSeq = 0,
    options?: { forceSnapshot?: boolean; origin?: string },
  ): boolean {
    const rec = this.sessions.get(sessionId);
    if (!rec) return false;

    const subId = crypto.randomUUID();
    const sseHeaders: Record<string, string> = {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    };
    if (options?.origin && /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(options.origin)) {
      sseHeaders['Access-Control-Allow-Origin'] = options.origin;
      sseHeaders['Access-Control-Allow-Headers'] = 'Content-Type, X-Service-Key, Last-Event-ID';
      sseHeaders['Vary'] = 'Origin';
    }
    res.writeHead(200, sseHeaders);

    if (afterSeq > 0) {
      rec.metrics.reconnects += 1;
    }

    const forceSnapshot = Boolean(options?.forceSnapshot);
    const oldestSeq = rec.replay.length > 0 ? rec.replay[0].seq : rec.lastTransportSeq + 1;
    const missedReplayFloor = rec.lastTransportSeq > 0 && afterSeq < oldestSeq - 1;
    const alreadyPastTerminal = isTerminalSessionStatus(rec.status) && afterSeq >= rec.lastTransportSeq;
    const needsResync = forceSnapshot || missedReplayFloor || alreadyPastTerminal;
    const resyncIncludeSnapshot = forceSnapshot || missedReplayFloor;
    const hasReplayToRead = !needsResync && this.findReplayItemAtOrAfter(rec, afterSeq + 1) !== null;

    const sub: Subscriber = {
      id: subId,
      res,
      pending: [],
      pendingBytes: 0,
      liveEventsWhileDraining: 0,
      liveBytesWhileDraining: 0,
      replayCursor: hasReplayToRead ? afterSeq + 1 : null,
      needsResync,
      resyncIncludeSnapshot,
      draining: false,
      endWhenDrained: isTerminalSessionStatus(rec.status),
      closed: false,
      onDrain: () => this.flushSubscriberDrain(rec, sub),
      onClose: () => this.detachSubscriber(rec, sub, 'none'),
      onError: () => this.detachSubscriber(rec, sub, 'none'),
    };
    rec.subscribers.set(subId, sub);
    // IMPORTANT: Temporary HTTP disconnect MUST NOT cancel the LLM generation!
    res.on('drain', sub.onDrain);
    res.on('close', sub.onClose);
    res.on('error', sub.onError);

    // Always emit current session metadata first (unnumbered control frame or id=0)
    const sessionMeta = `event: session\ndata: ${JSON.stringify({
      generationSessionId: rec.id,
      identity: rec.identity,
      status: rec.status,
      provider: rec.providerIdentity,
      lastTransportSeq: rec.lastTransportSeq,
      resumedFromSeq: afterSeq,
      executesModelJs: false,
    })}\n\n`;
    const metaItem: ReplayItem = {
      seq: 0,
      bytes: Buffer.byteLength(sessionMeta, 'utf8'),
      serialized: sessionMeta,
    };
    if (this.writeImmediate(rec, sub, metaItem)) {
      this.pumpSubscriber(rec, sub);
    }

    return true;
  }

  private emitEvent(
    rec: SessionRecord,
    event: GenerationSseEventType,
    payload: unknown,
    options?: {
      recordInReplay?: boolean;
      skipBroadcast?: boolean;
      duplicateSeq?: number;
      endSubscribers?: boolean;
    },
  ): GenerationSseEnvelope {
    const seq = options?.duplicateSeq ?? (options?.recordInReplay === false ? rec.lastTransportSeq : ++rec.lastTransportSeq);
    const envelope: GenerationSseEnvelope = {
      transportSeq: seq,
      generationSessionId: rec.id,
      identity: rec.identity,
      sourceRevision: rec.sourceRevision,
      programVersion: rec.lastSnapshotDelta?.programVersion ?? rec.compiler.metrics.programVersion,
      event,
      timestamp: Date.now(),
      payload,
    };
    const serialized = `id: ${seq}\nevent: ${event}\ndata: ${JSON.stringify(envelope)}\n\n`;
    const bytes = Buffer.byteLength(serialized, 'utf8');
    const item: ReplayItem = { seq, bytes, serialized };

    if (options?.recordInReplay !== false && options?.duplicateSeq === undefined) {
      rec.replay.push(item);
      rec.replayBytes += bytes;
      while (
        rec.replay.length > GENERATION_LIMITS.maxReplayEvents ||
        rec.replayBytes > GENERATION_LIMITS.maxReplayBytes
      ) {
        const evicted = rec.replay.shift();
        if (evicted) rec.replayBytes -= evicted.bytes;
      }
    }

    if (!options?.skipBroadcast) {
      for (const sub of Array.from(rec.subscribers.values())) {
        if (sub.closed) continue;
        // Subscribers catching up via pull-based replay or pending resync MUST NOT
        // receive duplicate/out-of-order live pushes; they will pull from `rec.replay`
        // (or emit a fresh `resync_snapshot`) once `'drain'` fires.
        if (sub.needsResync || sub.replayCursor !== null) {
          if (options?.endSubscribers) sub.endWhenDrained = true;
          // Guard against a stalled replay subscriber that never drains while new live events keep arriving.
          if (sub.draining && options?.recordInReplay !== false && options?.duplicateSeq === undefined) {
            sub.liveEventsWhileDraining += 1;
            sub.liveBytesWhileDraining += item.bytes;
            if (
              sub.liveEventsWhileDraining > this.maxSubscriberPendingEvents ||
              sub.liveBytesWhileDraining > this.maxSubscriberPendingBytes
            ) {
              rec.metrics.slowConsumerDrops += 1;
              this.detachSubscriber(rec, sub, 'destroy');
            }
          }
          continue;
        }
        this.writeToSubscriber(rec, sub, item);
        if (options?.endSubscribers && !sub.closed) {
          if (sub.draining || sub.pending.length > 0) {
            sub.endWhenDrained = true;
          } else {
            this.detachSubscriber(rec, sub, 'end');
          }
        }
      }
    }

    const rss = nowRssMb();
    if (rss > rec.metrics.peakRssMb) rec.metrics.peakRssMb = rss;
    rec.updatedAt = new Date().toISOString();
    return envelope;
  }

  private setStatus(rec: SessionRecord, next: GenerationSessionStatus): void {
    if (isTerminalSessionStatus(rec.status)) return;
    rec.status = next;
    this.emitEvent(rec, 'state', { status: next });
  }

  private transitionTerminal(
    rec: SessionRecord,
    finalStatus: 'COMPLETED' | 'CANCELLED' | 'FAILED',
    errorCode?: GenerationErrorCode,
    errorMessage?: string,
  ): void {
    if (isTerminalSessionStatus(rec.status)) return;
    rec.status = finalStatus;
    rec.finishedAt = Date.now();
    rec.metrics.totalMs = rec.finishedAt - rec.startedAt;
    if (errorCode) rec.errorCode = errorCode;
    if (errorMessage) rec.errorMessage = errorMessage;
    if (rec.heartbeatTimer) {
      clearInterval(rec.heartbeatTimer);
      rec.heartbeatTimer = null;
    }

    if (finalStatus === 'COMPLETED') {
      this.emitEvent(rec, 'done', { summary: this.toSummary(rec) }, { endSubscribers: true });
    } else if (finalStatus === 'CANCELLED') {
      this.emitEvent(rec, 'cancelled', { summary: this.toSummary(rec) }, { endSubscribers: true });
    } else {
      this.emitEvent(
        rec,
        'error',
        {
          errorCode: errorCode ?? 'INTERNAL_ERROR',
          message: errorMessage ?? 'Generation failed.',
          summary: this.toSummary(rec),
        },
        { endSubscribers: true },
      );
    }
  }

  private async runSessionLoop(rec: SessionRecord): Promise<void> {
    const req = rec.request;
    const timeoutMs = Math.max(
      200,
      Math.min(GENERATION_LIMITS.maxTimeoutMs, Number(req.timeoutMs ?? GENERATION_LIMITS.defaultTimeoutMs)),
    );
    const maxTokens = Math.max(
      64,
      Math.min(GENERATION_LIMITS.maxAllowedTokens, Number(req.maxTokens ?? GENERATION_LIMITS.defaultMaxTokens)),
    );
    const coalesceMs = Math.max(
      0,
      Math.min(GENERATION_LIMITS.maxCoalesceMs, Number(req.coalesceMs ?? GENERATION_LIMITS.defaultCoalesceMs)),
    );

    const baseMessages: ChatMessage[] = [
      { role: 'system', content: buildGenerationSystemPrompt() },
      ...sanitizeHistory(req.history),
      { role: 'user', content: req.prompt },
    ];

    try {
      this.setStatus(rec, 'GENERATING');
      let messages = baseMessages;
      let attempt = 0;

      while (true) {
        const isRepair = attempt > 0;
        const result = await this.runSinglePass(rec, messages, {
          temperature: req.temperature,
          maxTokens,
          timeoutMs,
          coalesceMs,
          isRepair,
        });

        if (rec.abortController.signal.aborted || isTerminalSessionStatus(rec.status)) {
          this.transitionTerminal(rec, 'CANCELLED', 'PROVIDER_ABORTED', 'Cancelled by user.');
          return;
        }

        if (!result.compileHasHardError) {
          if (isRepair && rec.repairs.length > 0) {
            const last = rec.repairs[rec.repairs.length - 1];
            rec.repairs[rec.repairs.length - 1] = { ...last, succeeded: true };
          }
          this.transitionTerminal(rec, 'COMPLETED');
          return;
        }

        // NEVER auto-retry security rejections or exceed bounded repair budget!
        if (result.hasSecurityError || attempt >= rec.metrics.maxRepairAttempts) {
          if (isRepair && rec.repairs.length > 0) {
            const last = rec.repairs[rec.repairs.length - 1];
            rec.repairs[rec.repairs.length - 1] = { ...last, succeeded: false };
          }
          const code = classifyDiagnosticsError(rec.lastDiagnostics);
          this.transitionTerminal(
            rec,
            'FAILED',
            code,
            `Final compiled output failed validation (${code}). Last valid UI preserved if available.`,
          );
          return;
        }

        // Bounded self-repair attempt
        attempt += 1;
        rec.metrics.repairAttempts = attempt;
        const repairCode = classifyDiagnosticsError(rec.lastDiagnostics);
        const repairRecord: RepairRecord = {
          attempt,
          reason: `Auto-repair triggered for ${repairCode}`,
          errorCode: repairCode,
          diagnosticsCount: rec.lastDiagnostics.length,
          startedAt: new Date().toISOString(),
        };
        rec.repairs.push(repairRecord);
        this.emitEvent(rec, 'repair_attempt', {
          ...repairRecord,
          maxAttempts: rec.metrics.maxRepairAttempts,
        });

        // Reset compiler for clean repaired revision while keeping last valid UI in client!
        rec.sourceSoFar = '';
        rec.lastDiagnostics = [];
        messages = [
          { role: 'system', content: buildGenerationSystemPrompt() },
          {
            role: 'user',
            content: buildRepairUserPrompt({
              originalUserPrompt: req.prompt,
              lastSource: result.passSource,
              diagnostics: rec.lastDiagnostics,
              attempt,
            }),
          },
        ];
      }
    } catch (err) {
      if (rec.abortController.signal.aborted) {
        this.transitionTerminal(rec, 'CANCELLED', 'PROVIDER_ABORTED', 'Cancelled by user.');
        return;
      }
      if (err instanceof ProviderStreamError) {
        this.transitionTerminal(rec, 'FAILED', err.code, err.message);
        return;
      }
      this.transitionTerminal(
        rec,
        'FAILED',
        'INTERNAL_ERROR',
        err instanceof Error ? err.message : 'Unexpected generation error.',
      );
    }
  }

  private async runSinglePass(
    rec: SessionRecord,
    messages: readonly ChatMessage[],
    opts: {
      temperature?: number;
      maxTokens: number;
      timeoutMs: number;
      coalesceMs: number;
      isRepair: boolean;
    },
  ): Promise<{ compileHasHardError: boolean; hasSecurityError: boolean; passSource: string }> {
    rec.providerCalls += 1;
    let pendingBuf = '';
    let passSource = '';
    let lastFlushAt = 0;
    let flushedFirstVisible = false;
    let totalBytes = 0;

    // On repair attempt, reuse a fresh session compiler scoped to the same identity
    // (preserving strictly monotonic programVersion across retries!)
    const prevProgVer = rec.compiler.metrics.programVersion;
    const compiler = opts.isRepair
      ? new IncrementalCompilerSession(rec.identity, { signal: rec.abortController.signal })
      : rec.compiler;

    const flushCompile = (isFinal: boolean) => {
      if (!pendingBuf && !isFinal) return;
      const chunkToPush = pendingBuf;
      pendingBuf = '';
      lastFlushAt = Date.now();
      const t0 = Date.now();
      const pushed = compiler.pushChunk(chunkToPush, isFinal);
      rec.metrics.compileCount += 1;
      if (rec.metrics.firstCompileMs === null) {
        rec.metrics.firstCompileMs = Math.max(0, Date.now() - rec.startedAt);
      }
      let outgoingDelta = pushed.delta;
      if (opts.isRepair && prevProgVer > 0) {
        const nextBase = outgoingDelta.baseVersion === 0 ? 0 : prevProgVer + outgoingDelta.baseVersion;
        const nextVer = prevProgVer + outgoingDelta.programVersion;
        const nextDelta = {
          ...outgoingDelta,
          baseVersion: nextBase,
          programVersion: nextVer,
          isSnapshot: outgoingDelta.baseVersion === 0 ? true : outgoingDelta.isSnapshot,
        };
        outgoingDelta = { ...nextDelta, deltaHash: computeDeltaHash(nextDelta) };
      }
      const latestSnap = compiler.createSnapshotDelta();
      if (latestSnap) {
        if (opts.isRepair && prevProgVer > 0) {
          const shiftedSnap = {
            ...latestSnap,
            baseVersion: 0,
            programVersion: prevProgVer + latestSnap.programVersion,
            isSnapshot: true,
          };
          rec.lastSnapshotDelta = { ...shiftedSnap, deltaHash: computeDeltaHash(shiftedSnap) };
        } else {
          rec.lastSnapshotDelta = latestSnap;
        }
      }
      void t0;

      if (pushed.diagnostics.length > 0) {
        rec.lastDiagnostics = [...pushed.diagnostics];
        this.emitEvent(rec, 'diagnostic', {
          diagnostics: pushed.diagnostics,
          errorCode: classifyDiagnosticsError(pushed.diagnostics),
          preservedLastValid: pushed.preservedLastValid,
        });
      }

      if (outgoingDelta.ops.length > 0 || pushed.preservedLastValid || isFinal) {
        // Fault injection: skip one delta frame to test client gap detection + replay recovery
        if (
          rec.request.mockFault === 'missing_delta' &&
          !rec.missingDeltaInjected &&
          !isFinal &&
          rec.metrics.compileCount >= 3
        ) {
          rec.missingDeltaInjected = true;
          this.emitEvent(
            rec,
            'delta',
            { delta: outgoingDelta, preservedLastValid: pushed.preservedLastValid },
            { skipBroadcast: true },
          );
          return;
        }

        const emitted = this.emitEvent(rec, 'delta', {
          delta: outgoingDelta,
          preservedLastValid: pushed.preservedLastValid,
        });

        // Fault injection: duplicate one SSE envelope with identical transportSeq
        if (
          rec.request.mockFault === 'duplicate_events' &&
          !rec.duplicateInjected &&
          !isFinal &&
          rec.metrics.compileCount >= 2
        ) {
          rec.duplicateInjected = true;
          this.emitEvent(rec, 'delta', emitted.payload, { duplicateSeq: emitted.transportSeq });
        }
      }
    };

    for await (const evt of rec.provider.streamChat({
      messages,
      temperature: opts.temperature,
      maxTokens: opts.maxTokens,
      timeoutMs: opts.timeoutMs,
      signal: rec.abortController.signal,
      isRepairAttempt: opts.isRepair,
      mockScenario: rec.request.mockScenario,
      mockFault: rec.request.mockFault,
    })) {
      if (rec.abortController.signal.aborted) break;

      if (evt.kind === 'reasoning') {
        if (rec.metrics.modelFirstTokenMs === null) {
          rec.metrics.modelFirstTokenMs = Date.now() - rec.startedAt;
        }
        rec.reasoningSoFar += evt.text;
        this.emitEvent(rec, 'reasoning', { text: evt.text });
        continue;
      }

      if (evt.kind === 'usage') {
        rec.metrics.tokenUsage = {
          promptTokens: rec.metrics.tokenUsage.promptTokens + evt.usage.promptTokens,
          completionTokens: rec.metrics.tokenUsage.completionTokens + evt.usage.completionTokens,
          reasoningTokens: rec.metrics.tokenUsage.reasoningTokens + evt.usage.reasoningTokens,
          totalTokens: rec.metrics.tokenUsage.totalTokens + evt.usage.totalTokens,
        };
        this.emitEvent(rec, 'usage', rec.metrics.tokenUsage);
        continue;
      }

      if (evt.kind === 'content') {
        if (rec.status === 'GENERATING') this.setStatus(rec, 'STREAMING');
        if (rec.metrics.modelFirstTokenMs === null) {
          rec.metrics.modelFirstTokenMs = Date.now() - rec.startedAt;
        }
        if (rec.metrics.firstVisibleTextMs === null && evt.text.trim().length > 0) {
          rec.metrics.firstVisibleTextMs = Date.now() - rec.startedAt;
        }
        rec.metrics.rawTokenChunks += 1;
        totalBytes += Buffer.byteLength(evt.text, 'utf8');
        if (totalBytes > PROTOCOL_LIMITS.maxSourceBytes) {
          throw new ProviderStreamError(
            'SOURCE_SIZE_EXCEEDED',
            `Generated source exceeded maxSourceBytes (${PROTOCOL_LIMITS.maxSourceBytes}).`,
          );
        }

        rec.sourceRevision += 1;
        passSource += evt.text;
        rec.sourceSoFar = passSource;
        if (rec.metrics.firstUiComponentMs === null && looksLikeUiComponent(passSource)) {
          rec.metrics.firstUiComponentMs = Date.now() - rec.startedAt;
        }

        this.emitEvent(rec, 'source_chunk', { chunk: evt.text, isFinal: false });
        pendingBuf += evt.text;

        // Adaptive coalescing: flush FIRST visible chunk immediately for low TTFT,
        // then coalesce high-speed bursts by `coalesceMs` or newline fence boundaries.
        const now = Date.now();
        const shouldFlush =
          !flushedFirstVisible ||
          opts.coalesceMs <= 0 ||
          now - lastFlushAt >= opts.coalesceMs ||
          pendingBuf.includes('\n:::\n');

        if (shouldFlush) {
          flushedFirstVisible = true;
          flushCompile(false);
        } else {
          rec.metrics.coalescedChunks += 1;
        }

        // Fault injection: abruptly sever subscriber sockets mid-stream WITHOUT killing LLM!
        if (
          rec.request.mockFault === 'mid_disconnect' &&
          !rec.midDisconnectInjected &&
          passSource.length >= 160 &&
          rec.subscribers.size > 0
        ) {
          rec.midDisconnectInjected = true;
          for (const sub of Array.from(rec.subscribers.values())) {
            this.detachSubscriber(rec, sub, 'end');
          }
        }
      }
    }

    if (!rec.abortController.signal.aborted) {
      flushCompile(true);
    }

    if (opts.isRepair) {
      compiler.dispose();
    }

    return {
      compileHasHardError: hasHardCompileError(rec.lastDiagnostics),
      hasSecurityError: hasSecurityRejection(rec.lastDiagnostics),
      passSource,
    };
  }

  private toSummary(rec: SessionRecord): GenerationSessionSummary {
    const oldestReplaySeq = rec.replay.length > 0 ? rec.replay[0].seq : rec.lastTransportSeq + 1;
    const metrics: GenerationMetrics = {
      timings: {
        startedAt: rec.startedAt,
        modelFirstTokenMs: rec.metrics.modelFirstTokenMs,
        firstVisibleTextMs: rec.metrics.firstVisibleTextMs,
        firstUiComponentMs: rec.metrics.firstUiComponentMs,
        firstCompileMs: rec.metrics.firstCompileMs,
        totalMs: rec.metrics.totalMs,
      },
      tokenUsage: { ...rec.metrics.tokenUsage },
      sseBytes: rec.metrics.sseBytes,
      sourceChars: rec.sourceSoFar.length,
      reasoningChars: rec.reasoningSoFar.length,
      rawTokenChunks: rec.metrics.rawTokenChunks,
      compileCount: rec.metrics.compileCount,
      coalescedChunks: rec.metrics.coalescedChunks,
      repairAttempts: rec.metrics.repairAttempts,
      maxRepairAttempts: rec.metrics.maxRepairAttempts,
      reconnects: rec.metrics.reconnects,
      backpressurePauses: rec.metrics.backpressurePauses,
      slowConsumerDrops: rec.metrics.slowConsumerDrops,
      peakRssMb: rec.metrics.peakRssMb,
    };
    return {
      sessionId: rec.id,
      identity: rec.identity,
      status: rec.status,
      provider: rec.providerIdentity,
      sourceRevision: rec.sourceRevision,
      programVersion: rec.lastSnapshotDelta?.programVersion ?? rec.compiler.metrics.programVersion,
      lastTransportSeq: rec.lastTransportSeq,
      oldestReplaySeq,
      replayBufferSize: rec.replay.length,
      metrics,
      repairs: [...rec.repairs],
      ...(rec.errorCode ? { errorCode: rec.errorCode } : {}),
      ...(rec.errorMessage ? { errorMessage: rec.errorMessage } : {}),
      createdAt: rec.createdAt,
      updatedAt: rec.updatedAt,
    };
  }

  sweepExpiredSessions(): number {
    const now = Date.now();
    let swept = 0;
    for (const [id, rec] of Array.from(this.sessions.entries())) {
      const expiredTerminal =
        isTerminalSessionStatus(rec.status) &&
        rec.finishedAt !== null &&
        now - rec.finishedAt >= GENERATION_LIMITS.sessionRetentionMs;
      const abandonedActive =
        !isTerminalSessionStatus(rec.status) &&
        rec.subscribers.size === 0 &&
        now - Date.parse(rec.updatedAt) >= GENERATION_LIMITS.disconnectGraceMs;
      if (expiredTerminal || abandonedActive) {
        if (!isTerminalSessionStatus(rec.status)) {
          rec.abortController.abort();
          rec.compiler.cancel();
        }
        if (rec.heartbeatTimer) {
          clearInterval(rec.heartbeatTimer);
          rec.heartbeatTimer = null;
        }
        rec.compiler.dispose();
        this.sessions.delete(id);
        this.totalDisposed += 1;
        swept += 1;
      }
    }
    return swept;
  }

  disposeAll(): void {
    clearInterval(this.sweepTimer);
    for (const rec of Array.from(this.sessions.values())) {
      if (rec.heartbeatTimer) {
        clearInterval(rec.heartbeatTimer);
        rec.heartbeatTimer = null;
      }
      rec.abortController.abort();
      rec.compiler.cancel();
      rec.compiler.dispose();
      for (const sub of Array.from(rec.subscribers.values())) {
        this.detachSubscriber(rec, sub, 'end');
      }
    }
    this.sessions.clear();
  }
}
