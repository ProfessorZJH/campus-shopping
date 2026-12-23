/**
 * Phase 06 Reproducible Statistics Analyzer.
 *
 * Reads raw per-sample JSON arrays from `phase06-abc-benchmarks.json` (and
 * optional browser benchmark JSON) and computes P50, P95, P99, mean, SD, and
 * two-sided 95% Student-t confidence intervals with ZERO hardcoded values.
 */

import fs from 'node:fs';
import path from 'node:path';
import { summarizeLatency } from '../eval/metrics.ts';

const inDir = path.resolve(process.cwd(), '..', 'var', 'verify', 'genui-rebuild-phase-06');
const abcPath = path.join(inDir, 'phase06-abc-benchmarks.json');

if (!fs.existsSync(abcPath)) {
  console.error(`Missing raw benchmark artifact: ${abcPath}`);
  process.exit(1);
}

const abc = JSON.parse(fs.readFileSync(abcPath, 'utf8'));
const rawSamples = abc.rawSamples ?? [];

const metricKeys = [
  'firstUiMs',
  'firstInteractiveMs',
  'totalMs',
  'compileTotalMs',
  'sandboxLoadMs',
  'workerCommMs',
  'domUpdateMs',
  'browserInteractionMs',
  'reparsedChars',
  'wireBytes',
  'patchOpCount',
  'interactionP50Ms',
  'interactionP95Ms',
];

const grouped = new Map();
for (const sample of rawSamples) {
  const key = `${sample.traceId}::${sample.variant}`;
  if (!grouped.has(key)) grouped.set(key, { traceId: sample.traceId, variant: sample.variant, samples: [] });
  grouped.get(key).samples.push(sample);
}

const computedRows = [];
for (const g of grouped.values()) {
  const stats = {};
  for (const mk of metricKeys) {
    const vals = g.samples.map((s) => s[mk]).filter((v) => typeof v === 'number' && Number.isFinite(v));
    if (vals.length > 0) {
      stats[mk] = summarizeLatency(vals);
    }
  }
  computedRows.push({
    traceId: g.traceId,
    variant: g.variant,
    n: g.samples.length,
    executionOrders: [...new Set(g.samples.map((s) => s.orderIndex))],
    stats,
  });
}

const out = {
  generatedAt: new Date().toISOString(),
  sourceFile: path.basename(abcPath),
  warmupRounds: abc.warmupRounds ?? null,
  formalRounds: abc.formalRounds ?? null,
  orderRotation: abc.orderRotation ?? [],
  allEquivalent: abc.allEquivalent ?? null,
  totalRawSamples: rawSamples.length,
  rows: computedRows,
};

const outPath = path.join(inDir, 'phase06-abc-stats.json');
fs.writeFileSync(outPath, JSON.stringify(out, null, 2), 'utf8');
console.log(JSON.stringify(out, null, 2));
