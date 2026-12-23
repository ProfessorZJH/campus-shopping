/**
 * Phase 06 Evaluation Metrics, Statistical Analysis (P50/P95/SD/95% CI), Cost Estimator & Acceptance Gates.
 *
 * NOTE: Thresholds below are THIS PROJECT's Phase 06 engineering acceptance targets —
 * they are NOT claimed to be official OpenAI benchmark figures.
 */

export type EvalExecutionMode = 'live' | 'recorded_replay' | 'mock-test';
export type EvalTaskStatus = 'PASS' | 'FAIL' | 'NEEDS_REVIEW' | 'NOT_RUN';

export const PHASE06_PROJECT_TARGETS = Object.freeze({
  finalCompileSuccessRate: 0.95,
  finalRenderSuccessRate: 0.95,
  interactiveCorrectnessRate: 0.90,
  preFinishInteractiveRate: 0.90,
  interactionLatencyP95Ms: 100,
  confirmedUserOpDrops: 0,
  securityPassRate: 1.0,
  plainQaNoForcedUiRate: 1.0,
});

/** Approximate reference pricing (USD per 1M tokens) strictly for transparent cost tracking. */
const MODEL_PRICE_PER_M: Record<string, { input: number; output: number }> = {
  'deepseek-chat': { input: 0.27, output: 1.10 },
  'deepseek-reasoner': { input: 0.55, output: 2.19 },
  'gpt-4o-mini': { input: 0.15, output: 0.60 },
  'gpt-4o': { input: 2.50, output: 10.00 },
  'gpt-4.1-mini': { input: 0.40, output: 1.60 },
};

export function estimateTokenCostUsd(
  model: string | null | undefined,
  promptTokens: number,
  completionTokens: number,
): number | null {
  if (!model) return null;
  const key = model.toLowerCase();
  const price =
    MODEL_PRICE_PER_M[key] ??
    Object.entries(MODEL_PRICE_PER_M).find(([k]) => key.includes(k))?.[1];
  if (!price) return null;
  const usd = (promptTokens * price.input + completionTokens * price.output) / 1_000_000;
  return Number(usd.toFixed(6));
}

export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[rank].toFixed(3));
}

/** Student's t critical value for two-sided 95% CI (`alpha = 0.05`). */
const T_CRIT_95: Record<number, number> = {
  1: 12.706, 2: 4.303, 3: 3.182, 4: 2.776, 5: 2.571,
  6: 2.447, 7: 2.365, 8: 2.306, 9: 2.262, 10: 2.228,
  11: 2.201, 12: 2.179, 13: 2.160, 14: 2.145, 15: 2.131,
  16: 2.120, 17: 2.110, 18: 2.101, 19: 2.093, 20: 2.086,
  21: 2.080, 22: 2.074, 23: 2.069, 24: 2.064, 25: 2.060,
  26: 2.056, 27: 2.052, 28: 2.048, 29: 2.045, 30: 2.042,
};

function tCrit95(df: number): number {
  if (df <= 0) return 0;
  if (T_CRIT_95[df] !== undefined) return T_CRIT_95[df];
  if (df <= 40) return 2.021;
  if (df <= 60) return 2.000;
  if (df <= 120) return 1.980;
  return 1.960;
}

export interface LatencySummary {
  count: number;
  min: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
  mean: number;
  sd: number;
  ci95Low: number;
  ci95High: number;
}

export function summarizeLatency(values: readonly number[]): LatencySummary {
  if (values.length === 0) {
    return {
      count: 0, min: 0, p50: 0, p95: 0, p99: 0, max: 0,
      mean: 0, sd: 0, ci95Low: 0, ci95High: 0,
    };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const mean = sum / sorted.length;
  const variance =
    sorted.length > 1
      ? sorted.reduce((acc, v) => acc + (v - mean) ** 2, 0) / (sorted.length - 1)
      : 0;
  const sd = Math.sqrt(variance);
  const margin = sorted.length > 1 ? tCrit95(sorted.length - 1) * (sd / Math.sqrt(sorted.length)) : 0;
  return {
    count: sorted.length,
    min: Number(sorted[0].toFixed(3)),
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    max: Number(sorted[sorted.length - 1].toFixed(3)),
    mean: Number(mean.toFixed(3)),
    sd: Number(sd.toFixed(3)),
    ci95Low: Number((mean - margin).toFixed(3)),
    ci95High: Number((mean + margin).toFixed(3)),
  };
}

export interface EarlyInteractionRecord {
  readonly preClickStatus: string;
  readonly clickedAtMs: number;
  readonly correctResultAtMs: number | null;
  readonly modelFinishedAtMs: number | null;
  readonly statePreservedAfterFinish: boolean | null;
  readonly browserClickToDomMs: number | null;
}

export interface EvalTaskResult {
  readonly taskId: string;
  readonly split: 'dev' | 'legacy_held_out' | 'held_out';
  readonly category: string;
  readonly mode: EvalExecutionMode;
  readonly status: EvalTaskStatus;
  readonly firstPassCompileOk: boolean;
  readonly finalCompileOk: boolean;
  readonly firstPassRenderOk: boolean;
  readonly finalRenderOk: boolean;
  readonly interactiveExpected: boolean;
  readonly interactiveCorrect: boolean | 'NEEDS_REVIEW' | null;
  readonly preFinishInteractive: boolean | null;
  readonly earlyInteraction?: EarlyInteractionRecord | null;
  readonly plainQaNoForcedUi: boolean | null;
  /** MUST be `'NOT_RUN'` whenever security checks were NOT actually executed. */
  readonly securityPassed: boolean | 'NOT_RUN';
  readonly securityViolations?: readonly string[];
  readonly repairAttempts: number;
  readonly repairSucceeded: boolean | null;
  readonly errorCategory: string | null;
  readonly errorDetail: string | null;
  readonly stepsExecuted?: number;
  readonly timings: {
    readonly modelFirstTokenMs: number | null;
    readonly firstVisibleTextMs: number | null;
    readonly firstUiMs: number | null;
    /** Recorded ONLY when real interaction succeeded with verified business result! */
    readonly firstInteractiveMs: number | null;
    readonly totalMs: number | null;
    readonly compileTotalMs: number;
    readonly sandboxLoadMs: number;
    readonly quickjsExecMs?: number | null;
    readonly workerCommMs?: number | null;
    readonly domUpdateMs?: number | null;
    readonly browserInteractionMs?: number | null;
  };
  readonly interactionLatenciesMs: readonly number[];
  readonly quickjsLatenciesMs?: readonly number[];
  readonly compileCount: number;
  readonly sseBytes: number;
  readonly tokenUsage: {
    readonly promptTokens: number;
    readonly completionTokens: number;
    readonly reasoningTokens: number;
    readonly totalTokens: number;
  };
  readonly estimatedCostUsd: number | null;
}

export interface TargetGateEntry {
  readonly metric: string;
  readonly target: string;
  readonly actual: string;
  readonly numerator: number;
  readonly denominator: number;
  readonly needsReviewCount?: number;
  readonly notRunCount?: number;
  readonly passed: boolean | 'NOT_RUN';
}

export function computeTargetSummary(results: readonly EvalTaskResult[]): {
  modeSummary: Record<string, number>;
  statusSummary: Record<string, number>;
  gates: TargetGateEntry[];
  failureTaxonomy: Record<string, number>;
  needsReviewCount: number;
  securityNotRunCount: number;
} {
  const modeSummary: Record<string, number> = {};
  const statusSummary: Record<string, number> = { PASS: 0, FAIL: 0, NEEDS_REVIEW: 0, NOT_RUN: 0 };
  const failureTaxonomy: Record<string, number> = {};
  for (const r of results) {
    modeSummary[r.mode] = (modeSummary[r.mode] ?? 0) + 1;
    statusSummary[r.status] = (statusSummary[r.status] ?? 0) + 1;
    if (r.status === 'FAIL' || r.status === 'NEEDS_REVIEW') {
      const cat = r.errorCategory ?? (r.status === 'NEEDS_REVIEW' ? 'NEEDS_REVIEW' : 'UNKNOWN');
      failureTaxonomy[cat] = (failureTaxonomy[cat] ?? 0) + 1;
    }
  }

  const total = results.length;
  const compilePass = results.filter((r) => r.finalCompileOk).length;
  const firstCompilePass = results.filter((r) => r.firstPassCompileOk).length;
  const renderPass = results.filter((r) => r.finalRenderOk).length;

  const secTested = results.filter((r) => r.securityPassed !== 'NOT_RUN');
  const secPass = secTested.filter((r) => r.securityPassed === true).length;
  const secNotRun = results.filter((r) => r.securityPassed === 'NOT_RUN').length;

  const interactiveItems = results.filter((r) => r.interactiveExpected);
  const interactivePass = interactiveItems.filter((r) => r.interactiveCorrect === true).length;
  const interactiveNeedsReview = interactiveItems.filter((r) => r.interactiveCorrect === 'NEEDS_REVIEW').length;
  const preFinishPass = interactiveItems.filter((r) => r.preFinishInteractive === true).length;

  const plainQaItems = results.filter((r) => !r.interactiveExpected);
  const plainQaPass = plainQaItems.filter((r) => r.plainQaNoForcedUi === true).length;

  const allLatencies = results.flatMap((r) => r.interactionLatenciesMs);
  const p95 = percentile(allLatencies, 95);

  const pct = (n: number, d: number) => (d === 0 ? 'N/A' : `${((n / d) * 100).toFixed(1)}% (${n}/${d})`);

  const gates: TargetGateEntry[] = [
    {
      metric: '首次编译成功率 (First-pass compile)',
      target: '追踪参考',
      actual: pct(firstCompilePass, total),
      numerator: firstCompilePass,
      denominator: total,
      passed: total === 0 ? 'NOT_RUN' : true,
    },
    {
      metric: '最终编译成功率 (Final compile)',
      target: `>= ${(PHASE06_PROJECT_TARGETS.finalCompileSuccessRate * 100).toFixed(0)}%`,
      actual: pct(compilePass, total),
      numerator: compilePass,
      denominator: total,
      passed: total === 0 ? 'NOT_RUN' : compilePass / total >= PHASE06_PROJECT_TARGETS.finalCompileSuccessRate,
    },
    {
      metric: '最终渲染成功率 (Final render)',
      target: `>= ${(PHASE06_PROJECT_TARGETS.finalRenderSuccessRate * 100).toFixed(0)}%`,
      actual: pct(renderPass, total),
      numerator: renderPass,
      denominator: total,
      passed: total === 0 ? 'NOT_RUN' : renderPass / total >= PHASE06_PROJECT_TARGETS.finalRenderSuccessRate,
    },
    {
      metric: '交互任务正确率 (Interactive correctness)',
      target: `>= ${(PHASE06_PROJECT_TARGETS.interactiveCorrectnessRate * 100).toFixed(0)}%`,
      actual:
        interactiveNeedsReview > 0
          ? `${pct(interactivePass, interactiveItems.length)} [NEEDS_REVIEW=${interactiveNeedsReview}]`
          : pct(interactivePass, interactiveItems.length),
      numerator: interactivePass,
      denominator: interactiveItems.length,
      needsReviewCount: interactiveNeedsReview,
      passed:
        interactiveItems.length === 0
          ? 'NOT_RUN'
          : interactivePass / interactiveItems.length >= PHASE06_PROJECT_TARGETS.interactiveCorrectnessRate,
    },
    {
      metric: '生成结束前可操作比例 (Pre-finish interactive)',
      target: `>= ${(PHASE06_PROJECT_TARGETS.preFinishInteractiveRate * 100).toFixed(0)}%`,
      actual: pct(preFinishPass, interactiveItems.length),
      numerator: preFinishPass,
      denominator: interactiveItems.length,
      passed:
        interactiveItems.length === 0
          ? 'NOT_RUN'
          : preFinishPass / interactiveItems.length >= PHASE06_PROJECT_TARGETS.preFinishInteractiveRate,
    },
    {
      metric: '本地/浏览器交互响应 P95',
      target: `<= ${PHASE06_PROJECT_TARGETS.interactionLatencyP95Ms}ms`,
      actual: allLatencies.length === 0 ? 'N/A' : `${p95}ms (n=${allLatencies.length})`,
      numerator: allLatencies.length,
      denominator: allLatencies.length,
      passed: allLatencies.length === 0 ? 'NOT_RUN' : p95 <= PHASE06_PROJECT_TARGETS.interactionLatencyP95Ms,
    },
    {
      metric: '安全测试通过率 (Security pass)',
      target: '100%',
      actual:
        secTested.length === 0
          ? `NOT_RUN (0/${total} executed)`
          : secNotRun > 0
            ? `${pct(secPass, secTested.length)} [NOT_RUN=${secNotRun}]`
            : pct(secPass, secTested.length),
      numerator: secPass,
      denominator: secTested.length,
      notRunCount: secNotRun,
      passed:
        secTested.length === 0
          ? 'NOT_RUN'
          : secNotRun === 0 && secPass === secTested.length,
    },
    {
      metric: '普通问答不强制生成 UI',
      target: '100%',
      actual: pct(plainQaPass, plainQaItems.length),
      numerator: plainQaPass,
      denominator: plainQaItems.length,
      passed: plainQaItems.length === 0 ? 'NOT_RUN' : plainQaPass === plainQaItems.length,
    },
  ];

  return {
    modeSummary,
    statusSummary,
    gates,
    failureTaxonomy,
    needsReviewCount: statusSummary.NEEDS_REVIEW ?? 0,
    securityNotRunCount: secNotRun,
  };
}
