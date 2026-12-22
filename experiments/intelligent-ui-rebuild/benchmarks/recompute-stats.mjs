import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const defaultInput = path.resolve(__dirname, '../../../var/verify/genui-rebuild-phase00/benchmarks-raw.json');
const inputPath = process.argv[2] ? path.resolve(process.argv[2]) : defaultInput;

if (!fs.existsSync(inputPath)) {
  console.error(`Input file not found: ${inputPath}`);
  process.exit(1);
}

const data = JSON.parse(fs.readFileSync(inputPath, 'utf8'));

function pct(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(3));
}

console.log(`Recomputing statistics from: ${inputPath}`);
for (const [name, entry] of Object.entries(data.metrics || {})) {
  const raw = Array.isArray(entry.rawSamples) ? entry.rawSamples : [];
  const sorted = [...raw].sort((a, b) => a - b);
  const p50 = pct(sorted, 50);
  const p95 = pct(sorted, 95);
  const p99 = entry.p99 !== null && entry.p99 !== undefined ? pct(sorted, 99) : null;
  const max = sorted.length ? Number(sorted[sorted.length - 1].toFixed(3)) : 0;
  const match = p50 === entry.p50 && p95 === entry.p95 && p99 === entry.p99 && max === entry.max;
  console.log(
    `${name}: n=${raw.length} failures=${entry.failures} p50=${p50}ms p95=${p95}ms p99=${p99 ?? 'n/a'} max=${max}ms verified=${match}`,
  );
  if (!match) {
    console.error(`MISMATCH in ${name}: stored=(${entry.p50},${entry.p95},${entry.p99},${entry.max}) computed=(${p50},${p95},${p99},${max})`);
    process.exit(2);
  }
}
console.log('ALL_METRICS_RECOMPUTED_AND_VERIFIED=PASS');
