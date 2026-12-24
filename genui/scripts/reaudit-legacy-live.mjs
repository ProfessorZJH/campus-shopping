/**
 * Offline re-audit of historical `c904f6da` DeepSeek outputs (`var/verify/.../live-54-v2/*.mdx`)
 * using the NEW strict semantic multi-step oracle.
 *
 * HONESTY NOTICE: This does NOT make any new LLM API calls — it re-evaluates
 * previously saved model sources strictly to reveal how many prior "PASS" results
 * fail or drop to `NEEDS_REVIEW` once smoke-only passes are eliminated.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createStateIdentity } from '../protocol/index.ts';
import { BlockDeltaAssembler, IncrementalCompilerSession } from '../compiler/index.ts';
import { QuickJsSandboxHost } from '../runtime/quickjsSandbox.ts';
import { filterTasks } from '../eval/dataset.ts';
import { evaluateWithOracle } from '../eval/oracle.ts';
import { computeTargetSummary } from '../eval/metrics.ts';

const repoDir = path.resolve(process.cwd(), '..');
const srcDir = path.join(repoDir, 'var', 'verify', 'genui-rebuild-phase-06', 'live-54-v2');
const outPath = path.join(repoDir, 'var', 'verify', 'genui-rebuild-phase-06', 'phase06-legacy-v2-reaudit.json');

const legacyTasks = filterTasks('legacy_all');
const sandbox = await QuickJsSandboxHost.create();
const results = [];

try {
  for (const task of legacyTasks) {
    const file = path.join(srcDir, `${task.id}.mdx`);
    if (!fs.existsSync(file)) {
      results.push({
        taskId: task.id,
        split: task.split,
        category: task.category,
        mode: 'recorded_replay',
        status: 'NOT_RUN',
        firstPassCompileOk: false,
        finalCompileOk: false,
        firstPassRenderOk: false,
        finalRenderOk: false,
        interactiveExpected: task.oracle.expectsInteractiveUi,
        interactiveCorrect: null,
        preFinishInteractive: null,
        plainQaNoForcedUi: null,
        securityPassed: 'NOT_RUN',
        repairAttempts: 0,
        repairSucceeded: null,
        errorCategory: 'MISSING_SOURCE',
        errorDetail: `${task.id}.mdx not found`,
        timings: { modelFirstTokenMs: null, firstVisibleTextMs: null, firstUiMs: null, firstInteractiveMs: null, totalMs: null, compileTotalMs: 0, sandboxLoadMs: 0 },
        interactionLatenciesMs: [],
        compileCount: 0,
        sseBytes: 0,
        tokenUsage: { promptTokens: 0, completionTokens: 0, reasoningTokens: 0, totalTokens: 0 },
        estimatedCostUsd: null,
      });
      continue;
    }

    const rawSource = fs.readFileSync(file, 'utf8');
    const id = createStateIdentity({ conversationId: 'reaudit-v2', messageId: task.id });
    const comp = new IncrementalCompilerSession(id);
    let finalCompileOk = false;
    let finalRenderOk = false;
    let oracleRes = null;
    try {
      const pushed = comp.pushChunk(rawSource, true);
      const asm = new BlockDeltaAssembler(id);
      const assembled = asm.apply(pushed.delta);
      finalCompileOk = assembled.status === 'applied' && Boolean(assembled.program) && !pushed.diagnostics.some((d) => d.severity === 'error');
      if (finalCompileOk && assembled.program) {
        const loaded = sandbox.loadProgram(assembled.program);
        finalRenderOk = loaded.ok;
        if (loaded.ok) {
          oracleRes = evaluateWithOracle({
            identity: id,
            rawSource,
            program: assembled.program,
            initialTree: loaded.value.tree,
            sandbox,
            oracle: task.oracle,
          });
        }
      }
    } catch {
      finalCompileOk = false;
    } finally {
      comp.dispose();
    }

    const status = !finalCompileOk || !finalRenderOk
      ? 'FAIL'
      : (oracleRes?.status ?? 'FAIL');

    results.push({
      taskId: task.id,
      split: task.split,
      category: task.category,
      mode: 'recorded_replay',
      status,
      firstPassCompileOk: finalCompileOk,
      finalCompileOk,
      firstPassRenderOk: finalRenderOk,
      finalRenderOk,
      interactiveExpected: task.oracle.expectsInteractiveUi,
      interactiveCorrect: oracleRes?.interactiveCorrect ?? (task.oracle.expectsInteractiveUi ? false : null),
      preFinishInteractive: null,
      plainQaNoForcedUi: oracleRes?.plainQaNoForcedUi ?? null,
      securityPassed: oracleRes ? oracleRes.securityPassed : 'NOT_RUN',
      repairAttempts: 0,
      repairSucceeded: null,
      errorCategory: status === 'PASS' ? null : (oracleRes?.reasons[0]?.split(':')[0] ?? (!finalCompileOk ? 'COMPILE_FAIL' : 'RENDER_FAIL')),
      errorDetail: status === 'PASS' ? null : (oracleRes?.reasons.join('; ') ?? null),
      stepsExecuted: oracleRes?.stepsExecuted ?? 0,
      stepReports: oracleRes?.stepReports ?? [],
      timings: { modelFirstTokenMs: null, firstVisibleTextMs: null, firstUiMs: null, firstInteractiveMs: null, totalMs: null, compileTotalMs: 0, sandboxLoadMs: 0 },
      interactionLatenciesMs: oracleRes?.latenciesMs ?? [],
      compileCount: 1,
      sseBytes: 0,
      tokenUsage: { promptTokens: 0, completionTokens: 0, reasoningTokens: 0, totalTokens: 0 },
      estimatedCostUsd: null,
    });
  }
} finally {
  sandbox.disposeAll();
}

const summary = computeTargetSummary(results);
const legacyHo = results.filter((r) => r.split === 'legacy_held_out');
const report = {
  notice: 'OFFLINE RE-AUDIT of historical c904f6da live-54-v2/*.mdx outputs under the NEW strict semantic oracle. NOT a new live API run.',
  timestamp: new Date().toISOString(),
  totalTasks: results.length,
  legacyHeldOutSummary: {
    total: legacyHo.length,
    pass: legacyHo.filter((r) => r.status === 'PASS').length,
    fail: legacyHo.filter((r) => r.status === 'FAIL').length,
    needsReview: legacyHo.filter((r) => r.status === 'NEEDS_REVIEW').length,
  },
  ...summary,
  results,
};
fs.writeFileSync(outPath, JSON.stringify(report, null, 2), 'utf8');
console.log(JSON.stringify({
  notice: report.notice,
  statusSummary: report.statusSummary,
  legacyHeldOutSummary: report.legacyHeldOutSummary,
  securityNotRunCount: report.securityNotRunCount,
  failureTaxonomy: report.failureTaxonomy,
  gates: report.gates,
}, null, 2));
