/**
 * Standalone Phase 02 Server-side Incremental Compile Service (Node 22 built-in HTTP + SSE).
 *
 * Security invariants:
 * - Server ONLY parses, AST-validates, transforms, and emits `ProgramUpdate` / `BlockDeltaUpdate`.
 * - Server NEVER executes model-authored JavaScript (`executesModelJs: false`).
 * - Each streaming request owns an isolated `IncrementalCompilerSession` scoped to one
 *   unambiguous 5-field `StateIdentity` (zero cross-tenant or cross-message cache sharing).
 * - Cleans up & disposes sessions on completion, cancel, disconnect, or timeout.
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  createStateIdentity,
  validateStateIdentity,
  type StateIdentity,
} from '../protocol/index.ts';
import {
  compileCompleteSource,
  IncrementalCompilerSession,
  staticVerifyCompiledProgram,
} from '../compiler/index.ts';
import { PHASE02_STREAMING_EXAMPLES } from '../examples/streaming.ts';
import { GenerationSessionService } from './generationService.ts';
import { ProviderStreamError } from './providers.ts';
import type { GenerationStartRequest } from '../generation/sessionProtocol.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_DIR = path.resolve(__dirname, '../dist');

const MAX_BODY_BYTES = 128 * 1024;
const MAX_CONCURRENT_SESSIONS = 64;
const MAX_INFLIGHT_COMPILES = 32;
const SESSION_TIMEOUT_MS = 120_000;

function isLoopbackOrigin(origin: string | undefined): boolean {
  if (!origin) return false;
  return /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(origin);
}

function verifyServiceKey(expected: string, supplied: string | string[] | undefined): boolean {
  if (!expected) return true;
  if (typeof supplied !== 'string' || !supplied.trim()) return false;
  const a = Buffer.from(expected, 'utf-8');
  const b = Buffer.from(supplied.trim(), 'utf-8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export interface CompileStreamRequest {
  identity?: StateIdentity;
  source: string;
  chunkMode?: 'model' | 'semantic' | 'random' | 'char';
  charsPerChunk?: number;
  delayMs?: number;
  coalesceMs?: number;
  transport?: 'delta' | 'full';
  barrierMarker?: string;
}

interface ActiveSessionEntry {
  id: string;
  compiler: IncrementalCompilerSession;
  abortController: AbortController;
  releaseBarrier: (() => void) | null;
  timeoutTimer: ReturnType<typeof setTimeout>;
  closed: boolean;
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

function sendJson(res: http.ServerResponse, status: number, payload: unknown, origin?: string): void {
  const body = JSON.stringify(payload);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  };
  if (isLoopbackOrigin(origin)) {
    headers['Access-Control-Allow-Origin'] = origin!;
    headers['Access-Control-Allow-Headers'] = 'Content-Type, X-Service-Key, Last-Event-ID';
    headers['Access-Control-Allow-Methods'] = 'GET,POST,OPTIONS';
    headers['Vary'] = 'Origin';
  }
  res.writeHead(status, headers);
  res.end(body);
}

function writeSse(res: http.ServerResponse, event: string, data: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error(`OVERSIZED_MESSAGE: Request body exceeds ${MAX_BODY_BYTES} bytes.`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf-8');
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(new Error('INVALID_JSON: Failed to parse JSON request body.'));
      }
    });
    req.on('error', reject);
  });
}

export function splitIntoChunks(
  source: string,
  chunkMode: CompileStreamRequest['chunkMode'] = 'model',
  charsPerChunk = 18,
): string[] {
  if (!source) return [];
  if (chunkMode === 'char') {
    // Split by Unicode codepoint (never corrupting surrogate pairs)
    return Array.from(source);
  }
  if (chunkMode === 'semantic') {
    const lines = source.split(/(\n)/);
    const out: string[] = [];
    let buf = '';
    for (const part of lines) {
      buf += part;
      if (part === '\n' && buf.length >= Math.max(12, charsPerChunk)) {
        out.push(buf);
        buf = '';
      }
    }
    if (buf) out.push(buf);
    return out;
  }
  if (chunkMode === 'random') {
    // Deterministic pseudo-random sizes for reproducible testing
    const chars = Array.from(source);
    const out: string[] = [];
    let seed = 0x51a7beef;
    let i = 0;
    while (i < chars.length) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const size = 1 + (seed % Math.max(4, charsPerChunk * 2));
      out.push(chars.slice(i, i + size).join(''));
      i += size;
    }
    return out;
  }
  // 'model' mode: natural token-like chunks (~charsPerChunk codepoints)
  const chars = Array.from(source);
  const step = Math.max(1, Math.min(200, charsPerChunk));
  const out: string[] = [];
  for (let i = 0; i < chars.length; i += step) {
    out.push(chars.slice(i, i + step).join(''));
  }
  return out;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(t);
      resolve();
    };
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export interface CompileServerHandle {
  server: http.Server;
  url: string;
  port: number;
  getStats: () => { activeSessions: number; totalCreated: number; totalDisposed: number };
  close: () => Promise<void>;
}

export function createCompileServer(options?: {
  generationService?: GenerationSessionService;
  serviceKey?: string;
}): {
  server: http.Server;
  generationService: GenerationSessionService;
  getStats: () => { activeSessions: number; totalCreated: number; totalDisposed: number; inflightCompiles: number };
  cleanupAll: () => void;
} {
  const activeSessions = new Map<string, ActiveSessionEntry>();
  const generationService = options?.generationService ?? new GenerationSessionService();
  const expectedServiceKey = (
    options?.serviceKey ??
    process.env.GENUI_SERVICE_KEY ??
    process.env.IUI_COMPILER_SERVICE_KEY ??
    ''
  ).trim();
  let totalCreated = 0;
  let totalDisposed = 0;
  let inflightCompiles = 0;

  function disposeSession(entry: ActiveSessionEntry): void {
    if (entry.closed) return;
    entry.closed = true;
    clearTimeout(entry.timeoutTimer);
    if (entry.releaseBarrier) {
      const fn = entry.releaseBarrier;
      entry.releaseBarrier = null;
      fn();
    }
    entry.abortController.abort();
    entry.compiler.dispose();
    if (activeSessions.delete(entry.id)) {
      totalDisposed += 1;
    }
  }

  function cleanupAll(): void {
    for (const entry of Array.from(activeSessions.values())) {
      disposeSession(entry);
    }
    generationService.disposeAll();
  }

  function serveStatic(reqPath: string, res: http.ServerResponse): boolean {
    if (!fs.existsSync(DIST_DIR)) return false;
    const clean = reqPath === '/' ? '/index.html' : reqPath.split('?')[0];
    const resolved = path.resolve(DIST_DIR, `.${clean}`);
    if (!resolved.startsWith(DIST_DIR) || !fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
      return false;
    }
    const ext = path.extname(resolved).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream',
      'Content-Security-Policy':
        "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' http://127.0.0.1:* ws://127.0.0.1:*; object-src 'none'; base-uri 'none';",
    });
    fs.createReadStream(resolved).pipe(res);
    return true;
  }

  const server = http.createServer(async (req, res) => {
    const method = req.method ?? 'GET';
    const urlPath = (req.url ?? '/').split('?')[0];
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;

    if (method === 'OPTIONS') {
      const corsHeaders: Record<string, string> = {};
      if (isLoopbackOrigin(origin)) {
        corsHeaders['Access-Control-Allow-Origin'] = origin!;
        corsHeaders['Access-Control-Allow-Headers'] = 'Content-Type, X-Service-Key, Last-Event-ID';
        corsHeaders['Access-Control-Allow-Methods'] = 'GET,POST,OPTIONS';
        corsHeaders['Vary'] = 'Origin';
      }
      res.writeHead(204, corsHeaders);
      res.end();
      return;
    }

    if (method === 'GET' && urlPath === '/api/health') {
      sendJson(
        res,
        200,
        {
          ok: true,
          service: 'genui-incremental-compiler',
          executesModelJs: false,
          authEnabled: Boolean(expectedServiceKey),
          activeSessions: activeSessions.size,
          inflightCompiles,
          totalCreatedSessions: totalCreated,
          totalDisposedSessions: totalDisposed,
        },
        origin,
      );
      return;
    }

    if (
      (urlPath.startsWith('/api/compile/') || urlPath.startsWith('/api/generate/')) &&
      !verifyServiceKey(expectedServiceKey, req.headers['x-service-key'])
    ) {
      sendJson(
        res,
        401,
        {
          ok: false,
          errorCode: 'UNAUTHORIZED',
          message: 'Missing or invalid X-Service-Key.',
        },
        origin,
      );
      return;
    }

    if (method === 'GET' && urlPath === '/api/generate/config') {
      sendJson(res, 200, generationService.getPublicConfig());
      return;
    }

    if (method === 'POST' && urlPath === '/api/generate/start') {
      try {
        const body = (await readJsonBody(req)) as GenerationStartRequest;
        const summary = generationService.startSession(body);
        sendJson(res, 201, { ok: true, session: summary });
      } catch (err) {
        if (err instanceof ProviderStreamError) {
          const status =
            err.code === 'MAX_SESSIONS_EXCEEDED'
              ? 429
              : err.code === 'PROVIDER_UNCONFIGURED'
                ? 503
                : 400;
          sendJson(res, status, { ok: false, errorCode: err.code, message: err.message });
          return;
        }
        sendJson(res, 400, {
          ok: false,
          errorCode: 'INTERNAL_ERROR',
          message: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    const genStreamMatch = /^\/api\/generate\/stream\/([A-Za-z0-9-]+)$/.exec(urlPath);
    if (method === 'GET' && genStreamMatch) {
      const fullUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      const queryAfter = Number(fullUrl.searchParams.get('afterSeq') ?? '0');
      const headerLastId = Number(req.headers['last-event-id'] ?? '0');
      const afterSeq = Math.max(
        0,
        Number.isFinite(queryAfter) ? Math.floor(queryAfter) : 0,
        Number.isFinite(headerLastId) ? Math.floor(headerLastId) : 0,
      );
      const forceSnapshot = fullUrl.searchParams.get('resync') === '1';
      const attached = generationService.attachSubscriber(genStreamMatch[1], res, afterSeq, {
        forceSnapshot,
        origin,
      });
      if (!attached) {
        sendJson(res, 404, { ok: false, errorCode: 'SESSION_NOT_FOUND', message: 'Generation session not found.' });
      }
      return;
    }

    const genSessionMatch = /^\/api\/generate\/session\/([A-Za-z0-9-]+)$/.exec(urlPath);
    if (method === 'GET' && genSessionMatch) {
      const debug = generationService.getSessionDebug(genSessionMatch[1]);
      if (!debug) {
        sendJson(res, 404, { ok: false, errorCode: 'SESSION_NOT_FOUND', message: 'Generation session not found.' });
        return;
      }
      sendJson(res, 200, { ok: true, ...debug });
      return;
    }

    const genCancelMatch = /^\/api\/generate\/cancel\/([A-Za-z0-9-]+)$/.exec(urlPath);
    if (method === 'POST' && genCancelMatch) {
      const summary = generationService.cancelSession(genCancelMatch[1]);
      if (!summary) {
        sendJson(res, 404, { ok: false, errorCode: 'SESSION_NOT_FOUND', message: 'Generation session not found.' });
        return;
      }
      sendJson(res, 200, { ok: true, session: summary });
      return;
    }

    if (method === 'GET' && urlPath === '/api/examples') {
      sendJson(res, 200, { examples: PHASE02_STREAMING_EXAMPLES }, origin);
      return;
    }

    if (method === 'POST' && urlPath === '/api/compile/session/push') {
      if (inflightCompiles >= MAX_INFLIGHT_COMPILES) {
        sendJson(res, 429, { errorCode: 'COMPILER_BUSY', message: 'Compiler concurrency limit reached.' }, origin);
        return;
      }
      inflightCompiles += 1;
      try {
        const body = (await readJsonBody(req)) as {
          sessionId?: string;
          identity?: StateIdentity;
          chunk?: string;
          isFinal?: boolean;
          sourceRevision?: number;
        };
        const rawSessionId = typeof body.sessionId === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(body.sessionId)
          ? body.sessionId
          : crypto.randomUUID();
        let entry = activeSessions.get(rawSessionId);
        if (!entry) {
          if (activeSessions.size >= MAX_CONCURRENT_SESSIONS) {
            sendJson(res, 429, { errorCode: 'MAX_SESSIONS_EXCEEDED', message: `Active session cap (${MAX_CONCURRENT_SESSIONS}) reached.` }, origin);
            return;
          }
          const identityCheck = body.identity
            ? validateStateIdentity(body.identity)
            : { ok: true as const, value: createStateIdentity({ conversationId: 'guide', messageId: `msg-${crypto.randomUUID().slice(0, 8)}`, instanceId: 'iui-1' }) };
          if (!identityCheck.ok) {
            sendJson(res, 400, { errorCode: identityCheck.code, message: identityCheck.reason }, origin);
            return;
          }
          const abortController = new AbortController();
          const compiler = new IncrementalCompilerSession(identityCheck.value, {
            signal: abortController.signal,
          });
          entry = {
            id: rawSessionId,
            compiler,
            abortController,
            releaseBarrier: null,
            timeoutTimer: setTimeout(() => {
              disposeSession(entry!);
            }, SESSION_TIMEOUT_MS),
            closed: false,
          };
          activeSessions.set(rawSessionId, entry);
          totalCreated += 1;
        }
        const chunk = typeof body.chunk === 'string' ? body.chunk : '';
        const isFinal = Boolean(body.isFinal);
        const result = entry.compiler.pushChunk(chunk, isFinal, body.sourceRevision);
        const staticVerify =
          isFinal && result.program?.code
            ? staticVerifyCompiledProgram(result.program.code)
            : null;
        const payload = {
          sessionId: entry.id,
          program: result.program,
          delta: result.delta,
          diagnostics: result.diagnostics,
          preservedLastValid: result.preservedLastValid,
          completed: isFinal,
          staticVerify,
        };
        if (isFinal) {
          disposeSession(entry);
        }
        sendJson(res, 200, payload, origin);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        sendJson(res, 400, { errorCode: 'COMPILE_ERROR', message: msg }, origin);
      } finally {
        inflightCompiles = Math.max(0, inflightCompiles - 1);
      }
      return;
    }

    if (method === 'POST' && urlPath === '/api/compile/session/dispose') {
      try {
        const body = (await readJsonBody(req)) as { sessionId?: string };
        const sid = typeof body.sessionId === 'string' ? body.sessionId : '';
        const entry = activeSessions.get(sid);
        if (entry) disposeSession(entry);
        sendJson(res, 200, { ok: true, sessionId: sid }, origin);
      } catch (err) {
        sendJson(res, 400, { ok: false, message: err instanceof Error ? err.message : String(err) }, origin);
      }
      return;
    }

    if (method === 'POST' && urlPath === '/api/compile/session/verify') {
      if (inflightCompiles >= MAX_INFLIGHT_COMPILES) {
        sendJson(res, 429, { ok: false, errorCode: 'COMPILER_BUSY', message: 'Compiler concurrency limit reached.' }, origin);
        return;
      }
      inflightCompiles += 1;
      try {
        const body = (await readJsonBody(req)) as {
          program?: { code?: unknown };
        };
        if (!body.program || typeof body.program !== 'object' || typeof body.program.code !== 'string') {
          sendJson(res, 400, { ok: false, errorCode: 'INVALID_PROTOCOL_ENVELOPE', message: 'program.code is required' }, origin);
          return;
        }
        // Pure static AST & lexical scope verification (ZERO server-side JS execution; executesModelJs=false)
        const verify = staticVerifyCompiledProgram(body.program.code);
        sendJson(
          res,
          200,
          {
            ok: verify.ok,
            errorCode: verify.errorCode,
            message: verify.message,
            nodeCount: verify.nodeCallCount,
            warnings: verify.issues.filter((i) => i.severity === 'warning').map((i) => i.message),
            issues: verify.issues,
            executionMs: verify.executionMs,
            executesModelJs: false,
          },
          origin,
        );
      } catch (err) {
        sendJson(
          res,
          200,
          {
            ok: false,
            errorCode: 'VERIFY_CRASH',
            message: err instanceof Error ? err.message : String(err),
            executesModelJs: false,
          },
          origin,
        );
      } finally {
        inflightCompiles = Math.max(0, inflightCompiles - 1);
      }
      return;
    }

    if (method === 'POST' && urlPath === '/api/compile/once') {
      if (inflightCompiles >= MAX_INFLIGHT_COMPILES) {
        sendJson(res, 429, { errorCode: 'COMPILER_BUSY', message: 'Compiler concurrency limit reached.' }, origin);
        return;
      }
      inflightCompiles += 1;
      try {
        const body = (await readJsonBody(req)) as Partial<CompileStreamRequest>;
        if (typeof body.source !== 'string') {
          sendJson(res, 400, { errorCode: 'INVALID_PROTOCOL_ENVELOPE', message: 'source must be a string' }, origin);
          return;
        }
        const identity = body.identity
          ? (() => {
              const check = validateStateIdentity(body.identity);
              if (!check.ok) throw new Error(`${check.code}: ${check.reason}`);
              return check.value;
            })()
          : createStateIdentity({ conversationId: 'once', messageId: `msg-${crypto.randomUUID().slice(0, 8)}` });
        const result = compileCompleteSource({
          protocolVersion: 'genui-proto/1.0.0',
          identity,
          sourceId: `src-${Date.now()}`,
          revision: 1,
          format: 'genui-mdx/1.0',
          content: body.source,
          completed: true,
        });
        sendJson(res, 200, {
          program: result.program,
          delta: result.delta,
          diagnostics: result.diagnostics,
          preservedLastValid: result.preservedLastValid,
        }, origin);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        sendJson(res, 400, { errorCode: 'COMPILE_ERROR', message: msg }, origin);
      } finally {
        inflightCompiles = Math.max(0, inflightCompiles - 1);
      }
      return;
    }

    const snapshotMatch = /^\/api\/compile\/snapshot\/([A-Za-z0-9-]+)$/.exec(urlPath);
    if (method === 'GET' && snapshotMatch) {
      const entry = activeSessions.get(snapshotMatch[1]);
      if (!entry) {
        sendJson(res, 404, { ok: false, message: 'Session not found' });
        return;
      }
      const snapshot = entry.compiler.createSnapshotDelta();
      if (!snapshot) {
        sendJson(res, 404, { ok: false, message: 'No committed snapshot yet' });
        return;
      }
      sendJson(res, 200, { ok: true, snapshot });
      return;
    }

    const barrierMatch = /^\/api\/compile\/barrier\/([A-Za-z0-9-]+)$/.exec(urlPath);
    if (method === 'POST' && barrierMatch) {
      const entry = activeSessions.get(barrierMatch[1]);
      if (!entry) {
        sendJson(res, 404, { ok: false, message: 'Session not found' });
        return;
      }
      if (entry.releaseBarrier) {
        const fn = entry.releaseBarrier;
        entry.releaseBarrier = null;
        fn();
      }
      sendJson(res, 200, { ok: true, sessionId: entry.id });
      return;
    }

    const cancelMatch = /^\/api\/compile\/cancel\/([A-Za-z0-9-]+)$/.exec(urlPath);
    if (method === 'POST' && cancelMatch) {
      const entry = activeSessions.get(cancelMatch[1]);
      if (!entry) {
        sendJson(res, 404, { ok: false, message: 'Session not found' });
        return;
      }
      entry.compiler.cancel();
      entry.abortController.abort();
      sendJson(res, 200, { ok: true, sessionId: entry.id });
      return;
    }

    if (method === 'POST' && urlPath === '/api/compile/stream') {
      if (activeSessions.size >= MAX_CONCURRENT_SESSIONS) {
        sendJson(res, 429, { errorCode: 'MAX_SESSIONS_EXCEEDED', message: `Active session cap (${MAX_CONCURRENT_SESSIONS}) reached.` });
        return;
      }
      let body: CompileStreamRequest;
      try {
        body = (await readJsonBody(req)) as CompileStreamRequest;
      } catch (err) {
        sendJson(res, 400, { errorCode: 'INVALID_PROTOCOL_ENVELOPE', message: err instanceof Error ? err.message : String(err) });
        return;
      }
      if (typeof body.source !== 'string') {
        sendJson(res, 400, { errorCode: 'INVALID_PROTOCOL_ENVELOPE', message: 'source must be a string' });
        return;
      }
      const identityCheck = body.identity
        ? validateStateIdentity(body.identity)
        : { ok: true as const, value: createStateIdentity({ conversationId: 'stream', messageId: `msg-${crypto.randomUUID().slice(0, 8)}` }) };
      if (!identityCheck.ok) {
        sendJson(res, 400, { errorCode: identityCheck.code, message: identityCheck.reason });
        return;
      }

      const sessionId = crypto.randomUUID();
      const abortController = new AbortController();
      const compiler = new IncrementalCompilerSession(identityCheck.value, {
        signal: abortController.signal,
      });

      const entry: ActiveSessionEntry = {
        id: sessionId,
        compiler,
        abortController,
        releaseBarrier: null,
        timeoutTimer: setTimeout(() => {
          disposeSession(entry);
        }, SESSION_TIMEOUT_MS),
        closed: false,
      };
      activeSessions.set(sessionId, entry);
      totalCreated += 1;

      const sseHeaders: Record<string, string> = {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      };
      if (isLoopbackOrigin(origin)) {
        sseHeaders['Access-Control-Allow-Origin'] = origin!;
        sseHeaders['Vary'] = 'Origin';
      }
      res.writeHead(200, sseHeaders);

      res.on('close', () => {
        disposeSession(entry);
      });

      const transport = body.transport === 'full' ? 'full' : 'delta';
      const chunkMode = body.chunkMode ?? 'model';
      const charsPerChunk = Math.max(1, Math.min(200, Number(body.charsPerChunk ?? 18)));
      const delayMs = Math.max(0, Math.min(2000, Number(body.delayMs ?? 25)));
      const coalesceMs = Math.max(0, Math.min(500, Number(body.coalesceMs ?? 0)));

      writeSse(res, 'session', {
        sessionId,
        identity: compiler.identity,
        transport,
        chunkMode,
        charsPerChunk,
        delayMs,
        coalesceMs,
        executesModelJs: false,
      });

      const segments =
        body.barrierMarker && body.source.includes(body.barrierMarker)
          ? (() => {
              const idx = body.source.indexOf(body.barrierMarker);
              return [
                body.source.slice(0, idx),
                body.source.slice(idx + body.barrierMarker.length),
              ];
            })()
          : [body.source];

      let emittedAny = false;
      let pendingCoalesce = '';
      let lastFlushAt = Date.now();

      try {
        for (let segIdx = 0; segIdx < segments.length; segIdx++) {
          const isLastSegment = segIdx === segments.length - 1;
          const chunks = splitIntoChunks(segments[segIdx], chunkMode, charsPerChunk);

          for (let ci = 0; ci < chunks.length; ci++) {
            if (abortController.signal.aborted || entry.closed) break;
            const chunk = chunks[ci];
            const isSegmentEnd = ci === chunks.length - 1;
            const isFinal = isLastSegment && isSegmentEnd;

            writeSse(res, 'source_chunk', { chunk, segmentIndex: segIdx, isFinal });

            pendingCoalesce += chunk;
            const shouldFlush =
              isFinal ||
              isSegmentEnd ||
              coalesceMs <= 0 ||
              Date.now() - lastFlushAt >= coalesceMs;

            if (shouldFlush) {
              const pushed = compiler.pushChunk(pendingCoalesce, isFinal);
              pendingCoalesce = '';
              lastFlushAt = Date.now();
              emittedAny = true;

              if (pushed.diagnostics.some((d) => d.severity === 'error' || d.severity === 'warning')) {
                writeSse(res, 'diagnostic', {
                  diagnostics: pushed.diagnostics,
                  preservedLastValid: pushed.preservedLastValid,
                });
              }

              if (transport === 'delta') {
                if (pushed.delta.ops.length > 0 || pushed.preservedLastValid || isFinal) {
                  writeSse(res, 'delta', pushed.delta);
                }
              } else {
                writeSse(res, 'program', pushed.program);
              }
            }

            if (!isFinal && delayMs > 0) {
              await sleep(delayMs, abortController.signal);
            }
          }

          if (abortController.signal.aborted || entry.closed) break;

          // Hold deterministic barrier between segment 0 and segment 1 until client releases it
          if (!isLastSegment) {
            writeSse(res, 'barrier', {
              sessionId,
              segmentIndex: segIdx,
              message: 'Stream paused at barrier for mid-stream interaction.',
            });
            await new Promise<void>((resolve) => {
              if (abortController.signal.aborted || entry.closed) {
                resolve();
                return;
              }
              entry.releaseBarrier = resolve;
            });
          }
        }

        if (abortController.signal.aborted) {
          writeSse(res, 'cancelled', {
            sessionId,
            metrics: compiler.metrics,
          });
        } else {
          if (!emittedAny) {
            const empty = compiler.pushChunk('', true);
            writeSse(res, transport === 'delta' ? 'delta' : 'program', transport === 'delta' ? empty.delta : empty.program);
          }
          writeSse(res, 'done', {
            sessionId,
            metrics: compiler.metrics,
          });
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (abortController.signal.aborted || msg.includes('SESSION_CANCELLED')) {
          writeSse(res, 'cancelled', { sessionId, metrics: compiler.metrics });
        } else {
          writeSse(res, 'error', { sessionId, message: msg });
        }
      } finally {
        disposeSession(entry);
        if (!res.writableEnded && !res.destroyed) res.end();
      }
      return;
    }

    if (serveStatic(urlPath, res)) return;
    sendJson(res, 404, { errorCode: 'NOT_FOUND', message: `Route ${method} ${urlPath} not found` });
  });

  return {
    server,
    generationService,
    getStats: () => ({ activeSessions: activeSessions.size, totalCreated, totalDisposed, inflightCompiles }),
    cleanupAll,
  };
}

export async function startCompileServer(
  port = 4192,
  host = '127.0.0.1',
  options?: { serviceKey?: string },
): Promise<CompileServerHandle> {
  const { server, getStats, cleanupAll } = createCompileServer(options);
  await new Promise<void>((resolve) => {
    server.listen(port, host, () => resolve());
  });
  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  return {
    server,
    url: `http://${host}:${actualPort}`,
    port: actualPort,
    getStats,
    close: async () => {
      cleanupAll();
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}

// Run standalone when invoked directly (`node --import tsx server/index.ts`)
const isEntry =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) {
  const port = Number(process.env.GENUI_COMPILE_PORT || 4192);
  const host = process.env.GENUI_COMPILE_HOST || '127.0.0.1';
  startCompileServer(port, host).then((handle) => {
    console.log(`[genui-compile-server] listening on ${handle.url} (executesModelJs=false)`);
    const shutdown = async () => {
      await handle.close();
      process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  });
}
