/**
 * Phase 06 Early-Interaction Velocity Matrix (`burst`, `normal`, `slow`).
 *
 * Explicitly separates and reports ALL 4 timestamps across 3 streaming speeds:
 *   1. `uiFirstCapableMs`   — server-side time when UI with interactive controls first compiled
 *   2. `clickedAtMs`        — Playwright automation time when real action began
 *   3. `correctResultAtMs`  — time when verified business result appeared in DOM
 *   4. `serverFinishedAtMs` — authoritative server terminal time (`totalMs`)
 *
 * Does NOT modify default production timing and does NOT drop failed samples!
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createStateIdentity } from '../protocol/index.ts';
import { GenerationSessionService } from '../server/generationService.ts';
import { createCompileServer } from '../server/index.ts';
import { PHASE06_EVAL_TASKS } from '../eval/dataset.ts';
import { RECORDED_REPLAY_TRACES } from '../eval/recordings.ts';

const genuiDir = process.cwd();
const outDir = path.resolve(genuiDir, '..', 'var', 'verify', 'genui-rebuild-phase-06');
fs.mkdirSync(outDir, { recursive: true });
const distDir = path.join(genuiDir, 'dist');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm',
  '.json': 'application/json',
};

const RATES = [
  { name: 'burst', chunkDelayMs: 1 },
  { name: 'normal', chunkDelayMs: 20 },
  { name: 'slow', chunkDelayMs: 60 },
];

const interactiveTraces = RECORDED_REPLAY_TRACES.filter((t) => {
  const task = PHASE06_EVAL_TASKS.find((x) => x.id === t.taskId);
  return task?.oracle.expectsInteractiveUi;
});

async function runRate(rate) {
  const service = new GenerationSessionService({
    mockProvider: {
      identity: { kind: 'mock-test', name: 'mock-fault-injector', model: `rate-${rate.name}/1.0`, baseUrlRedacted: 'local://rate' },
      async *streamChat(input) {
        const traceId = input.messages[input.messages.length - 1]?.content || '';
        const trace = RECORDED_REPLAY_TRACES.find((t) => t.id === traceId);
        if (!trace) throw new Error(`unknown trace ${traceId}`);
        for (let i = 0; i < trace.source.length; i += trace.chunkSize) {
          yield { kind: 'content', text: trace.source.slice(i, i + trace.chunkSize) };
          await new Promise((r) => setTimeout(r, rate.chunkDelayMs));
        }
        yield { kind: 'done', finishReason: 'stop' };
      },
    },
  });

  const { server } = createCompileServer({ generationService: service });
  const orig = server.listeners('request');
  server.removeAllListeners('request');
  server.on('request', (req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    if (u.pathname === '/__p06/start') {
      const traceId = u.searchParams.get('traceId') || '';
      const id = createStateIdentity({ conversationId: `rate-${rate.name}`, messageId: `${traceId}-${Date.now()}` });
      const s = service.startSession({ identity: id, prompt: traceId, providerMode: 'mock', coalesceMs: 35 });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ sessionId: s.sessionId }));
      return;
    }
    if (u.pathname === '/' || (!u.pathname.startsWith('/api/') && u.pathname !== '/health' && fs.existsSync(path.join(distDir, u.pathname === '/' ? 'index.html' : u.pathname)))) {
      const file = path.join(distDir, u.pathname === '/' ? 'index.html' : u.pathname);
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
      fs.createReadStream(file).pipe(res);
      return;
    }
    for (const l of orig) l.call(server, req, res);
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const tasks = interactiveTraces.map((tr) => {
    const task = PHASE06_EVAL_TASKS.find((t) => t.id === tr.taskId);
    return { ...task, traceId: tr.id };
  });
  const tasksTmp = path.join(outDir, `_rate_tasks_${rate.name}.json`);
  const rowsTmp = path.join(outDir, `_rate_rows_${rate.name}.json`);
  fs.writeFileSync(tasksTmp, JSON.stringify(tasks, null, 2), 'utf8');

  try {
    await new Promise((resolve, reject) => {
      const p = spawn('python', [
        path.join(genuiDir, 'e2e', 'phase06_browser_runner.py'),
        '--base-url', baseUrl,
        '--tasks-json', tasksTmp,
        '--out-json', rowsTmp,
        '--mode', 'recorded_replay',
        '--model', `rate-${rate.name}/1.0`,
        '--provider', 'local-rate-matrix',
        '--timeout-s', '60',
      ], { cwd: genuiDir, stdio: ['ignore', 'inherit', 'inherit'] });
      p.on('error', reject);
      p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`exit ${code}`))));
    });
    const rows = JSON.parse(fs.readFileSync(rowsTmp, 'utf8'));
    return {
      rate: rate.name,
      chunkDelayMs: rate.chunkDelayMs,
      total: rows.length,
      earlyInteractiveCount: rows.filter((r) => r.preFinishInteractive === true).length,
      passCount: rows.filter((r) => r.status === 'PASS').length,
      rows: rows.map((r) => ({
        taskId: r.taskId,
        status: r.status,
        preFinishInteractive: r.preFinishInteractive,
        uiFirstCapableMs: r.timings?.firstUiMs ?? null,
        clickedAtMs: r.earlyInteraction?.clickedAtMs ?? null,
        correctResultAtMs: r.earlyInteraction?.correctResultAtMs ?? null,
        serverFinishedAtMs: r.earlyInteraction?.modelFinishedAtMs ?? r.timings?.totalMs ?? null,
        clickedBeforeFinish: r.earlyInteraction?.clickedBeforeFinish ?? null,
        resultBeforeFinish: r.earlyInteraction?.resultBeforeFinish ?? null,
        statePreservedAfterFinish: r.earlyInteraction?.statePreservedAfterFinish ?? null,
        internalEventToDomMs: r.timings?.internalEventToDomMs ?? null,
        internalEventToPaintMs: r.timings?.internalEventToPaintMs ?? null,
        browserClickToDomMs: r.timings?.browserInteractionMs ?? null,
      })),
    };
  } finally {
    fs.rmSync(tasksTmp, { force: true });
    fs.rmSync(rowsTmp, { force: true });
    server.close();
    service.disposeAll();
  }
}

const matrix = [];
for (const rate of RATES) {
  console.error(`=== Running velocity profile: ${rate.name} (${rate.chunkDelayMs}ms/chunk) ===`);
  matrix.push(await runRate(rate));
}

const report = {
  phase: 'phase-06',
  experiment: 'early_interaction_velocity_matrix',
  notice: 'Measured across identical recorded_replay traces at 3 explicit streaming speeds (burst=1ms, normal=20ms, slow=60ms per chunk) with server-authoritative terminal clock. Failed/late samples are NEVER dropped.',
  timestamp: new Date().toISOString(),
  matrix,
};
const outPath = path.join(outDir, 'phase06-rates-eval.json');
fs.writeFileSync(outPath, JSON.stringify(report, null, 2), 'utf8');
console.log(JSON.stringify(report, null, 2));
