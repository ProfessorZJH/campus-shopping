/**
 * Generates clean, publication-ready vector SVG figures AND a reproducible markdown
 * summary fragment directly from raw JSON artifacts in `var/verify/genui-rebuild-phase-06/`.
 *
 * STRICT INVARIANT: ZERO hardcoded pass rates, task counts, dollar costs, or
 * latency numbers anywhere in this script. Every displayed value is computed
 * directly from actual measured JSON files.
 */
import fs from 'node:fs';
import path from 'node:path';
import { PHASE06_CATEGORIES, PHASE06_EVAL_TASKS } from '../eval/dataset.ts';

const inDir = path.resolve(process.cwd(), '..', 'var', 'verify', 'genui-rebuild-phase-06');
const figDir = path.resolve(process.cwd(), '..', 'docs', 'architecture', 'genui-rebuild-phase-06', 'figures');
fs.mkdirSync(figDir, { recursive: true });

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function numVal(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (v && typeof v === 'object' && typeof v.p50 === 'number') return v.p50;
  return 0;
}

function groupedBarSvg({ title, subtitle, groups, series, yLabel }) {
  const W = 840;
  const H = 390;
  const ml = 76;
  const mr = 28;
  const mt = 70;
  const mb = 82;
  const pw = W - ml - mr;
  const ph = H - mt - mb;

  const maxVal = Math.max(1, ...groups.flatMap((g) => g.values));
  const yMax = Math.ceil(maxVal * 1.15);
  const gw = pw / Math.max(1, groups.length);
  const bw = Math.min(34, (gw - 26) / Math.max(1, series.length));

  const lines = [];
  lines.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" font-family="system-ui, -apple-system, 'Segoe UI', sans-serif">`);
  lines.push(`<rect width="${W}" height="${H}" fill="#ffffff" rx="8" stroke="#e5e7eb"/>`);
  lines.push(`<text x="${W / 2}" y="28" text-anchor="middle" font-size="15" font-weight="700" fill="#111827">${esc(title)}</text>`);
  lines.push(`<text x="${W / 2}" y="47" text-anchor="middle" font-size="11" fill="#6b7280">${esc(subtitle)}</text>`);

  for (let i = 0; i <= 4; i += 1) {
    const val = (yMax * i) / 4;
    const y = mt + ph - (ph * i) / 4;
    lines.push(`<line x1="${ml}" y1="${y}" x2="${ml + pw}" y2="${y}" stroke="#f3f4f6" stroke-width="1"/>`);
    lines.push(`<text x="${ml - 8}" y="${y + 4}" text-anchor="end" font-size="10" fill="#6b7280">${val >= 1000 ? `${(val / 1000).toFixed(1)}k` : Math.round(val)}</text>`);
  }
  lines.push(`<line x1="${ml}" y1="${mt}" x2="${ml}" y2="${mt + ph}" stroke="#9ca3af"/>`);
  lines.push(`<line x1="${ml}" y1="${mt + ph}" x2="${ml + pw}" y2="${mt + ph}" stroke="#9ca3af"/>`);
  lines.push(`<text x="18" y="${mt + ph / 2}" text-anchor="middle" font-size="11" fill="#374151" transform="rotate(-90 18 ${mt + ph / 2})">${esc(yLabel)}</text>`);

  groups.forEach((g, gi) => {
    const gx = ml + gi * gw + (gw - bw * series.length - (series.length - 1) * 4) / 2;
    g.values.forEach((v, si) => {
      const h = (v / yMax) * ph;
      const x = gx + si * (bw + 4);
      const y = mt + ph - h;
      lines.push(`<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${bw.toFixed(1)}" height="${h.toFixed(1)}" fill="${series[si].color}" rx="2"/>`);
      lines.push(`<text x="${(x + bw / 2).toFixed(1)}" y="${(y - 4).toFixed(1)}" text-anchor="middle" font-size="9" fill="#374151">${v >= 1000 ? `${(v / 1000).toFixed(1)}k` : Number(v.toFixed(1))}</text>`);
    });
    lines.push(`<text x="${(ml + gi * gw + gw / 2).toFixed(1)}" y="${mt + ph + 18}" text-anchor="middle" font-size="10" fill="#111827">${esc(g.label)}</text>`);
  });

  let lx = ml;
  const ly = H - 24;
  series.forEach((s) => {
    lines.push(`<rect x="${lx}" y="${ly - 10}" width="12" height="12" fill="${s.color}" rx="2"/>`);
    lines.push(`<text x="${lx + 18}" y="${ly}" font-size="11" fill="#374151">${esc(s.name)}</text>`);
    lx += s.name.length * 7 + 44;
  });

  lines.push(`</svg>`);
  return lines.join('\n');
}

const summaryLines = ['# Generated Phase 06 Summary (computed from raw JSON)', ''];

// 1-3: A/B/C controlled replay figures
const abcPath = path.join(inDir, 'phase06-abc-benchmarks.json');
if (fs.existsSync(abcPath)) {
  const abc = JSON.parse(fs.readFileSync(abcPath, 'utf8'));
  const traceIds = [...new Set(abc.rows.map((r) => r.traceId))];
  const getRow = (tid, v) => abc.rows.find((r) => r.traceId === tid && r.variant === v);
  const seriesAbc = [
    { name: 'A: batch_once', color: '#94a3b8' },
    { name: 'B: stream_full_recompile', color: '#f97316' },
    { name: 'C: stream_incremental_patch', color: '#0ea5e9' },
  ];
  const sampleMeta = `warmup=${abc.warmupRounds ?? 'n/a'}, formal=${abc.formalRounds ?? 'n/a'} rotated rounds`;

  fs.writeFileSync(
    path.join(figDir, '01-abc-reparsed-chars.svg'),
    groupedBarSvg({
      title: '图 1：三种流式渲染架构的累计重解析字符数对比',
      subtitle: `数据源：phase06-abc-benchmarks.json (recorded_replay, ${sampleMeta})`,
      yLabel: '累计重解析字符数 (chars)',
      series: seriesAbc,
      groups: traceIds.map((id) => ({
        label: id.replace('rec-', ''),
        values: [
          numVal(getRow(id, 'A_batch_once')?.reparsedChars),
          numVal(getRow(id, 'B_stream_full_recompile')?.reparsedChars),
          numVal(getRow(id, 'C_stream_incremental_patch')?.reparsedChars),
        ],
      })),
    }),
    'utf8',
  );

  fs.writeFileSync(
    path.join(figDir, '02-abc-wire-bytes.svg'),
    groupedBarSvg({
      title: '图 2：三种架构累计传输载荷字节数对比（全量 vs 增量补丁）',
      subtitle: `数据源：phase06-abc-benchmarks.json (recorded_replay, ${sampleMeta})`,
      yLabel: '累计传输载荷 (bytes)',
      series: seriesAbc,
      groups: traceIds.map((id) => ({
        label: id.replace('rec-', ''),
        values: [
          numVal(getRow(id, 'A_batch_once')?.wireBytes),
          numVal(getRow(id, 'B_stream_full_recompile')?.wireBytes),
          numVal(getRow(id, 'C_stream_incremental_patch')?.wireBytes),
        ],
      })),
    }),
    'utf8',
  );

  fs.writeFileSync(
    path.join(figDir, '03-abc-first-interactive-ms.svg'),
    groupedBarSvg({
      title: '图 3：首次可交互耗时 P50 对比（验证真实状态变化）',
      subtitle: `数据源：phase06-abc-benchmarks.json (recorded_replay, ${sampleMeta}, chunkDelayMs=0)`,
      yLabel: '耗时 P50 (ms)',
      series: seriesAbc,
      groups: traceIds.map((id) => ({
        label: id.replace('rec-', ''),
        values: [
          numVal(getRow(id, 'A_batch_once')?.firstInteractiveMs),
          numVal(getRow(id, 'B_stream_full_recompile')?.firstInteractiveMs),
          numVal(getRow(id, 'C_stream_incremental_patch')?.firstInteractiveMs),
        ],
      })),
    }),
    'utf8',
  );

  summaryLines.push(`## A/B/C Replay Summary (${sampleMeta}, allEquivalent=${abc.allEquivalent})`, '');
  summaryLines.push('| trace | variant | n | compileTotal P50/P95/SD | reparsedChars | wireBytes | patchOps | firstInteractive P50 |');
  summaryLines.push('|---|---|---:|---|---:|---:|---:|---:|');
  for (const r of abc.rows) {
    const ct = r.compileTotalMs;
    const ctStr = typeof ct === 'object' ? `${ct.p50}/${ct.p95}/${ct.sd}ms` : `${ct}ms`;
    summaryLines.push(`| ${r.traceId} | ${r.variant} | ${r.n ?? 1} | ${ctStr} | ${r.reparsedChars} | ${r.wireBytes} | ${r.patchOpCount} | ${numVal(r.firstInteractiveMs)}ms |`);
  }
  summaryLines.push('');
}

// 4: Dataset coverage (dev vs legacy_held_out vs fresh held_out v2)
const devCount = PHASE06_EVAL_TASKS.filter((t) => t.split === 'dev').length;
const legacyCount = PHASE06_EVAL_TASKS.filter((t) => t.split === 'legacy_held_out').length;
const hoCount = PHASE06_EVAL_TASKS.filter((t) => t.split === 'held_out').length;
fs.writeFileSync(
  path.join(figDir, '04-dataset-coverage.svg'),
  groupedBarSvg({
    title: `图 4：Phase 06 评测数据集分布（${PHASE06_EVAL_TASKS.length} 题 · ${PHASE06_CATEGORIES.length} 类 · 三集严格隔离）`,
    subtitle: `dev=${devCount} · legacy_held_out=${legacyCount}（历史回归）· held_out=${hoCount}（全新独立保留集 v2）`,
    yLabel: '任务数量',
    series: [
      { name: `dev (${devCount})`, color: '#3b82f6' },
      { name: `legacy_ho (${legacyCount})`, color: '#f59e0b' },
      { name: `held_out_v2 (${hoCount})`, color: '#10b981' },
    ],
    groups: PHASE06_CATEGORIES.map((cat) => ({
      label: cat.split('_')[0],
      values: [
        PHASE06_EVAL_TASKS.filter((t) => t.category === cat && t.split === 'dev').length,
        PHASE06_EVAL_TASKS.filter((t) => t.category === cat && t.split === 'legacy_held_out').length,
        PHASE06_EVAL_TASKS.filter((t) => t.category === cat && t.split === 'held_out').length,
      ],
    })),
  }),
  'utf8',
);

// 5: Live JSON comparison (ZERO hardcoded numbers — computed dynamically!)
const v1Path = path.join(inDir, 'phase06-live-eval-v1.json');
const v2Path = path.join(inDir, 'phase06-live-eval.json');
if (fs.existsSync(v1Path) && fs.existsSync(v2Path)) {
  const v1 = JSON.parse(fs.readFileSync(v1Path, 'utf8'));
  const v2 = JSON.parse(fs.readFileSync(v2Path, 'utf8'));
  if (v1.mode === 'live' && v2.mode === 'live' && v1.gates?.length && v2.gates?.length && v2.results?.length) {
    const pct = (g) => (g && g.denominator ? Number(((g.numerator / g.denominator) * 100).toFixed(1)) : 0);
    const passCount = (doc) => doc.results.filter((r) => r.status === 'PASS').length;
    const totalCost = (doc) => doc.results.reduce((acc, r) => acc + (r.estimatedCostUsd ?? 0), 0);
    const hoPass = (doc) => {
      const ho = doc.results.filter((r) => r.split === 'held_out' || r.split === 'legacy_held_out');
      return `${ho.filter((r) => r.status === 'PASS').length}/${ho.length}`;
    };
    const items = [
      { label: '首次编译', i: 0 },
      { label: '最终编译', i: 1 },
      { label: '最终渲染', i: 2 },
      { label: '交互正确', i: 3 },
      { label: '流中可交互', i: 4 },
      { label: '安全通过', i: 6 },
      { label: '纯问答不强UI', i: 7 },
    ];
    fs.writeFileSync(
      path.join(figDir, '05-deepseek-live-v1-vs-v2.svg'),
      groupedBarSvg({
        title: `图 5：真实模型评测记录对比（${v1.model ?? 'v1'} vs ${v2.model ?? 'v2'}）`,
        subtitle: `由原始 JSON 动态计算：v1=${passCount(v1)}/${v1.results.length} ($${totalCost(v1).toFixed(4)}) · v2=${passCount(v2)}/${v2.results.length} ($${totalCost(v2).toFixed(4)}) [历史旧口径]`,
        yLabel: '通过率 (%)',
        series: [
          { name: `v1 (${passCount(v1)}/${v1.results.length})`, color: '#94a3b8' },
          { name: `v2 (${passCount(v2)}/${v2.results.length}, ho=${hoPass(v2)})`, color: '#10b981' },
        ],
        groups: items.map((it) => ({
          label: it.label,
          values: [pct(v1.gates[it.i]), pct(v2.gates[it.i])],
        })),
      }),
      'utf8',
    );
    summaryLines.push('## Live Eval Artifact Summary (Dynamic)', '');
    summaryLines.push(`- v1: ${passCount(v1)}/${v1.results.length} PASS, cost=$${totalCost(v1).toFixed(4)}, model=${v1.model ?? 'unknown'}`);
    summaryLines.push(`- v2: ${passCount(v2)}/${v2.results.length} PASS, cost=$${totalCost(v2).toFixed(4)}, model=${v2.model ?? 'unknown'}`);
    summaryLines.push('');
  }
}

// 6: Browser A/B/C timing breakdown (if present)
const babcPath = path.join(inDir, 'phase06-abc-browser-benchmarks.json');
if (fs.existsSync(babcPath)) {
  const babc = JSON.parse(fs.readFileSync(babcPath, 'utf8'));
  const colors = ['#94a3b8', '#f97316', '#0ea5e9'];
  fs.writeFileSync(
    path.join(figDir, '06-browser-latency-breakdown.svg'),
    groupedBarSvg({
      title: '图 6：Chromium 合并策略对比与交互延迟分层拆解 (P50)',
      subtitle: `数据源：phase06-abc-browser-benchmarks.json（仅对比 batch/coalesce=0/coalesce=35 合并策略，warmup=${babc.warmupRounds}, formal=${babc.formalRounds} 轮轮换）`,
      yLabel: '耗时 P50 (ms)',
      series: babc.rows.map((r, i) => ({ name: r.variant, color: colors[i % colors.length] })),
      groups: [
        { label: 'QuickJS沙箱', values: babc.rows.map((r) => numVal(r.sandboxExecMs)) },
        { label: 'Worker通信', values: babc.rows.map((r) => numVal(r.workerCommMs)) },
        { label: 'Reconcile', values: babc.rows.map((r) => numVal(r.reconcileMs)) },
        { label: 'DOM更新', values: babc.rows.map((r) => numVal(r.domUpdateMs)) },
        { label: '真实点击到DOM', values: babc.rows.map((r) => numVal(r.browserInteractionMs)) },
      ],
    }),
    'utf8',
  );
  summaryLines.push(`## Browser A/B/C Breakdown (warmup=${babc.warmupRounds}, formal=${babc.formalRounds})`, '');
  summaryLines.push('| variant | n | sandboxExec P50/P95/SD | workerComm P50/P95/SD | reconcile P50 | domUpdate P50 | clickToDOM P50/P95/CI95 |');
  summaryLines.push('|---|---:|---|---|---:|---:|---|');
  for (const r of babc.rows) {
    summaryLines.push(`| ${r.variant} | ${r.n} | ${r.sandboxExecMs.p50}/${r.sandboxExecMs.p95}/${r.sandboxExecMs.sd} | ${r.workerCommMs.p50}/${r.workerCommMs.p95}/${r.workerCommMs.sd} | ${r.reconcileMs.p50} | ${r.domUpdateMs.p50} | ${r.browserInteractionMs.p50}/${r.browserInteractionMs.p95}/[${r.browserInteractionMs.ci95Low},${r.browserInteractionMs.ci95High}] |`);
  }
  summaryLines.push('');
}

// Security suite summary
const secPath = path.join(inDir, 'phase06-security-suite.json');
if (fs.existsSync(secPath)) {
  const sec = JSON.parse(fs.readFileSync(secPath, 'utf8'));
  summaryLines.push(`## Active Security Probe Suite`, '');
  summaryLines.push(`- Executed: ${sec.total}, Passed: ${sec.passed} (${(sec.passRate * 100).toFixed(1)}%)`);
  summaryLines.push('');
}

// 7: Frozen 14691bf7 real DeepSeek browser full-chain results (dev 34 vs fresh held_out v2 24)
const liveDevPath = path.join(inDir, 'phase06-live-dev-34.json');
const liveHoPath = path.join(inDir, 'phase06-live-heldout-v2-24.json');
if (fs.existsSync(liveDevPath) && fs.existsSync(liveHoPath)) {
  const ld = JSON.parse(fs.readFileSync(liveDevPath, 'utf8'));
  const lh = JSON.parse(fs.readFileSync(liveHoPath, 'utf8'));
  if (ld.mode === 'live' && lh.mode === 'live' && ld.gates?.length && lh.gates?.length) {
    const pct = (g) => (g && g.denominator ? Number(((g.numerator / g.denominator) * 100).toFixed(1)) : 0);
    const items = [
      { label: '首次编译', i: 0 },
      { label: '最终编译', i: 1 },
      { label: '最终渲染', i: 2 },
      { label: '交互正确', i: 3 },
      { label: '流中可交互', i: 4 },
      { label: '安全通过', i: 6 },
      { label: '纯问答不强UI', i: 7 },
    ];
    fs.writeFileSync(
      path.join(figDir, '07-live-frozen-dev-vs-heldout-v2.svg'),
      groupedBarSvg({
        title: `图 7：冻结版本 (${ld.freeze?.gitSha ?? 'n/a'}) 真实 ${ld.model} 全链路评测`,
        subtitle: `由原始 JSON 动态计算：dev=${ld.statusSummary.PASS}/${ld.results.length} ($${(ld.totalEstimatedCostUsd ?? 0).toFixed(4)}) · held_out_v2=${lh.statusSummary.PASS}/${lh.results.length} ($${(lh.totalEstimatedCostUsd ?? 0).toFixed(4)})`,
        yLabel: '通过率 (%)',
        series: [
          { name: `dev (${ld.results.length})`, color: '#3b82f6' },
          { name: `held_out_v2 (${lh.results.length})`, color: '#10b981' },
        ],
        groups: items.map((it) => ({
          label: it.label,
          values: [pct(ld.gates[it.i]), pct(lh.gates[it.i])],
        })),
      }),
      'utf8',
    );
    summaryLines.push(`## Frozen Live Browser Eval (${ld.freeze?.gitSha ?? 'n/a'}, ${ld.model})`, '');
    summaryLines.push(`- dev: PASS=${ld.statusSummary.PASS}, FAIL=${ld.statusSummary.FAIL}, NEEDS_REVIEW=${ld.statusSummary.NEEDS_REVIEW}, tokens=${ld.totalTokens}, cost=$${(ld.totalEstimatedCostUsd ?? 0).toFixed(6)}`);
    summaryLines.push(`- held_out_v2: PASS=${lh.statusSummary.PASS}, FAIL=${lh.statusSummary.FAIL}, NEEDS_REVIEW=${lh.statusSummary.NEEDS_REVIEW}, tokens=${lh.totalTokens}, cost=$${(lh.totalEstimatedCostUsd ?? 0).toFixed(6)}`);
    summaryLines.push('');
  }
}

fs.writeFileSync(path.join(inDir, 'generated-summary.md'), summaryLines.join('\n'), 'utf8');
console.log('Generated dynamic SVG figures and summary in', figDir);
