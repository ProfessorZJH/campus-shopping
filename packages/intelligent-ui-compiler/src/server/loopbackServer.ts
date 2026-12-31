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
  CompilerMetrics,
  CompilerSession,
  ResourceLimits,
  TerminationReason,
} from '../types/session.js';

export interface LoopbackServerOptions {
  readonly host?: string;
  readonly port?: number;
  readonly registry?: LoadedComponentRegistry;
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

function formatSsePatchFrame(envelope: BlockPatchEnvelope): {
  frame: string;
  jsonBytes: number;
  totalFrameBytes: number;
  framingOverheadBytes: number;
} {
  const json = JSON.stringify(envelope);
  const jsonBytes = Buffer.byteLength(json, 'utf8');
  const frame = `id: ${envelope.sequence}\nevent: patch\ndata: ${json}\n\n`;
  const totalFrameBytes = Buffer.byteLength(frame, 'utf8');
  return {
    frame,
    jsonBytes,
    totalFrameBytes,
    framingOverheadBytes: totalFrameBytes - jsonBytes,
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

        const emitEnvelopeToSse = (envelope: BlockPatchEnvelope | null): void => {
          if (!envelope) return;
          const tIpc0 = performance.now();
          const formatted = formatSsePatchFrame(envelope);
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
          emitEnvelopeToSse(delta.envelope);
        });

        req.on('end', () => {
          try {
            const finalDelta = session.finish(terminationParam);
            emitEnvelopeToSse(finalDelta.envelope);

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
          session.dispose();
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
          if (delta.envelope) {
            const t0 = performance.now();
            const formatted = formatSsePatchFrame(delta.envelope);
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
          if (delta.envelope) {
            const t0 = performance.now();
            const formatted = formatSsePatchFrame(delta.envelope);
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
        let sseBuffer = '';

        res.on('data', (buf: Buffer) => {
          httpBodyReceivedBytes += buf.byteLength;
          sseBuffer += buf.toString('utf8');

          let sepIdx = sseBuffer.indexOf('\n\n');
          while (sepIdx !== -1) {
            const rawEvent = sseBuffer.slice(0, sepIdx);
            sseBuffer = sseBuffer.slice(sepIdx + 2);
            const rawEventBytes = Buffer.byteLength(rawEvent + '\n\n', 'utf8');

            let eventType = 'message';
            const dataLines: string[] = [];
            for (const line of rawEvent.split('\n')) {
              if (line.startsWith('event:')) {
                eventType = line.slice(6).trim();
              } else if (line.startsWith('data:')) {
                dataLines.push(line.slice(5).trimStart());
              }
            }
            const dataStr = dataLines.join('\n');

            if (eventType === 'patch') {
              const jsonBytes = Buffer.byteLength(dataStr, 'utf8');
              corePatchJsonBytes += jsonBytes;
              sseFramingOverheadBytes += rawEventBytes - jsonBytes;
              httpBodyReceivedBytes += 0;

              const envelope = JSON.parse(dataStr) as BlockPatchEnvelope;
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
                envelopeJsonBytes: jsonBytes,
                sseEventTotalBytes: rawEventBytes,
                consumerCommittedTopNodes: curAst.commitBoundary.committedNodeIds.length,
                consumerCommittedProgramFragments: curManifest.fragments.length,
                consumerResourcePrefetches: curManifest.resources.length,
                relMs: Number((performance.now() - tStart).toFixed(3)),
              });

              if (patchWaitResolver) {
                const fn = patchWaitResolver;
                patchWaitResolver = null;
                fn();
              }
            } else if (eventType === 'metrics') {
              // Do not count the diagnostic `event: metrics` test-harness footer toward patch body bytes
              httpBodyReceivedBytes -= rawEventBytes;
              const parsed = JSON.parse(dataStr) as {
                metrics: CompilerMetrics;
                serverTransport: {
                  preSummaryTcpBytesWritten: number;
                };
              };
              serverMetrics = parsed.metrics;
              serverPreSummaryTcpBytesWritten =
                parsed.serverTransport.preSummaryTcpBytesWritten;
            }

            sepIdx = sseBuffer.indexOf('\n\n');
          }
        });

        res.on('end', () => {
          const sock = req.socket;
          const clientTcpRead = sock
            ? sock.bytesRead - clientSocketBytesReadStart
            : httpBodyReceivedBytes;
          const clientTcpWritten = sock
            ? sock.bytesWritten - clientSocketBytesWrittenStart
            : sourceInputBytes;

          if (!serverMetrics) {
            reject(new Error('Loopback SSE stream ended without metrics summary frame'));
            return;
          }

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
            serverMetrics,
            consumerAst: consumer.exportCanonicalAst(),
            consumerManifest: consumer.exportProgramManifest(),
            timeline,
          });
        });

        res.on('error', reject);
      },
    );

    req.on('error', reject);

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
            req.write(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength), (err) =>
              err ? errCb(err) : r(),
            );
          });

          if (waitPatch) {
            await waitPatch;
          }
        }
        requestEnded = true;
        req.end();
      };

      pumpChunks().catch(reject);
    });
  });
}
