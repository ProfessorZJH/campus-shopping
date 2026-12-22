import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { IncrementalCompilerSession, compileOnce } from '../compiler/index.ts';
import { SCENARIOS, getScenarioById } from '../scenarios/index.ts';
import { EXPERIMENTAL_ASYNC_RESOURCES } from '../scenarios/fixtures.ts';
import { validateWireMessageSize } from '../shared/validator.ts';
import type { AsyncResourcePatch } from '../shared/protocol.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_DIR = path.resolve(__dirname, '../dist');

interface BarrierController {
  streamId: string;
  createdAt: number;
  releasedAt?: number;
  release: () => void;
  promise: Promise<void>;
}

const activeBarriers = new Map<string, BarrierController>();

function createBarrier(streamId: string): BarrierController {
  let releaseFn!: () => void;
  const promise = new Promise<void>((resolve) => {
    releaseFn = () => {
      ctrl.releasedAt = Date.now();
      resolve();
    };
  });
  const ctrl: BarrierController = {
    streamId,
    createdAt: Date.now(),
    release: releaseFn,
    promise,
  };
  activeBarriers.set(streamId, ctrl);
  return ctrl;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

function writeSse(res: ServerResponse, event: string, data: unknown): void {
  if (res.writableEnded) return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function readBody(req: IncomingMessage, maxBytes = 256 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('OVERSIZED_MESSAGE'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

const MIME_MAP: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

function serveStatic(reqUrl: string, res: ServerResponse): boolean {
  if (!fs.existsSync(DIST_DIR)) return false;
  const cleanPath = reqUrl.split('?')[0];
  const rel = cleanPath === '/' ? 'index.html' : cleanPath.replace(/^\/+/, '');
  const full = path.resolve(DIST_DIR, rel);
  if (
    (full !== DIST_DIR && !full.startsWith(DIST_DIR + path.sep)) ||
    !fs.existsSync(full) ||
    fs.statSync(full).isDirectory()
  ) {
    return false;
  }
  const ext = path.extname(full).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME_MAP[ext] ?? 'application/octet-stream',
    'Cache-Control': 'no-cache',
  });
  fs.createReadStream(full).pipe(res);
  return true;
}

export function createExperimentServer(): http.Server {
  return http.createServer(async (req, res) => {
    const urlObj = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = urlObj.pathname;

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
      });
      res.end();
      return;
    }

    if (req.method === 'GET' && pathname === '/api/health') {
      sendJson(res, 200, {
        status: 'ok',
        compilerHost: 'node',
        nodeVersion: process.version,
        activeBarriers: activeBarriers.size,
      });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/scenarios') {
      sendJson(res, 200, {
        scenarios: SCENARIOS.map((s) => ({
          id: s.id,
          number: s.number,
          title: s.title,
          category: s.category,
          description: s.description,
          source: s.source,
          hasBarrier: typeof s.hasBarrierAfterBatch === 'number',
        })),
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/compile') {
      try {
        const raw = await readBody(req);
        const sizeCheck = validateWireMessageSize(raw);
        if (!sizeCheck.ok) {
          sendJson(res, 413, { error: sizeCheck.code, message: sizeCheck.reason });
          return;
        }
        const body = JSON.parse(raw) as { messageId?: string; source?: string };
        const messageId = body.messageId ?? `msg-${Date.now()}`;
        const source = typeof body.source === 'string' ? body.source : '';
        const update = compileOnce(messageId, source);
        sendJson(res, 200, update);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const status = msg.startsWith('OVERSIZED_MESSAGE') ? 413 : 400;
        sendJson(res, status, { error: 'COMPILE_ERROR', message: msg });
      }
      return;
    }

    const releaseMatch = /^\/api\/stream\/([^/]+)\/release$/.exec(pathname);
    if (req.method === 'POST' && releaseMatch) {
      const streamId = decodeURIComponent(releaseMatch[1]);
      const barrier = activeBarriers.get(streamId);
      if (!barrier) {
        sendJson(res, 404, { error: 'BARRIER_NOT_FOUND', streamId });
        return;
      }
      barrier.release();
      activeBarriers.delete(streamId);
      sendJson(res, 200, { released: true, streamId, releasedAt: barrier.releasedAt });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/stream') {
      const scenarioId = urlObj.searchParams.get('scenario') ?? 'streaming-state-preservation';
      const streamId = urlObj.searchParams.get('streamId') ?? `stream-${Date.now()}`;
      const messageId = urlObj.searchParams.get('messageId') ?? `msg-${streamId}`;
      const useBarrier = urlObj.searchParams.get('barrier') !== 'false';
      const chunkDelayMs = Math.min(2000, Math.max(0, Number(urlObj.searchParams.get('chunkDelayMs') ?? '30')));
      const componentDelayMs = Math.min(2000, Math.max(0, Number(urlObj.searchParams.get('componentDelayMs') ?? '0')));
      const completionDelayMs = Math.min(2000, Math.max(0, Number(urlObj.searchParams.get('completionDelayMs') ?? String(chunkDelayMs))));
      const asyncLatencyOverride = urlObj.searchParams.get('asyncLatencyMs');
      const asyncLatencyMs = asyncLatencyOverride !== null ? Math.min(2000, Math.max(0, Number(asyncLatencyOverride))) : null;

      const scenario = getScenarioById(scenarioId);
      if (!scenario) {
        sendJson(res, 404, { error: 'SCENARIO_NOT_FOUND', scenarioId });
        return;
      }

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'Access-Control-Allow-Origin': '*',
      });

      let closed = false;
      req.on('close', () => {
        closed = true;
        const b = activeBarriers.get(streamId);
        if (b) {
          b.release();
          activeBarriers.delete(streamId);
        }
      });

      const session = new IncrementalCompilerSession(messageId);
      const batches =
        scenario.batches && scenario.batches.length > 0
          ? scenario.batches
          : [scenario.source];
      const triggeredAsyncIds = new Set<string>();
      const asyncTasks: Promise<void>[] = [];

      writeSse(res, 'stream_open', {
        streamId,
        messageId,
        scenarioId,
        totalBatches: batches.length,
        useBarrier,
        componentDelayMs,
        completionDelayMs,
        serverTimestamp: Date.now(),
      });

      try {
        for (let i = 0; i < batches.length; i++) {
          if (closed) break;
          const isLast = i === batches.length - 1;
          const update = session.push(batches[i], isLast);
          writeSse(res, 'program_update', {
            ...update,
            batchIndex: i,
            serverTimestamp: Date.now(),
          });

          // Kick off async resource pre-fetch as soon as compiler detects <AsyncResource>
          for (const ar of update.asyncResources) {
            if (triggeredAsyncIds.has(ar.resourceId)) continue;
            triggeredAsyncIds.add(ar.resourceId);
            const task = (async () => {
              const fixture = EXPERIMENTAL_ASYNC_RESOURCES[ar.resourceId] ?? {
                title: `Async Resource (${ar.resourceId})`,
                summary: `Resolved query "${ar.query}" asynchronously on server.`,
                source: 'experimental-async-fixture',
                latencyMs: 80,
              };
              const waitMs = asyncLatencyMs !== null ? asyncLatencyMs : fixture.latencyMs;
              if (waitMs > 0) await delay(waitMs);
              if (closed || res.writableEnded) return;
              const patch: AsyncResourcePatch = {
                protocolVersion: update.protocolVersion,
                messageId,
                resourceId: ar.resourceId,
                resourceVersion: 1,
                minProgramVersion: update.programVersion,
                status: 'ready',
                data: {
                  title: fixture.title,
                  summary: fixture.summary,
                  source: fixture.source,
                },
              };
              writeSse(res, 'async_resource_patch', {
                ...patch,
                serverTimestamp: Date.now(),
              });
            })();
            asyncTasks.push(task);
          }

          if (!isLast) {
            if (useBarrier && scenario.hasBarrierAfterBatch === i) {
              const barrier = createBarrier(streamId);
              writeSse(res, 'barrier_waiting', {
                streamId,
                messageId,
                afterBatch: i,
                programVersion: update.programVersion,
                serverTimestamp: Date.now(),
              });
              await barrier.promise;
              if (closed) break;
              writeSse(res, 'barrier_released', {
                streamId,
                messageId,
                serverTimestamp: Date.now(),
              });
            } else {
              const d = i === 0 && batches.length >= 3 ? componentDelayMs : completionDelayMs;
              if (d > 0) await delay(d);
            }
          }
        }

        if (!closed && asyncTasks.length > 0) {
          await Promise.all(asyncTasks);
        }

        if (!closed) {
          writeSse(res, 'completed', {
            streamId,
            messageId,
            finalVersion: session.version,
            serverTimestamp: Date.now(),
          });
          res.end();
        }
      } catch (err) {
        if (!closed) {
          writeSse(res, 'error', {
            messageId,
            message: err instanceof Error ? err.message : String(err),
          });
          res.end();
        }
      }
      return;
    }

    if (req.method === 'GET' && serveStatic(req.url ?? '/', res)) {
      return;
    }

    sendJson(res, 404, { error: 'NOT_FOUND', path: pathname });
  });
}

// Start server when executed directly
const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const port = Number(process.env.PORT ?? '4188');
  const host = process.env.HOST ?? '127.0.0.1';
  const server = createExperimentServer();
  server.listen(port, host, () => {
    console.log(`[iui-compiler-server] listening on http://${host}:${port}`);
  });
  const shutdown = () => {
    server.close(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
