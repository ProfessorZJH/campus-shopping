/**
 * Zero-Babel browser client for Phase 05 end-to-end streaming generation & transport.
 *
 * INVARIANT: Imports ZERO `@babel/*`, ZERO `marked`, and ZERO compiler parser modules.
 * Strictly separates:
 * - temporary network drop (automatic `afterSeq` / `Last-Event-ID` reconnect, zero LLM re-call)
 * - explicit user cancel (`POST /api/generate/cancel/:sessionId` aborting upstream LLM)
 * - deduplication by `transportSeq` and gap recovery via `resync_snapshot`
 */

import {
  isSameStateIdentity,
  validateStateIdentity,
  type ProgramUpdate,
  type StateIdentity,
} from '../protocol/index.ts';
import { BlockDeltaAssembler, type BlockDeltaUpdate } from '../compiler/delta.ts';
import type { CompilerDiagnostic } from '../compiler/diagnostics.ts';
import type {
  GenerationErrorCode,
  GenerationSessionStatus,
  GenerationSessionSummary,
  GenerationSseEnvelope,
  GenerationStartRequest,
  ProviderIdentity,
  RepairRecord,
  TokenUsage,
} from '../generation/sessionProtocol.ts';

export interface GenerationPublicConfig {
  liveConfigured: boolean;
  providerKind: 'live' | 'unconfigured';
  providerName: string;
  model: string | null;
  baseUrlRedacted: string | null;
  promptVersion: string;
  executesModelJs: false;
}

export interface GenerationStreamCallbacks {
  onSession?: (info: {
    sessionId: string;
    status: GenerationSessionStatus;
    provider: ProviderIdentity;
    identity: StateIdentity;
    resumedFromSeq: number;
  }) => void;
  onState?: (status: GenerationSessionStatus, transportSeq: number) => void;
  onReasoning?: (text: string, transportSeq: number) => void;
  onSourceChunk?: (chunk: string, sourceRevision: number, transportSeq: number) => void;
  onSourceSync?: (source: string, sourceRevision: number, reasoning: string, transportSeq: number) => void;
  onProgram?: (program: ProgramUpdate, meta: {
    transportSeq: number;
    sourceRevision: number;
    programVersion: number;
    preservedLastValid: boolean;
    resynced: boolean;
  }) => void;
  onDiagnostic?: (payload: {
    diagnostics: readonly CompilerDiagnostic[];
    errorCode: GenerationErrorCode;
    preservedLastValid: boolean;
    transportSeq: number;
  }) => void;
  onRepairAttempt?: (record: RepairRecord & { maxAttempts: number }, transportSeq: number) => void;
  onUsage?: (usage: TokenUsage, transportSeq: number) => void;
  onHeartbeat?: (ts: number) => void;
  onDuplicateDropped?: (seq: number) => void;
  onReconnect?: (attempt: number, afterSeq: number) => void;
  onDone?: (summary: GenerationSessionSummary) => void;
  onCancelled?: (summary: GenerationSessionSummary | null) => void;
  onError?: (errorCode: GenerationErrorCode, message: string, summary?: GenerationSessionSummary) => void;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class GenerationClient {
  private readonly baseUrl: string;
  private activeSessionId: string | null = null;
  private activeAbort: AbortController | null = null;
  private userCancelled = false;

  constructor(baseUrl = '') {
    this.baseUrl = baseUrl.replace(/\/$/, '');
  }

  get sessionId(): string | null {
    return this.activeSessionId;
  }

  async fetchConfig(): Promise<GenerationPublicConfig> {
    const res = await fetch(`${this.baseUrl}/api/generate/config`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return (await res.json()) as GenerationPublicConfig;
  }

  async start(request: GenerationStartRequest): Promise<{ ok: true; session: GenerationSessionSummary } | { ok: false; errorCode: GenerationErrorCode; message: string }> {
    const res = await fetch(`${this.baseUrl}/api/generate/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
    });
    const data = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      session?: GenerationSessionSummary;
      errorCode?: GenerationErrorCode;
      message?: string;
    };
    if (!res.ok || !data.ok || !data.session) {
      return {
        ok: false,
        errorCode: data.errorCode ?? 'PROVIDER_HTTP_ERROR',
        message: data.message ?? `HTTP ${res.status}`,
      };
    }
    return { ok: true, session: data.session };
  }

  async runGeneration(
    request: GenerationStartRequest,
    callbacks: GenerationStreamCallbacks,
    options?: { maxReconnects?: number; reconnectBaseDelayMs?: number },
  ): Promise<void> {
    this.userCancelled = false;
    const started = await this.start(request);
    if (!started.ok) {
      callbacks.onError?.(started.errorCode, started.message);
      return;
    }
    await this.streamSession(started.session.sessionId, started.session.identity, callbacks, options);
  }

  async streamSession(
    sessionId: string,
    expectedIdentity: StateIdentity,
    callbacks: GenerationStreamCallbacks,
    options?: { maxReconnects?: number; reconnectBaseDelayMs?: number; startAfterSeq?: number },
  ): Promise<void> {
    const idCheck = validateStateIdentity(expectedIdentity);
    if (!idCheck.ok) {
      callbacks.onError?.('INTERNAL_ERROR', `${idCheck.code}: ${idCheck.reason}`);
      return;
    }
    const canonicalIdentity = Object.freeze(idCheck.value);
    let assembler = new BlockDeltaAssembler(canonicalIdentity);
    const maxReconnects = Math.max(0, Math.min(8, options?.maxReconnects ?? 4));
    const baseDelay = Math.max(20, options?.reconnectBaseDelayMs ?? 120);

    this.activeSessionId = sessionId;
    let lastTransportSeq = options?.startAfterSeq ?? 0;
    // Cold recovery (starting at seq > 0 without any local program baseline) MUST request
    // an authoritative snapshot instead of blindly replaying deltas lacking their baseVersion.
    let hasProgramBaseline = false;
    let requestSnapshot = lastTransportSeq > 0;
    let terminalReached = false;
    let terminalCallbackFired = false;
    let reconnectAttempts = 0;

    const emitTerminalOnce = (
      kind: 'done' | 'cancelled' | 'error',
      summary?: GenerationSessionSummary,
      errorCode?: GenerationErrorCode,
      errorMessage?: string,
    ) => {
      terminalReached = true;
      if (terminalCallbackFired) return;
      terminalCallbackFired = true;
      if (kind === 'done' && summary) {
        callbacks.onDone?.(summary);
      } else if (kind === 'cancelled') {
        callbacks.onCancelled?.(summary ?? null);
      } else {
        callbacks.onError?.(errorCode ?? 'INTERNAL_ERROR', errorMessage ?? 'Generation failed.', summary);
      }
    };

    try {
      while (!terminalReached && !this.userCancelled) {
        this.activeAbort?.abort();
        const abortController = new AbortController();
        this.activeAbort = abortController;

        let needsImmediateReconnect = false;
        try {
          const query = requestSnapshot
            ? `?afterSeq=${lastTransportSeq}&resync=1`
            : `?afterSeq=${lastTransportSeq}`;
          const res = await fetch(
            `${this.baseUrl}/api/generate/stream/${encodeURIComponent(sessionId)}${query}`,
            {
              method: 'GET',
              headers: {
                Accept: 'text/event-stream',
                'Last-Event-ID': String(lastTransportSeq),
              },
              signal: abortController.signal,
            },
          );
          if (!res.ok || !res.body) {
            if (res.status === 404) {
              callbacks.onError?.('SESSION_NOT_FOUND', 'Generation session expired or not found.');
              return;
            }
            throw new Error(`HTTP ${res.status}`);
          }

          const reader = res.body.getReader();
          const decoder = new TextDecoder('utf-8');
          let sseBuffer = '';

          const handleFrame = (eventName: string, rawData: string) => {
            if (!rawData) return;
            const parsed = JSON.parse(rawData) as Record<string, unknown>;

            if (eventName === 'session') {
              const sidCheck = validateStateIdentity(parsed.identity);
              if (!sidCheck.ok || !isSameStateIdentity(sidCheck.value, canonicalIdentity)) {
                terminalReached = true;
                callbacks.onError?.('INTERNAL_ERROR', 'Session StateIdentity mismatch.');
                abortController.abort();
                return;
              }
              callbacks.onSession?.({
                sessionId: String(parsed.generationSessionId ?? sessionId),
                status: String(parsed.status ?? 'CREATED') as GenerationSessionStatus,
                provider: parsed.provider as ProviderIdentity,
                identity: sidCheck.value,
                resumedFromSeq: Number(parsed.resumedFromSeq ?? 0),
              });
              return;
            }

            const env = parsed as unknown as GenerationSseEnvelope;
            if (eventName === 'heartbeat') {
              callbacks.onHeartbeat?.(Number((env.payload as { ts?: number })?.ts ?? Date.now()));
              return;
            }

            if (eventName === 'resync_snapshot') {
              const p = env.payload as {
                snapshot: BlockDeltaUpdate | null;
                sourceSoFar: string;
                reasoningSoFar?: string;
                status?: GenerationSessionStatus;
                tokenUsage?: TokenUsage;
                repairs?: RepairRecord[];
                diagnostics?: readonly CompilerDiagnostic[];
                terminal?: {
                  event: 'done' | 'cancelled' | 'error';
                  summary: GenerationSessionSummary;
                  errorCode?: GenerationErrorCode;
                  errorMessage?: string;
                };
              };
              if (env.transportSeq > lastTransportSeq) lastTransportSeq = env.transportSeq;
              if (p.status) callbacks.onState?.(p.status, env.transportSeq);
              if (p.tokenUsage) callbacks.onUsage?.(p.tokenUsage, env.transportSeq);
              callbacks.onSourceSync?.(p.sourceSoFar ?? '', env.sourceRevision, p.reasoningSoFar ?? '', env.transportSeq);
              if (p.snapshot) {
                assembler = new BlockDeltaAssembler(canonicalIdentity);
                const resynced = assembler.apply(p.snapshot);
                if (resynced.status === 'applied' && resynced.program) {
                  hasProgramBaseline = true;
                  requestSnapshot = false;
                  callbacks.onProgram?.(resynced.program, {
                    transportSeq: env.transportSeq,
                    sourceRevision: env.sourceRevision,
                    programVersion: resynced.program.programVersion,
                    preservedLastValid: false,
                    resynced: true,
                  });
                } else {
                  emitTerminalOnce(
                    'error',
                    p.terminal?.summary,
                    'INTERNAL_ERROR',
                    `Failed to apply recovery snapshot (status=${resynced.status}).`,
                  );
                  abortController.abort();
                  return;
                }
              } else {
                if (
                  !hasProgramBaseline &&
                  p.terminal?.event === 'done' &&
                  p.terminal.summary.programVersion > 0
                ) {
                  emitTerminalOnce(
                    'error',
                    p.terminal.summary,
                    'INTERNAL_ERROR',
                    'Recovery snapshot missing for committed program baseline.',
                  );
                  abortController.abort();
                  return;
                }
                requestSnapshot = false;
              }
              if (p.terminal) {
                emitTerminalOnce(
                  p.terminal.event,
                  p.terminal.summary,
                  p.terminal.errorCode,
                  p.terminal.errorMessage,
                );
              }
              return;
            }

            // Strict dedup by transportSeq
            if (env.transportSeq <= lastTransportSeq) {
              callbacks.onDuplicateDropped?.(env.transportSeq);
              return;
            }

            // Gap detection: trigger clean replay reconnect from lastTransportSeq
            if (env.transportSeq > lastTransportSeq + 1) {
              needsImmediateReconnect = true;
              abortController.abort();
              return;
            }

            lastTransportSeq = env.transportSeq;

            switch (eventName) {
              case 'state':
                callbacks.onState?.(
                  (env.payload as { status: GenerationSessionStatus }).status,
                  env.transportSeq,
                );
                break;
              case 'reasoning':
                callbacks.onReasoning?.(String((env.payload as { text?: string }).text ?? ''), env.transportSeq);
                break;
              case 'source_chunk':
                callbacks.onSourceChunk?.(
                  String((env.payload as { chunk?: string }).chunk ?? ''),
                  env.sourceRevision,
                  env.transportSeq,
                );
                break;
              case 'delta': {
                const p = env.payload as { delta: BlockDeltaUpdate; preservedLastValid: boolean };
                const applied = assembler.apply(p.delta);
                if (applied.status === 'applied' && applied.program) {
                  hasProgramBaseline = true;
                  requestSnapshot = false;
                  callbacks.onProgram?.(applied.program, {
                    transportSeq: env.transportSeq,
                    sourceRevision: env.sourceRevision,
                    programVersion: applied.program.programVersion,
                    preservedLastValid: p.preservedLastValid,
                    resynced: false,
                  });
                } else if (applied.status === 'gap_missing_base') {
                  requestSnapshot = true;
                  needsImmediateReconnect = true;
                  abortController.abort();
                } else if (applied.status === 'rejected') {
                  callbacks.onDiagnostic?.({
                    diagnostics: p.delta.diagnostics,
                    errorCode: 'FINAL_SYNTAX_ERROR',
                    preservedLastValid: true,
                    transportSeq: env.transportSeq,
                  });
                }
                break;
              }
              case 'diagnostic': {
                const p = env.payload as {
                  diagnostics: readonly CompilerDiagnostic[];
                  errorCode: GenerationErrorCode;
                  preservedLastValid: boolean;
                };
                callbacks.onDiagnostic?.({ ...p, transportSeq: env.transportSeq });
                break;
              }
              case 'repair_attempt':
                // Start fresh delta baseline for the server's repair pass while preserving
                // monotonic programVersion so QuickJS upgrades seamlessly without losing state.
                assembler = new BlockDeltaAssembler(canonicalIdentity);
                hasProgramBaseline = false;
                callbacks.onRepairAttempt?.(
                  env.payload as RepairRecord & { maxAttempts: number },
                  env.transportSeq,
                );
                break;
              case 'usage':
                callbacks.onUsage?.(env.payload as TokenUsage, env.transportSeq);
                break;
              case 'done':
                emitTerminalOnce('done', (env.payload as { summary: GenerationSessionSummary }).summary);
                break;
              case 'cancelled':
                emitTerminalOnce('cancelled', (env.payload as { summary: GenerationSessionSummary }).summary);
                break;
              case 'error': {
                const p = env.payload as {
                  errorCode: GenerationErrorCode;
                  message: string;
                  summary?: GenerationSessionSummary;
                };
                emitTerminalOnce('error', p.summary, p.errorCode, p.message);
                break;
              }
            }
          };

          while (true) {
            if (terminalReached || needsImmediateReconnect) {
              void reader.cancel().catch(() => {});
              break;
            }
            const { done, value } = await reader.read();
            if (done) break;
            sseBuffer += decoder.decode(value, { stream: true });
            let sepIdx = sseBuffer.indexOf('\n\n');
            while (sepIdx !== -1) {
              const frame = sseBuffer.slice(0, sepIdx);
              sseBuffer = sseBuffer.slice(sepIdx + 2);
              let eventName = 'message';
              const dataLines: string[] = [];
              for (const line of frame.split('\n')) {
                if (line.startsWith('event:')) eventName = line.slice(6).trim();
                else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
              }
              if (dataLines.length > 0) handleFrame(eventName, dataLines.join('\n'));
              if (terminalReached || needsImmediateReconnect) break;
              sepIdx = sseBuffer.indexOf('\n\n');
            }
          }
        } catch (err) {
          if (this.userCancelled || terminalReached) break;
          if (!needsImmediateReconnect && reconnectAttempts >= maxReconnects) {
            callbacks.onError?.(
              'NETWORK_DISCONNECT',
              err instanceof Error ? err.message : 'Lost connection to generation stream.',
            );
            return;
          }
        }

        if (terminalReached || this.userCancelled) break;
        if (reconnectAttempts >= maxReconnects) {
          callbacks.onError?.('NETWORK_DISCONNECT', 'Exhausted reconnect attempts before terminal state.');
          return;
        }
        reconnectAttempts += 1;
        callbacks.onReconnect?.(reconnectAttempts, lastTransportSeq);
        await sleep(needsImmediateReconnect ? 25 : baseDelay * reconnectAttempts);
      }
    } finally {
      if (this.activeSessionId === sessionId) this.activeSessionId = null;
      this.activeAbort = null;
    }
  }

  async cancel(sessionId?: string): Promise<void> {
    this.userCancelled = true;
    const id = sessionId ?? this.activeSessionId;
    if (id) {
      await fetch(`${this.baseUrl}/api/generate/cancel/${encodeURIComponent(id)}`, {
        method: 'POST',
      }).catch(() => {});
    }
    this.activeAbort?.abort();
  }
}
