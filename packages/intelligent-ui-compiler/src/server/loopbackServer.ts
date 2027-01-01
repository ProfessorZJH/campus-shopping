/**
 * Resident Local HTTP + SSE Incremental Compiler Loopback Adapter & Transport Probe.
 *
 * Purpose (Phase 02 Sections 4, 5, 9, 23):
 * - Resident single-process Node `node:http` service (zero per-token or per-push child process spawns,
 *   process-level frozen ComponentRegistry SSOT loaded once, strict per-session isolation).
 * - Exposes both stateful REST+SSE endpoints (`/v1/sessions/...`) and full-duplex chunked HTTP->SSE
 *   streaming compilation (`POST /v1/stream-compile`).
 * - Measures real multi-layer byte accounting:
 *   1. `sourceInputBytes`          (raw UTF-8 input bytes sent by upstream)
 *   2. `corePatchJsonBytes`        (UTF-8 byte length of serialized `BlockPatchEnvelope` JSON payloads)
 *   3. `sseFramingBytes`           (additional SSE framing bytes: `id: ...\nevent: patch\ndata: ...\n\n`)
 *   4. `httpBodyReceivedBytes`     (exact HTTP response body bytes received by client)
 *   5. `tcpSocketBytesWritten`     (real OS TCP `socket.bytesWritten` on server response socket)
 *   6. `tcpSocketBytesReadClient`  (real OS TCP `socket.bytesRead` on client socket)
 * - Default isolated testing/adapter component; NEVER hijacks production `Guide.vue` traffic.
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { BlockPatchConsumer } from '../consumer/blockPatchConsumer.js';
import {
  loadFrozenComponentRegistry,
  type LoadedComponentRegistry,
} from '../registry/componentRegistry.js';
import { createCompilerSession } from '../session/compilerSession.js';
import type { DocumentNode } from '../types/ast.js';
import type { BlockPatchEnvelope } from '../types/patch.js';
import type { ProgramManifest } from '../types/program.js';
import type {
  CompileDelta,
  CompilerMetrics,
  CompilerSession,
  ResourceLimits,
  SerializedEnvelope,
  TerminationReason,
} from '../types/session.js';

export interface LoopbackServerOptions {
  readonly host?: string;
  readonly port?: number;
  readonly registry?: LoadedComponentRegistry;
}

export type SseTransportErrorCode =
  | 'SSE_UTF8_INVALID_ENCODING'
  | 'SSE_UTF8_TRUNCATED_AT_EOF'
  | 'SSE_INCOMPLETE_FRAME_AT_EOF'
  | 'SSE_CONNECTION_ABORTED'
  | 'SSE_MISSING_METRICS_SUMMARY';

export class SseTransportDecodeError extends Error {
  readonly code: SseTransportErrorCode;

  constructor(code: SseTransportErrorCode, message: string) {
    super(message);
    this.name = 'SseTransportDecodeError';
    this.code = code;
  }
}

export interface ParsedSseEventFrame {
  readonly eventId: string | null;
  readonly eventType: string;
  readonly data: string;
  readonly dataUtf8Bytes: number;
  readonly rawFrameUtf8Bytes: number;
  readonly framingOverheadBytes: number;
}

function findNextSseBlankLineBoundary(
  buf: string,
  isFinalFlush: boolean,
): { endOfBody: number; nextStart: number } | null {
  const len = buf.length;
  for (let i = 0; i < len; i += 1) {
    const c0 = buf.charCodeAt(i);
    if (c0 !== 10 && c0 !== 13) continue; // '\n' = 10, '\r' = 13

    // First line break
    let afterFirst = i + 1;
    if (c0 === 13) {
      if (afterFirst >= len && !isFinalFlush) {
        // Trailing '\r' at chunk end — could be '\r\n', wait for next chunk!
        return null;
      }
      if (afterFirst < len && buf.charCodeAt(afterFirst) === 10) {
        afterFirst += 1;
      }
    }

    if (afterFirst >= len) {
      return null;
    }

    const c1 = buf.charCodeAt(afterFirst);
    if (c1 === 10) {
      return { endOfBody: i, nextStart: afterFirst + 1 };
    }
    if (c1 === 13) {
      if (afterFirst + 1 >= len && !isFinalFlush) {
        // Trailing '\r\n\r' or '\n\r' at chunk end — wait to see if '\n' follows!
        return null;
      }
      const afterSecond =
        afterFirst + 1 < len && buf.charCodeAt(afterFirst + 1) === 10
          ? afterFirst + 2
          : afterFirst + 1;
      return { endOfBody: i, nextStart: afterSecond };
    }
  }
  return null;
}

/**
 * Per-response stateful UTF-8 + SSE frame incremental decoder (resolves P02-02).
 *
 * - Owns an isolated `TextDecoder('utf-8', { fatal: true })` instance per HTTP/SSE response.
 * - Cleanly separates UTF-8 multibyte character boundaries (`{ stream: true }`) from SSE event
 *   frame boundaries (`\n\n`, `\r\n\r\n`, `\r\r`, mixed CRLF/LF).
 * - Never emits `U+FFFD` replacement corruption on split multibyte characters, and deterministically
 *   distinguishes incomplete in-flight bytes from invalid UTF-8 bytes or truncated EOF tails.
 */
export class IncrementalSseStreamDecoder {
  private readonly utf8Decoder = new TextDecoder('utf-8', { fatal: true });
  private sseBuffer = '';
  private finished = false;
  private rawBytesPushed = 0;

  get totalRawBytesPushed(): number {
    return this.rawBytesPushed;
  }

  pushChunk(chunk: Uint8Array): ParsedSseEventFrame[] {
    if (this.finished) {
      throw new SseTransportDecodeError(
        'SSE_CONNECTION_ABORTED',
        'Cannot push chunk into an already finished IncrementalSseStreamDecoder',
      );
    }
    this.rawBytesPushed += chunk.byteLength;
    let decodedText: string;
    try {
      decodedText = this.utf8Decoder.decode(chunk, { stream: true });
    } catch (err) {
      this.finished = true;
      this.sseBuffer = '';
      throw new SseTransportDecodeError(
        'SSE_UTF8_INVALID_ENCODING',
        `Invalid UTF-8 byte sequence in HTTP/SSE stream: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (decodedText.length > 0) {
      this.sseBuffer += decodedText;
    }
    return this.drainCompleteFrames(false);
  }

  finish(): ParsedSseEventFrame[] {
    if (this.finished) return [];
    this.finished = true;
    let tailText: string;
    try {
      tailText = this.utf8Decoder.decode(new Uint8Array(0), { stream: false });
    } catch (err) {
      this.sseBuffer = '';
      throw new SseTransportDecodeError(
        'SSE_UTF8_TRUNCATED_AT_EOF',
        `Truncated incomplete UTF-8 multibyte character at end of HTTP/SSE stream: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (tailText.length > 0) {
      this.sseBuffer += tailText;
    }
    const frames = this.drainCompleteFrames(true);
    if (this.sseBuffer.trim().length > 0) {
      const leftover = this.sseBuffer.slice(0, 64);
      this.sseBuffer = '';
      throw new SseTransportDecodeError(
        'SSE_INCOMPLETE_FRAME_AT_EOF',
        `Incomplete SSE frame without terminating blank line at stream end: ${JSON.stringify(leftover)}`,
      );
    }
    this.sseBuffer = '';
    return frames;
  }

  reset(): void {
    this.finished = true;
    this.sseBuffer = '';
  }

  private drainCompleteFrames(isFinalFlush: boolean): ParsedSseEventFrame[] {
    const out: ParsedSseEventFrame[] = [];
    let boundary = findNextSseBlankLineBoundary(this.sseBuffer, isFinalFlush);
    while (boundary !== null) {
      const rawBody = this.sseBuffer.slice(0, boundary.endOfBody);
      const rawFrameWithDelim = this.sseBuffer.slice(0, boundary.nextStart);
      this.sseBuffer = this.sseBuffer.slice(boundary.nextStart);

      if (rawBody.length > 0) {
        let eventId: string | null = null;
        let eventType = 'message';
        const dataLines: string[] = [];

        for (const line of rawBody.split(/\r\n|\r|\n/)) {
          if (line.length === 0 || line.startsWith(':')) continue;
          const colonIdx = line.indexOf(':');
          const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
          let val = colonIdx === -1 ? '' : line.slice(colonIdx + 1);
          if (val.startsWith(' ')) val = val.slice(1); // WHATWG SSE: strip at most one leading U+0020

          if (field === 'id') {
            eventId = val;
          } else if (field === 'event') {
            eventType = val.trim() || 'message';
          } else if (field === 'data') {
            dataLines.push(val);
          }
        }

        const data = dataLines.join('\n');
        const rawFrameUtf8Bytes = Buffer.byteLength(rawFrameWithDelim, 'utf8');
        const dataUtf8Bytes = Buffer.byteLength(data, 'utf8');
        out.push({
          eventId,
          eventType,
          data,
          dataUtf8Bytes,
          rawFrameUtf8Bytes,
          framingOverheadBytes: Math.max(0, rawFrameUtf8Bytes - dataUtf8Bytes),
        });
      }

      boundary = findNextSseBlankLineBoundary(this.sseBuffer, isFinalFlush);
    }
    return out;
  }
}

interface ManagedSessionEntry {
  readonly session: CompilerSession;
  readonly sseClients: Set<http.ServerResponse>;
  readonly bufferedFrames: string[];
  corePatchJsonBytes: number;
  sseFramingBytes: number;
  httpBodyWrittenBytes: number;
}

export interface LoopbackServerHandle {
  readonly host: string;
  readonly port: number;
  readonly baseUrl: string;
  readonly activeSessionCount: () => number;
  close(): Promise<void>;
}

export interface ChunkDeliveryTimelineEntry {
  readonly chunkIndex: number;
  readonly cumulativeInputBytesSent: number;
  readonly receivedSequence: number;
  readonly receivedRevision: number;
  readonly envelopeJsonBytes: number;
  readonly sseEventTotalBytes: number;
  readonly consumerCommittedTopNodes: number;
  readonly consumerCommittedProgramFragments: number;
  readonly consumerResourcePrefetches: number;
  readonly relMs: number;
}

export interface LoopbackStreamRunResult {
  readonly sessionId: string;
  readonly messageId: string;
  readonly chunkCount: number;
  readonly envelopeCount: number;
  readonly transportBytes: {
    readonly sourceInputBytes: number;
    readonly corePatchJsonBytes: number;
    readonly sseFramingOverheadBytes: number;
    readonly httpBodyReceivedBytes: number;
    readonly serverTcpSocketBytesWritten: number;
    readonly clientTcpSocketBytesRead: number;
    readonly clientTcpSocketBytesWritten: number;
  };
  readonly earlyDeliveryProof: {
    readonly receivedInteractiveProgramBeforeStreamEnd: boolean;
    readonly firstInteractiveProgramChunkIndex: number | null;
    readonly firstPreviewStructureChunkIndex: number | null;
    readonly firstResourcePrefetchChunkIndex: number | null;
  };
  readonly serverMetrics: CompilerMetrics;
  readonly consumerAst: DocumentNode;
  readonly consumerManifest: ProgramManifest;
  readonly timeline: readonly ChunkDeliveryTimelineEntry[];
}

export function formatWireReadySsePatchFrame(
  sequence: number,
  serializedEnvelope: SerializedEnvelope | null | undefined,
): {
  frame: string;
  jsonBytes: number;
  totalFrameBytes: number;
  framingOverheadBytes: number;
} {
  if (
    !serializedEnvelope ||
    typeof serializedEnvelope.json !== 'string' ||
    serializedEnvelope.json.length === 0 ||
    typeof serializedEnvelope.utf8Bytes !== 'number' ||
    !Number.isInteger(serializedEnvelope.utf8Bytes) ||
    serializedEnvelope.utf8Bytes <= 0
  ) {
    throw new Error(
      'LOOPBACK_MISSING_WIRE_READY_ENVELOPE: LoopbackServer requires compiler-produced SerializedEnvelope and forbids fallback JSON.stringify(envelope)',
    );
  }
  const seqStr = String(sequence);
  const frame = `id: ${seqStr}\nevent: patch\ndata: ${serializedEnvelope.json}\n\n`;
  const jsonBytes = serializedEnvelope.utf8Bytes;
  const framingOverheadBytes = 26 + seqStr.length;
  const totalFrameBytes = jsonBytes + framingOverheadBytes;
  return {
    frame,
    jsonBytes,
    totalFrameBytes,
    framingOverheadBytes,
  };
}

function readRequestBodyBuffer(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export async function startCompilerLoopbackServer(
  options: LoopbackServerOptions = {},
): Promise<LoopbackServerHandle> {
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 0;
  const registry = options.registry ?? loadFrozenComponentRegistry();
  const sessions = new Map<string, ManagedSessionEntry>();

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', `http://${host}`);
      const pathname = url.pathname;

      if (req.method === 'GET' && pathname === '/health') {
        const body = JSON.stringify({
          ok: true,
          activeSessions: sessions.size,
          registryVersion: registry.registryVersion,
        });
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': Buffer.byteLength(body, 'utf8'),
        });
        res.end(body);
        return;
      }

      // Full-duplex single-request HTTP chunked -> SSE incremental compilation loopback
      if (req.method === 'POST' && pathname === '/v1/stream-compile') {
        req.socket.setNoDelay(true);
        res.socket?.setNoDelay(true);

        const sessionId =
          url.searchParams.get('sessionId') ?? `sess_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const messageId = url.searchParams.get('messageId') ?? `msg_${sessionId}`;
        const minCoalesceBytes = Number(url.searchParams.get('minCoalesceBytes') ?? '0');
        const terminationParam = (url.searchParams.get('termination') ??
          'EOF_NORMAL') as TerminationReason;

        const session = createCompilerSession(
          {
            sessionId,
            messageId,
            minCoalesceBytes: Number.isFinite(minCoalesceBytes) ? minCoalesceBytes : 0,
          },
          registry,
        );

        const sockStartWritten = res.socket?.bytesWritten ?? 0;

        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        res.flushHeaders();

        let corePatchJsonBytes = 0;
        let sseFramingOverheadBytes = 0;
        let httpBodyWrittenBytes = 0;

        const emitDeltaToSse = (delta: CompileDelta): void => {
          if (!delta.envelope && !delta.serializedEnvelope) return;
          const tIpc0 = performance.now();
          const formatted = formatWireReadySsePatchFrame(
            delta.envelope?.sequence ?? delta.revision,
            delta.serializedEnvelope,
          );
          res.write(formatted.frame);
          const ipcMs = performance.now() - tIpc0;
          corePatchJsonBytes += formatted.jsonBytes;
          sseFramingOverheadBytes += formatted.framingOverheadBytes;
          httpBodyWrittenBytes += formatted.totalFrameBytes;
          session.recordWireBytes(formatted.totalFrameBytes, 0, ipcMs);
        };

        req.on('data', (chunk: Buffer) => {
          const delta = session.pushBytes(
            new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength),
          );
          emitDeltaToSse(delta);
        });

        req.on('end', () => {
          try {
            const finalDelta = session.finish(terminationParam);
            emitDeltaToSse(finalDelta);

            const metrics = session.getMetrics();
            const preSummaryTcpWritten = (res.socket?.bytesWritten ?? sockStartWritten) - sockStartWritten;
            const summaryPayload = JSON.stringify({
              metrics,
              serverTransport: {
                corePatchJsonBytes,
                sseFramingOverheadBytes,
                httpBodyWrittenBytes,
                preSummaryTcpBytesWritten: preSummaryTcpWritten,
              },
            });
            const summaryFrame = `event: metrics\ndata: ${summaryPayload}\n\n`;
            res.write(summaryFrame);
            res.end();
          } finally {
            session.dispose();
          }
        });

        req.on('error', () => {
          if (!session.isDisposed) session.dispose();
        });
        res.on('close', () => {
          if (!session.isDisposed) session.dispose();
        });
        return;
      }

      // Stateful session creation: POST /v1/sessions
      if (req.method === 'POST' && pathname === '/v1/sessions') {
        const raw = await readRequestBodyBuffer(req);
        const body = JSON.parse(raw.toString('utf8') || '{}') as {
          sessionId: string;
          messageId: string;
          conversationId?: string;
          tenantId?: string | null;
          resourceLimits?: Partial<ResourceLimits>;
          minCoalesceBytes?: number;
        };
        if (sessions.has(body.sessionId)) {
          res.writeHead(409, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'SESSION_ALREADY_EXISTS' }));
          return;
        }
        const session = createCompilerSession(
          {
            sessionId: body.sessionId,
            messageId: body.messageId,
            conversationId: body.conversationId,
            tenantId: body.tenantId,
            resourceLimits: body.resourceLimits,
            minCoalesceBytes: body.minCoalesceBytes,
          },
          registry,
        );
        sessions.set(body.sessionId, {
          session,
          sseClients: new Set(),
          bufferedFrames: [],
          corePatchJsonBytes: 0,
          sseFramingBytes: 0,
          httpBodyWrittenBytes: 0,
        });
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ sessionId: body.sessionId, messageId: body.messageId }));
        return;
      }

      const match = /^\/v1\/sessions\/([^/]+)(?:\/(events|push|finish|metrics))?$/.exec(pathname);
      if (match) {
        const sessionId = decodeURIComponent(match[1]);
        const subRoute = match[2] ?? '';
        const managed = sessions.get(sessionId);
        if (!managed) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'SESSION_NOT_FOUND' }));
          return;
        }

        if (req.method === 'GET' && subRoute === 'events') {
          res.socket?.setNoDelay(true);
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
          });
          res.flushHeaders();
          for (const frame of managed.bufferedFrames) {
            res.write(frame);
          }
          if (managed.session.isFinished) {
            res.end();
            return;
          }
          managed.sseClients.add(res);
          req.on('close', () => {
            managed.sseClients.delete(res);
          });
          return;
        }

        if (req.method === 'POST' && subRoute === 'push') {
          const chunk = await readRequestBodyBuffer(req);
          const delta = managed.session.pushBytes(
            new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength),
          );
          if (delta.envelope || delta.serializedEnvelope) {
            const t0 = performance.now();
            const formatted = formatWireReadySsePatchFrame(
              delta.envelope?.sequence ?? delta.revision,
              delta.serializedEnvelope,
            );
            managed.bufferedFrames.push(formatted.frame);
            for (const client of managed.sseClients) {
              client.write(formatted.frame);
            }
            managed.corePatchJsonBytes += formatted.jsonBytes;
            managed.sseFramingBytes += formatted.framingOverheadBytes;
            managed.httpBodyWrittenBytes += formatted.totalFrameBytes;
            managed.session.recordWireBytes(
              formatted.totalFrameBytes,
              0,
              performance.now() - t0,
            );
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              revision: delta.revision,
              documentStatus: delta.documentStatus,
              executionEligibility: delta.executionEligibility,
              emittedSequence: delta.envelope?.sequence ?? null,
            }),
          );
          return;
        }

        if (req.method === 'POST' && subRoute === 'finish') {
          const raw = await readRequestBodyBuffer(req);
          const parsed = raw.length > 0 ? (JSON.parse(raw.toString('utf8')) as { reason?: TerminationReason }) : {};
          const reason = parsed.reason ?? 'EOF_NORMAL';
          const delta = managed.session.finish(reason);
          if (delta.envelope || delta.serializedEnvelope) {
            const t0 = performance.now();
            const formatted = formatWireReadySsePatchFrame(
              delta.envelope?.sequence ?? delta.revision,
              delta.serializedEnvelope,
            );
            managed.bufferedFrames.push(formatted.frame);
            for (const client of managed.sseClients) {
              client.write(formatted.frame);
              client.end();
            }
            managed.sseClients.clear();
            managed.corePatchJsonBytes += formatted.jsonBytes;
            managed.sseFramingBytes += formatted.framingOverheadBytes;
            managed.httpBodyWrittenBytes += formatted.totalFrameBytes;
            managed.session.recordWireBytes(
              formatted.totalFrameBytes,
              0,
              performance.now() - t0,
            );
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              revision: delta.revision,
              state: delta.state,
              documentStatus: delta.documentStatus,
              executionEligibility: delta.executionEligibility,
            }),
          );
          return;
        }

        if (req.method === 'GET' && subRoute === 'metrics') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              metrics: managed.session.getMetrics(),
              transport: {
                corePatchJsonBytes: managed.corePatchJsonBytes,
                sseFramingBytes: managed.sseFramingBytes,
                httpBodyWrittenBytes: managed.httpBodyWrittenBytes,
              },
            }),
          );
          return;
        }

        if (req.method === 'DELETE' && subRoute === '') {
          for (const client of managed.sseClients) {
            client.end();
          }
          managed.sseClients.clear();
          managed.session.dispose();
          sessions.delete(sessionId);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ disposed: true, sessionId }));
          return;
        }
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'NOT_FOUND' }));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!res.headersSent) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: msg }));
      } else {
        res.end();
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });

  const addr = server.address() as AddressInfo;
  const boundPort = addr.port;

  return {
    host,
    port: boundPort,
    baseUrl: `http://${host}:${boundPort}`,
    activeSessionCount: () => sessions.size,
    async close(): Promise<void> {
      for (const managed of sessions.values()) {
        for (const client of managed.sseClients) {
          client.destroy();
        }
        managed.session.dispose();
      }
      sessions.clear();
      server.closeAllConnections?.();
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}

/**
 * Streams `chunks` sequentially over a REAL local HTTP chunked -> SSE TCP socket connection,
 * waiting after each chunk (when `pacedChunkAck` is true) or streaming full-duplex to prove
 * real-time incremental client receipt BEFORE the model finishes generating.
 */
export async function runStreamingSseLoopbackClient(opts: {
  readonly server: LoopbackServerHandle;
  readonly sessionId: string;
  readonly messageId: string;
  readonly chunks: readonly Uint8Array[];
  readonly termination?: TerminationReason;
  readonly minCoalesceBytes?: number;
  readonly pacedChunkAck?: boolean;
}): Promise<LoopbackStreamRunResult> {
  const termination = opts.termination ?? 'EOF_NORMAL';
  const minCoalesceBytes = opts.minCoalesceBytes ?? 0;
  const paced = opts.pacedChunkAck ?? false;

  const consumer = new BlockPatchConsumer({
    expectedSessionId: opts.sessionId,
    expectedMessageId: opts.messageId,
  });

  const timeline: ChunkDeliveryTimelineEntry[] = [];
  let sourceInputBytes = 0;
  let corePatchJsonBytes = 0;
  let sseFramingOverheadBytes = 0;
  let httpBodyReceivedBytes = 0;
  let serverMetrics: CompilerMetrics | null = null;
  let serverPreSummaryTcpBytesWritten = 0;
  let envelopeCount = 0;
  let currentSendChunkIndex = -1;
  let cumulativeBytesSent = 0;

  let firstPreviewStructureChunkIndex: number | null = null;
  let firstInteractiveProgramChunkIndex: number | null = null;
  let firstResourcePrefetchChunkIndex: number | null = null;
  let receivedInteractiveProgramBeforeStreamEnd = false;
  let requestEnded = false;

  const tStart = performance.now();

  return new Promise<LoopbackStreamRunResult>((resolve, reject) => {
    const query = new URLSearchParams({
      sessionId: opts.sessionId,
      messageId: opts.messageId,
      termination,
      minCoalesceBytes: String(minCoalesceBytes),
    });

    let patchWaitResolver: (() => void) | null = null;
    let clientSocketBytesReadStart = 0;
    let clientSocketBytesWrittenStart = 0;
    let settled = false;
    let responseEndedCleanly = false;
    const sseDecoder = new IncrementalSseStreamDecoder();

    const releaseWaiter = (): void => {
      if (patchWaitResolver) {
        const fn = patchWaitResolver;
        patchWaitResolver = null;
        fn();
      }
    };

    const failOnce = (err: unknown, reqRef?: http.ClientRequest, resRef?: http.IncomingMessage): void => {
      if (settled) return;
      settled = true;
      sseDecoder.reset();
      releaseWaiter();
      try {
        resRef?.destroy();
      } catch {
        // ignore socket destroy errors during cleanup
      }
      try {
        reqRef?.destroy();
      } catch {
        // ignore request destroy errors during cleanup
      }
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    const handleParsedSseFrames = (frames: readonly ParsedSseEventFrame[]): void => {
      for (const frame of frames) {
        if (frame.eventType === 'patch') {
          corePatchJsonBytes += frame.dataUtf8Bytes;
          sseFramingOverheadBytes += frame.framingOverheadBytes;

          const envelope = JSON.parse(frame.data) as BlockPatchEnvelope;
          consumer.applyEnvelope(envelope);
          envelopeCount += 1;

          const curManifest = consumer.exportProgramManifest();
          const curAst = consumer.exportCanonicalAst();

          if (
            firstPreviewStructureChunkIndex === null &&
            curAst.children.some(
              (c) =>
                c.completionStatus === 'PREVIEWABLE' || c.completionStatus === 'COMMITTED',
            )
          ) {
            firstPreviewStructureChunkIndex = currentSendChunkIndex;
          }

          if (curManifest.eventHandlers.length > 0) {
            if (firstInteractiveProgramChunkIndex === null) {
              firstInteractiveProgramChunkIndex = currentSendChunkIndex;
            }
            if (!requestEnded && currentSendChunkIndex < opts.chunks.length - 1) {
              receivedInteractiveProgramBeforeStreamEnd = true;
            }
          }

          if (
            firstResourcePrefetchChunkIndex === null &&
            envelope.resourcePrefetchDelta.length > 0
          ) {
            firstResourcePrefetchChunkIndex = currentSendChunkIndex;
          }

          timeline.push({
            chunkIndex: currentSendChunkIndex,
            cumulativeInputBytesSent: cumulativeBytesSent,
            receivedSequence: envelope.sequence,
            receivedRevision: envelope.revision,
            envelopeJsonBytes: frame.dataUtf8Bytes,
            sseEventTotalBytes: frame.rawFrameUtf8Bytes,
            consumerCommittedTopNodes: curAst.commitBoundary.committedNodeIds.length,
            consumerCommittedProgramFragments: curManifest.fragments.length,
            consumerResourcePrefetches: curManifest.resources.length,
            relMs: Number((performance.now() - tStart).toFixed(3)),
          });

          releaseWaiter();
        } else if (frame.eventType === 'metrics') {
          // Do not count the diagnostic `event: metrics` test-harness footer toward patch body bytes
          httpBodyReceivedBytes -= frame.rawFrameUtf8Bytes;
          const parsed = JSON.parse(frame.data) as {
            metrics: CompilerMetrics;
            serverTransport: {
              preSummaryTcpBytesWritten: number;
            };
          };
          serverMetrics = parsed.metrics;
          serverPreSummaryTcpBytesWritten =
            parsed.serverTransport.preSummaryTcpBytesWritten;
        }
      }
    };

    const req = http.request(
      {
        hostname: opts.server.host,
        port: opts.server.port,
        path: `/v1/stream-compile?${query.toString()}`,
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          Accept: 'text/event-stream',
          'Transfer-Encoding': 'chunked',
        },
      },
      (res) => {
        res.on('data', (buf: Buffer) => {
          if (settled) return;
          try {
            httpBodyReceivedBytes += buf.byteLength;
            const frames = sseDecoder.pushChunk(
              new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
            );
            handleParsedSseFrames(frames);
          } catch (err) {
            failOnce(err, req, res);
          }
        });

        res.on('aborted', () => {
          failOnce(
            new SseTransportDecodeError(
              'SSE_CONNECTION_ABORTED',
              'HTTP/SSE response stream aborted prematurely by peer',
            ),
            req,
            res,
          );
        });

        res.on('end', () => {
          if (settled) return;
          responseEndedCleanly = true;
          try {
            const tailFrames = sseDecoder.finish();
            handleParsedSseFrames(tailFrames);

            const sock = req.socket;
            const clientTcpRead = sock
              ? sock.bytesRead - clientSocketBytesReadStart
              : httpBodyReceivedBytes;
            const clientTcpWritten = sock
              ? sock.bytesWritten - clientSocketBytesWrittenStart
              : sourceInputBytes;

            if (!serverMetrics) {
              failOnce(
                new SseTransportDecodeError(
                  'SSE_MISSING_METRICS_SUMMARY',
                  'Loopback SSE stream ended without metrics summary frame',
                ),
                req,
                res,
              );
              return;
            }

            settled = true;
            const enrichedServerMetrics: CompilerMetrics = {
              ...serverMetrics,
              actualLoopbackReceivedBytes: httpBodyReceivedBytes,
            };

            resolve({
              sessionId: opts.sessionId,
              messageId: opts.messageId,
              chunkCount: opts.chunks.length,
              envelopeCount,
              transportBytes: {
                sourceInputBytes,
                corePatchJsonBytes,
                sseFramingOverheadBytes,
                httpBodyReceivedBytes,
                serverTcpSocketBytesWritten: serverPreSummaryTcpBytesWritten,
                clientTcpSocketBytesRead: clientTcpRead,
                clientTcpSocketBytesWritten: clientTcpWritten,
              },
              earlyDeliveryProof: {
                receivedInteractiveProgramBeforeStreamEnd,
                firstInteractiveProgramChunkIndex,
                firstPreviewStructureChunkIndex,
                firstResourcePrefetchChunkIndex,
              },
              serverMetrics: enrichedServerMetrics,
              consumerAst: consumer.exportCanonicalAst(),
              consumerManifest: consumer.exportProgramManifest(),
              timeline,
            });
          } catch (err) {
            failOnce(err, req, res);
          }
        });

        res.on('close', () => {
          if (!settled && !responseEndedCleanly) {
            failOnce(
              new SseTransportDecodeError(
                'SSE_CONNECTION_ABORTED',
                'Underlying TCP/HTTP socket closed before HTTP/SSE response completed',
              ),
              req,
              res,
            );
          }
        });

        res.on('error', (err) => failOnce(err, req, res));
      },
    );

    req.on('error', (err) => failOnce(err, req));

    req.on('socket', (sock) => {
      sock.setNoDelay(true);
      clientSocketBytesReadStart = sock.bytesRead;
      clientSocketBytesWrittenStart = sock.bytesWritten;

      const pumpChunks = async (): Promise<void> => {
        req.flushHeaders();
        for (let i = 0; i < opts.chunks.length; i += 1) {
          const chunk = opts.chunks[i];
          currentSendChunkIndex = i;
          sourceInputBytes += chunk.byteLength;
          cumulativeBytesSent += chunk.byteLength;

          const waitPatch =
            paced && chunk.byteLength > 0 && minCoalesceBytes === 0
              ? new Promise<void>((r) => {
                  patchWaitResolver = r;
                })
              : null;

          await new Promise<void>((r, errCb) => {
            if (settled) {
              r();
              return;
            }
            req.write(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength), (err) =>
              err ? errCb(err) : r(),
            );
          });

          if (waitPatch && !settled) {
            await waitPatch;
          }
        }
        requestEnded = true;
        if (!settled) {
          req.end();
        }
      };

      pumpChunks().catch((err) => failOnce(err, req));
    });
  });
}
