/**
 * Zero-Babel browser SSE client for the Phase 02 server-side incremental compiler.
 *
 * INVARIANT: Imports ZERO `@babel/*`, ZERO `marked`, and ZERO compiler parser modules.
 * Only uses `BlockDeltaAssembler` (pure O(blocks) string join) to turn server-emitted
 * `BlockDeltaUpdate` frames into Phase 01 compatible `ProgramUpdate` envelopes for
 * the QuickJS-NG WASM Worker sandbox.
 */

import {
  isSameStateIdentity,
  validateProgramUpdate,
  validateStateIdentity,
  type ProgramUpdate,
  type StateIdentity,
} from '../protocol/index.ts';
import { BlockDeltaAssembler, type BlockDeltaUpdate } from '../compiler/delta.ts';
import type { CompilerDiagnostic } from '../compiler/diagnostics.ts';

export interface StreamCompileCallbacks {
  onSession?: (info: { sessionId: string; transport: 'delta' | 'full'; identity: StateIdentity }) => void;
  onSourceChunk?: (chunk: string, isFinal: boolean) => void;
  onProgram?: (program: ProgramUpdate, meta: {
    reparsedChars: number;
    totalSourceChars: number;
    cacheReuseRate: number;
    deltaWireBytes: number;
    fullProgramBytes: number;
    preservedLastValid: boolean;
  }) => void;
  onDiagnostics?: (diagnostics: readonly CompilerDiagnostic[], preservedLastValid: boolean) => void;
  onBarrier?: (sessionId: string) => void;
  onDone?: (metrics: Record<string, unknown>) => void;
  onCancelled?: (metrics: Record<string, unknown>) => void;
  onError?: (message: string) => void;
}

export interface StreamCompileOptions {
  baseUrl?: string;
  identity: StateIdentity;
  source: string;
  chunkMode?: 'model' | 'semantic' | 'random' | 'char';
  charsPerChunk?: number;
  delayMs?: number;
  coalesceMs?: number;
  transport?: 'delta' | 'full';
  barrierMarker?: string;
  signal?: AbortSignal;
}

export class StreamCompileClient {
  private readonly baseUrl: string;
  private activeSessionId: string | null = null;
  private activeAbort: AbortController | null = null;

  constructor(baseUrl = '') {
    this.baseUrl = baseUrl.replace(/\/$/, '');
  }

  get sessionId(): string | null {
    return this.activeSessionId;
  }

  async streamCompile(opts: StreamCompileOptions, callbacks: StreamCompileCallbacks): Promise<void> {
    this.activeAbort?.abort();
    const abortController = new AbortController();
    this.activeAbort = abortController;
    const onExternalAbort = () => abortController.abort();
    opts.signal?.addEventListener('abort', onExternalAbort, { once: true });

    const idCheck = validateStateIdentity(opts.identity);
    if (!idCheck.ok) {
      callbacks.onError?.(`${idCheck.code}: ${idCheck.reason}`);
      return;
    }
    const canonicalIdentity = Object.freeze(idCheck.value);
    const assembler = new BlockDeltaAssembler(canonicalIdentity);
    let sessionId: string | null = null;
    let lastFullProgramVersion = 0;
    let lastFullProgramHash: string | null = null;

    try {
      const res = await fetch(`${this.baseUrl}/api/compile/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          identity: opts.identity,
          source: opts.source,
          chunkMode: opts.chunkMode ?? 'model',
          charsPerChunk: opts.charsPerChunk ?? 18,
          delayMs: opts.delayMs ?? 25,
          coalesceMs: opts.coalesceMs ?? 0,
          transport: opts.transport ?? 'delta',
          barrierMarker: opts.barrierMarker,
        }),
        signal: abortController.signal,
      });

      if (!res.ok || !res.body) {
        const errText = await res.text().catch(() => `HTTP ${res.status}`);
        callbacks.onError?.(errText);
        return;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let sseBuffer = '';

      const dispatchEvent = (eventName: string, rawData: string) => {
        if (!rawData) return;
        const payload = JSON.parse(rawData);
        switch (eventName) {
          case 'session': {
            const sidCheck = validateStateIdentity(payload.identity);
            if (!sidCheck.ok || !isSameStateIdentity(sidCheck.value, canonicalIdentity)) {
              callbacks.onError?.('MESSAGE_ISOLATION_VIOLATION: Session identity mismatch.');
              abortController.abort();
              return;
            }
            sessionId = String(payload.sessionId);
            this.activeSessionId = sessionId;
            callbacks.onSession?.({ ...payload, identity: sidCheck.value });
            break;
          }
          case 'source_chunk':
            callbacks.onSourceChunk?.(String(payload.chunk ?? ''), Boolean(payload.isFinal));
            break;
          case 'delta': {
            const delta = payload as BlockDeltaUpdate;
            const applied = assembler.apply(delta);
            if (applied.status === 'preserved') {
              callbacks.onDiagnostics?.(delta.diagnostics, true);
              return;
            }
            if (applied.status === 'rejected') {
              callbacks.onError?.(`${applied.errorCode ?? 'INVALID_PROTOCOL_ENVELOPE'}: ${applied.reason ?? 'Delta rejected.'}`);
              return;
            }
            if (applied.status === 'gap_missing_base') {
              callbacks.onError?.(`${applied.errorCode ?? 'VERSION_GAP_REJECTED'}: ${applied.reason ?? 'Missing prerequisite delta.'}`);
              return;
            }
            if (applied.status === 'applied' && applied.program) {
              callbacks.onProgram?.(applied.program, {
                reparsedChars: delta.stats.reparsedChars,
                totalSourceChars: delta.stats.totalSourceChars,
                cacheReuseRate: delta.stats.cacheReuseRate,
                deltaWireBytes: delta.stats.deltaWireBytes,
                fullProgramBytes: delta.stats.fullProgramBytes,
                preservedLastValid: false,
              });
            }
            break;
          }
          case 'program': {
            const progValid = validateProgramUpdate(payload);
            if (!progValid.ok) {
              callbacks.onError?.(`${progValid.code}: ${progValid.reason}`);
              return;
            }
            const prog = progValid.value;
            if (!isSameStateIdentity(prog.identity, canonicalIdentity)) {
              callbacks.onError?.('MESSAGE_ISOLATION_VIOLATION: ProgramUpdate identity mismatch.');
              return;
            }
            if (prog.programVersion < lastFullProgramVersion) {
              return;
            }
            if (prog.programVersion === lastFullProgramVersion) {
              if (prog.codeHash !== lastFullProgramHash) {
                callbacks.onError?.(`VERSION_CONTENT_CONFLICT: Conflicting ProgramUpdate for v${prog.programVersion}.`);
              }
              return;
            }
            lastFullProgramVersion = prog.programVersion;
            lastFullProgramHash = prog.codeHash;
            callbacks.onProgram?.(prog, {
              reparsedChars: 0,
              totalSourceChars: prog.stats.sourceBytes,
              cacheReuseRate: prog.stats.cachedBlocks / Math.max(1, prog.stats.compiledBlocks),
              deltaWireBytes: rawData.length,
              fullProgramBytes: rawData.length,
              preservedLastValid: false,
            });
            break;
          }
          case 'diagnostic':
            callbacks.onDiagnostics?.(payload.diagnostics ?? [], Boolean(payload.preservedLastValid));
            break;
          case 'barrier':
            callbacks.onBarrier?.(String(payload.sessionId ?? sessionId ?? ''));
            break;
          case 'done':
            callbacks.onDone?.(payload.metrics ?? {});
            break;
          case 'cancelled':
            callbacks.onCancelled?.(payload.metrics ?? {});
            break;
          case 'error':
            callbacks.onError?.(String(payload.message ?? 'Unknown stream error'));
            break;
        }
      };

      while (true) {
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
          if (dataLines.length > 0) dispatchEvent(eventName, dataLines.join('\n'));
          sepIdx = sseBuffer.indexOf('\n\n');
        }
      }
    } catch (err) {
      if (abortController.signal.aborted) {
        callbacks.onCancelled?.({ abortedByClient: true });
      } else {
        callbacks.onError?.(err instanceof Error ? err.message : String(err));
      }
    } finally {
      opts.signal?.removeEventListener('abort', onExternalAbort);
      if (this.activeSessionId === sessionId) this.activeSessionId = null;
      if (this.activeAbort === abortController) this.activeAbort = null;
    }
  }

  async releaseBarrier(sessionId?: string): Promise<void> {
    const id = sessionId ?? this.activeSessionId;
    if (!id) return;
    await fetch(`${this.baseUrl}/api/compile/barrier/${encodeURIComponent(id)}`, { method: 'POST' });
  }

  async cancel(sessionId?: string): Promise<void> {
    const id = sessionId ?? this.activeSessionId;
    if (id) {
      await fetch(`${this.baseUrl}/api/compile/cancel/${encodeURIComponent(id)}`, { method: 'POST' }).catch(() => {});
    }
    this.activeAbort?.abort();
  }
}
