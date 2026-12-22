import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VERIFY_ROOT = path.resolve(__dirname, '../../../var/verify');

/**
 * Default target discovery order (latest phase first, never breaking historical lookups):
 * - If CLI path(s) are passed, recompute every explicitly specified file.
 * - Otherwise, auto-discover the latest phase directory with raw benchmark/E2E metrics
 *   (phase00-2 -> phase00-1 -> phase00) and verify every present metric file in it.
 */
function resolveInputPaths(argv) {
  const cliArgs = argv.slice(2).filter((a) => !a.startsWith('-'));
  if (cliArgs.length > 0) {
    return cliArgs.map((p) => path.resolve(p));
  }

  const candidateSets = [
    [
      path.join(VERIFY_ROOT, 'genui-rebuild-phase00-2', 'benchmarks-phase00-2.json'),
      path.join(VERIFY_ROOT, 'genui-rebuild-phase00-2', 'browser-e2e-phase00-2.json'),
    ],
    [
      path.join(VERIFY_ROOT, 'genui-rebuild-phase00-1', 'benchmarks-phase00-1.json'),
      path.join(VERIFY_ROOT, 'genui-rebuild-phase00-1', 'browser-e2e-phase00-1.json'),
    ],
    [
      path.join(VERIFY_ROOT, 'genui-rebuild-phase00', 'benchmarks-raw.json'),
      path.join(VERIFY_ROOT, 'genui-rebuild-phase00', 'browser-e2e-report.json'),
    ],
  ];

  for (const set of candidateSets) {
    const existing = set.filter((f) => fs.existsSync(f));
    if (existing.length > 0) {
      return existing;
    }
  }
  return [candidateSets[0][0]];
}

function pct(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(3));
}

const inputPaths = resolveInputPaths(process.argv);
let totalMetricsVerified = 0;

for (const inputPath of inputPaths) {
  if (!fs.existsSync(inputPath)) {
    console.error(`Input file not found: ${inputPath}`);
    console.error('Run `npm run bench` and/or `npm run e2e` first, or pass an explicit JSON path.');
    process.exit(1);
  }

  const data = JSON.parse(fs.readFileSync(inputPath, 'utf8'));
  const metricsObj = data.metrics || {};
  console.log(`Recomputing statistics from: ${inputPath}`);
  for (const [name, entry] of Object.entries(metricsObj)) {
    const raw = Array.isArray(entry.rawSamples) ? entry.rawSamples : [];
    const sorted = [...raw].sort((a, b) => a - b);
    const p50 = pct(sorted, 50);
    const p95 = pct(sorted, 95);
    const p99 = entry.p99 !== null && entry.p99 !== undefined ? pct(sorted, 99) : null;
    const max = sorted.length ? Number(sorted[sorted.length - 1].toFixed(3)) : 0;
    const match = p50 === entry.p50 && p95 === entry.p95 && p99 === entry.p99 && max === entry.max;
    console.log(
      `  ${name}: n=${raw.length} failures=${entry.failures} p50=${p50}ms p95=${p95}ms p99=${p99 ?? 'n/a'} max=${max}ms verified=${match}`,
    );
    if (!match) {
      console.error(
        `MISMATCH in ${name}: stored=(${entry.p50},${entry.p95},${entry.p99},${entry.max}) computed=(${p50},${p95},${p99},${max})`,
      );
      process.exit(2);
    }
    totalMetricsVerified += 1;
  }
}

console.log(`FILES_VERIFIED=${inputPaths.length} METRICS_VERIFIED=${totalMetricsVerified}`);
console.log('ALL_METRICS_RECOMPUTED_AND_VERIFIED=PASS');
