/**
 * Phase 03 reproducible runtime performance & memory benchmark.
 *
 * Measures real QuickJS-NG WASM metrics (zero synthetic data):
 * - Cold WASM init vs warm isolate create
 * - Full program eval vs cached event rerender (P50 / P95 / P99)
 * - Checkpoint export / hibernate / restore latency
 * - RSS memory across 1, 5, 10, 20 concurrent isolates and after disposal
 *
 * Writes `var/verify/genui-rebuild-phase03/runtime-benchmarks.json`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  createStateIdentity,
  PROTOCOL_VERSION_TAG,
  RESPONSE_FORMAT_VERSION,
} from '../protocol/index.ts';
import { compileCompleteSource } from '../compiler/index.ts';
import { QuickJsSandboxHost } from '../runtime/quickjsSandbox.ts';
import { PHASE03_MESSAGES } from '../examples/runtimeScenarios.ts';

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return Number(sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))].toFixed(3));
}

function rssMb(): number {
  return Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2));
}

function makeProgram(messageId: string) {
  const id = createStateIdentity({ conversationId: 'rt-bench', messageId, stateNamespace: `ns-${messageId}` });
  const prog = compileCompleteSource({
    protocolVersion: PROTOCOL_VERSION_TAG,
    identity: id,
    sourceId: `src-${messageId}`,
    revision: 1,
    format: RESPONSE_FORMAT_VERSION,
    content: PHASE03_MESSAGES.alpha.source,
    completed: true,
  }).program;
  return { id, prog };
}

const rssStart = rssMb();
const coldStart = performance.now();
const host = await QuickJsSandboxHost.create();
const coldWasmInitMs = Number((performance.now() - coldStart).toFixed(2));

// Measure warm full_eval vs cached_event_rerender latencies (100 iterations)
const { id: evalId, prog: evalProg } = makeProgram('bench-eval');
const loadLatencies: number[] = [];
const loadRes = host.loadProgram(evalProg);
if (!loadRes.ok) throw new Error(loadRes.error.message);
loadLatencies.push(loadRes.value.executionMs);

let curEventId = '';
const walk = (n: { component: string; props: Record<string, unknown>; events?: Record<string, string>; children?: unknown[] }) => {
  if (n.component === 'Button' && n.props.label === 'Sell A' && n.events?.onClick) curEventId = n.events.onClick;
  if (Array.isArray(n.children)) n.children.forEach((c) => walk(c as typeof n));
};
walk(loadRes.value.tree);

const eventLatencies: number[] = [];
for (let seq = 1; seq <= 100; seq++) {
  const t0 = performance.now();
  const r = host.dispatchEvent({
    protocolVersion: PROTOCOL_VERSION_TAG,
    identity: evalId,
    programVersion: 1,
    eventId: curEventId,
    eventSequence: seq,
    dispatchedAt: Date.now(),
  });
  eventLatencies.push(performance.now() - t0);
  if (!r.ok) throw new Error(r.error.message);
}

// Checkpoint export / hibernate / restore latency
const cpStart = performance.now();
const cp = host.hibernate(evalId)!;
const hibernateMs = Number((performance.now() - cpStart).toFixed(3));
const restoreStart = performance.now();
const restored = host.restoreFromCheckpoint(cp, evalProg);
const restoreMs = Number((performance.now() - restoreStart).toFixed(3));
if (!restored.ok) throw new Error(restored.error.message);
host.dispose(evalId);

// Multi-isolate memory curve
const memoryCurve: Array<{ concurrentIsolates: number; rssMb: number; loadP50Ms: number }> = [];
for (const count of [1, 5, 10, 20]) {
  const ids = [];
  const times: number[] = [];
  for (let i = 0; i < count; i++) {
    const { id, prog } = makeProgram(`mem-${count}-${i}`);
    ids.push(id);
    const t0 = performance.now();
    const res = host.loadProgram(prog);
    times.push(performance.now() - t0);
    if (!res.ok) throw new Error(res.error.message);
  }
  memoryCurve.push({
    concurrentIsolates: count,
    rssMb: rssMb(),
    loadP50Ms: percentile(times, 50),
  });
  for (const id of ids) host.dispose(id);
}

const activeAfterDispose = host.activeIsolateCount;
const rssAfterDispose = rssMb();
host.disposeAll();

const report = {
  timestamp: new Date().toISOString(),
  nodeVersion: process.version,
  note: 'Node headless QuickJS-NG WASM metrics; browser Worker IPC round-trip and DOM paint are measured separately or marked notMeasured.',
  coldWasmInitMs,
  rssStartMb: rssStart,
  fullEvalSampleMs: loadLatencies[0],
  eventRerender100: {
    p50Ms: percentile(eventLatencies, 50),
    p95Ms: percentile(eventLatencies, 95),
    p99Ms: percentile(eventLatencies, 99),
  },
  checkpointHibernateMs: hibernateMs,
  checkpointRestoreMs: restoreMs,
  memoryCurve,
  activeIsolatesAfterDispose: activeAfterDispose,
  rssAfterDisposeMb: rssAfterDispose,
  workerIpcLatency: 'notMeasuredInNodeHarness (verified functionally in Chromium E2E)',
};

const outDir = path.resolve(process.cwd(), '../var/verify/genui-rebuild-phase03');
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'runtime-benchmarks.json'), JSON.stringify(report, null, 2), 'utf8');
console.log(JSON.stringify(report, null, 2));
