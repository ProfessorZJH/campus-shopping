/**
 * Reproducible Phase 02 benchmark:
 * Compares Phase 01 baseline (full re-compile per chunk) vs Phase 02 incremental compiler
 * (both full `ProgramUpdate` transport and `BlockDeltaUpdate` delta transport).
 *
 * Writes real measured results to `var/verify/genui-rebuild-phase02/benchmarks.json`.
 * Zero synthetic multipliers, zero skipped work.
 */
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  createStateIdentity,
  RESPONSE_FORMAT_VERSION,
  PROTOCOL_VERSION_TAG,
  utf8ByteLength,
} from '../protocol/index.ts';
import { compileResponseSource } from '../reference/compiler/index.ts';
import { IncrementalCompilerSession } from '../compiler/index.ts';
import { splitIntoChunks } from '../server/index.ts';

function generateCorpus(blockCount: number): string {
  const parts: string[] = ['## Generated Scale Test', ''];
  for (let i = 0; i < blockCount; i++) {
    parts.push(`:::js\nconst [s${i}, setS${i}] = useState(${i});\n:::\n`);
    parts.push(
      `<Stack variant="card" padding={10} gap={6}>\n  <Row justify="between">\n    <Text>Item #${i} · 商品${i}</Text>\n    <Button size="sm" onClick={() => setS${i}(s${i} + 1)}>{"Count " + s${i}}</Button>\n  </Row>\n  <Progress label="Progress ${i}" value={s${i} % 100} max={100} />\n</Stack>\n`,
    );
  }
  return parts.join('\n');
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Number(sorted[idx].toFixed(3));
}

function runBaselineFull(source: string, chunks: string[]) {
  const id = createStateIdentity({ conversationId: 'bench', messageId: 'm-base', stateNamespace: 'ns-base' });
  let buffer = '';
  const latencies: number[] = [];
  let totalReparsedChars = 0;
  let totalWireBytes = 0;
  let ttfvMs = -1;
  let ttfiMs = -1;
  const startAll = performance.now();

  for (let i = 0; i < chunks.length; i++) {
    buffer += chunks[i];
    const isFinal = i === chunks.length - 1;
    totalReparsedChars += buffer.length;
    const t0 = performance.now();
    try {
      const prog = compileResponseSource({
        protocolVersion: PROTOCOL_VERSION_TAG,
        identity: id,
        sourceId: 'bench',
        revision: i + 1,
        format: RESPONSE_FORMAT_VERSION,
        content: buffer,
        completed: isFinal,
      });
      latencies.push(performance.now() - t0);
      totalWireBytes += utf8ByteLength(JSON.stringify(prog));
      if (ttfvMs < 0 && prog.code.includes('__h(')) ttfvMs = performance.now() - startAll;
      if (ttfiMs < 0 && prog.code.includes('__evt(')) ttfiMs = performance.now() - startAll;
    } catch {
      latencies.push(performance.now() - t0);
    }
  }
  const totalMs = performance.now() - startAll;
  return {
    totalMs: Number(totalMs.toFixed(2)),
    ttfvMs: Number(Math.max(0, ttfvMs).toFixed(2)),
    ttfiMs: Number(Math.max(0, ttfiMs).toFixed(2)),
    p50Ms: percentile(latencies, 50),
    p95Ms: percentile(latencies, 95),
    p99Ms: percentile(latencies, 99),
    reparsedChars: totalReparsedChars,
    wireBytes: totalWireBytes,
    cacheReuseRate: 0,
  };
}

function runIncremental(source: string, chunks: string[], transport: 'full' | 'delta') {
  const id = createStateIdentity({ conversationId: 'bench', messageId: `m-inc-${transport}`, stateNamespace: 'ns-inc' });
  const session = new IncrementalCompilerSession(id);
  const latencies: number[] = [];
  let wireBytes = 0;
  let lastReuse = 0;
  let ttfvMs = -1;
  let ttfiMs = -1;
  const startAll = performance.now();

  for (let i = 0; i < chunks.length; i++) {
    const isFinal = i === chunks.length - 1;
    const t0 = performance.now();
    const res = session.pushChunk(chunks[i], isFinal);
    latencies.push(performance.now() - t0);
    wireBytes += transport === 'delta' ? res.delta.stats.deltaWireBytes : res.delta.stats.fullProgramBytes;
    lastReuse = res.delta.stats.cacheReuseRate;
    if (ttfvMs < 0 && res.program.code.includes('__h(')) ttfvMs = performance.now() - startAll;
    if (ttfiMs < 0 && res.program.code.includes('__evt(')) ttfiMs = performance.now() - startAll;
  }
  const totalMs = performance.now() - startAll;
  const reparsedChars = session.metrics.totalReparsedChars;
  session.dispose();
  return {
    totalMs: Number(totalMs.toFixed(2)),
    ttfvMs: Number(Math.max(0, ttfvMs).toFixed(2)),
    ttfiMs: Number(Math.max(0, ttfiMs).toFixed(2)),
    p50Ms: percentile(latencies, 50),
    p95Ms: percentile(latencies, 95),
    p99Ms: percentile(latencies, 99),
    reparsedChars,
    wireBytes,
    cacheReuseRate: Number(lastReuse.toFixed(4)),
  };
}

const scales = [
  { name: 'short', blocks: 4, chunkMode: 'model' as const, chunkSize: 32 },
  { name: 'medium', blocks: 12, chunkMode: 'model' as const, chunkSize: 40 },
  { name: 'long', blocks: 24, chunkMode: 'semantic' as const, chunkSize: 60 },
  { name: 'large_jsx', blocks: 40, chunkMode: 'semantic' as const, chunkSize: 80 },
];

const rssBeforeMb = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2));
const rows = scales.map((s) => {
  const source = generateCorpus(s.blocks);
  const chunks = splitIntoChunks(source, s.chunkMode, s.chunkSize);
  const baseline = runBaselineFull(source, chunks);
  const incFull = runIncremental(source, chunks, 'full');
  const incDelta = runIncremental(source, chunks, 'delta');
  return {
    scale: s.name,
    blocks: s.blocks,
    sourceChars: source.length,
    chunkCount: chunks.length,
    chunkMode: s.chunkMode,
    baselineFull: baseline,
    incrementalFullTransport: incFull,
    incrementalDeltaTransport: incDelta,
  };
});

// Concurrency & release check: 50 sessions created and disposed
const active: IncrementalCompilerSession[] = [];
for (let i = 0; i < 50; i++) {
  const id = createStateIdentity({ conversationId: 'conc-bench', messageId: `m-${i}`, stateNamespace: `ns-${i}` });
  const ses = new IncrementalCompilerSession(id);
  ses.pushChunk(`## S${i}\n\n<Text>Body ${i}</Text>`, true);
  active.push(ses);
}
for (const ses of active) ses.dispose();
const allDisposed = active.every((s) => s.isDisposed);
const rssAfterMb = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2));

const report = {
  timestamp: new Date().toISOString(),
  nodeVersion: process.version,
  rssBeforeMb,
  rssAfterMb,
  concurrentSessionsTested: 50,
  allSessionsDisposed: allDisposed,
  rows,
};

const outDir = path.resolve(process.cwd(), '../var/verify/genui-rebuild-phase02');
fs.mkdirSync(outDir, { recursive: true });
const outFile = path.join(outDir, 'benchmarks.json');
fs.writeFileSync(outFile, JSON.stringify(report, null, 2), 'utf8');
console.log(JSON.stringify(report, null, 2));
