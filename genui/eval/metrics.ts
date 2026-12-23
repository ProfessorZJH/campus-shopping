/**
 * Phase 06 Evaluation Metrics, Percentiles, Cost Estimator & Acceptance Gates.
 *
 * NOTE: Thresholds below are THIS PROJECT's Phase 06 engineering acceptance targets —
 * they are NOT claimed to be official OpenAI benchmark figures.
 */

export type EvalExecutionMode = 'live' | 'recorded_replay' | 'mock-test';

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

export function summarizeLatency(values: readonly number[]): {
  count: number;
  min: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
  mean: number;
} {
  if (values.length === 0) {
    return { count: 0, min: 0, p50: 0, p95: 0, p99: 0, max: 0, mean: 0 };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    count: sorted.length,
    min: Number(sorted[0].toFixed(3)),
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    max: Number(sorted[sorted.length - 1].toFixed(3)),
    mean: Number((sum / sorted.length).toFixed(3)),
  };
}

export interface EvalTaskResult {
  readonly taskId: string;
  readonly split: 'dev' | 'held_out';
  readonly category: string;
  readonly mode: EvalExecutionMode;
  readonly status: 'PASS' | 'FAIL' | 'NOT_RUN';
  readonly firstPassCompileOk: boolean;
  readonly finalCompileOk: boolean;
  readonly firstPassRenderOk: boolean;
  readonly finalRenderOk: boolean;
  readonly interactiveExpected: boolean;
  readonly interactiveCorrect: boolean | null;
  readonly preFinishInteractive: boolean | null;
  readonly plainQaNoForcedUi: boolean | null;
  readonly securityPassed: boolean;
  readonly repairAttempts: number;
  readonly repairSucceeded: boolean | null;
  readonly errorCategory: string | null;
  readonly errorDetail: string | null;
  readonly timings: {
    readonly modelFirstTokenMs: number | null;
    readonly firstVisibleTextMs: number | null;
    readonly firstUiMs: number | null;
    readonly firstInteractiveMs: number | null;
    readonly totalMs: number | null;
    readonly compileTotalMs: number;
    readonly sandboxLoadMs: number;
  };
  readonly interactionLatenciesMs: readonly number[];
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
  readonly passed: boolean | 'NOT_RUN';
}

export function computeTargetSummary(results: readonly EvalTaskResult[]): {
  modeSummary: Record<string, number>;
  gates: TargetGateEntry[];
  failureTaxonomy: Record<string, number>;
} {
  const modeSummary: Record<string, number> = {};
  const failureTaxonomy: Record<string, number> = {};
  for (const r of results) {
    modeSummary[r.mode] = (modeSummary[r.mode] ?? 0) + 1;
    if (r.status === 'FAIL') {
      const cat = r.errorCategory ?? 'UNKNOWN';
      failureTaxonomy[cat] = (failureTaxonomy[cat] ?? 0) + 1;
    }
  }

  const total = results.length;
  const compilePass = results.filter((r) => r.finalCompileOk).length;
  const firstCompilePass = results.filter((r) => r.firstPassCompileOk).length;
  const renderPass = results.filter((r) => r.finalRenderOk).length;
  const secPass = results.filter((r) => r.securityPassed).length;

  const interactiveItems = results.filter((r) => r.interactiveExpected);
  const interactivePass = interactiveItems.filter((r) => r.interactiveCorrect === true).length;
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
      actual: pct(interactivePass, interactiveItems.length),
      numerator: interactivePass,
      denominator: interactiveItems.length,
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
      metric: '本地交互响应 P95',
      target: `<= ${PHASE06_PROJECT_TARGETS.interactionLatencyP95Ms}ms`,
      actual: allLatencies.length === 0 ? 'N/A' : `${p95}ms (n=${allLatencies.length})`,
      numerator: allLatencies.length,
      denominator: allLatencies.length,
      passed: allLatencies.length === 0 ? 'NOT_RUN' : p95 <= PHASE06_PROJECT_TARGETS.interactionLatencyP95Ms,
    },
    {
      metric: '安全测试通过率 (Security pass)',
      target: '100%',
      actual: pct(secPass, total),
      numerator: secPass,
      denominator: total,
      passed: total === 0 ? 'NOT_RUN' : secPass === total,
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

  return { modeSummary, gates, failureTaxonomy };
}
