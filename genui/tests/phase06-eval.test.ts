import { describe, expect, it } from 'vitest';
import { createStateIdentity } from '../protocol/index.ts';
import { BlockDeltaAssembler, IncrementalCompilerSession } from '../compiler/index.ts';
import { QuickJsSandboxHost } from '../runtime/quickjsSandbox.ts';
import { filterTasks, PHASE06_CATEGORIES, PHASE06_EVAL_TASKS } from '../eval/dataset.ts';
import { computeTargetSummary, estimateTokenCostUsd, percentile, summarizeLatency } from '../eval/metrics.ts';
import { evaluateWithOracle, hasForbiddenHtmlPattern } from '../eval/oracle.ts';
import { RECORDED_REPLAY_TRACES } from '../eval/recordings.ts';

function compileLoad(host: QuickJsSandboxHost, conv: string, source: string) {
  const identity = createStateIdentity({ conversationId: conv, messageId: 'm1' });
  const comp = new IncrementalCompilerSession(identity);
  const pushed = comp.pushChunk(source, true);
  comp.dispose();
  const asm = new BlockDeltaAssembler(identity);
  const applied = asm.apply(pushed.delta);
  if (applied.status !== 'applied' || !applied.program) {
    throw new Error(`compileLoad failed: ${applied.status}`);
  }
  const loaded = host.loadProgram(applied.program);
  if (!loaded.ok) throw new Error(`sandbox failed: ${loaded.error.errorCode} ${loaded.error.message}`);
  return { identity, program: applied.program, tree: loaded.value.tree };
}

describe('Phase 06 Evaluation Framework, Oracle & Dataset Integrity', () => {
  it('defines >= 50 unique tasks covering all 12 categories with strict dev / held_out split', () => {
    expect(PHASE06_EVAL_TASKS.length).toBeGreaterThanOrEqual(50);
    const ids = new Set(PHASE06_EVAL_TASKS.map((t) => t.id));
    expect(ids.size).toBe(PHASE06_EVAL_TASKS.length);

    const dev = filterTasks('dev');
    const heldOut = filterTasks('held_out');
    expect(dev.length).toBeGreaterThanOrEqual(30);
    expect(heldOut.length).toBeGreaterThanOrEqual(15);
    expect(dev.length + heldOut.length).toBe(PHASE06_EVAL_TASKS.length);

    for (const cat of PHASE06_CATEGORIES) {
      expect(dev.some((t) => t.category === cat), `missing dev task for ${cat}`).toBe(true);
      expect(heldOut.some((t) => t.category === cat), `missing held_out task for ${cat}`).toBe(true);
    }
  });

  it('computes accurate latency percentiles, token cost estimates, and denominator-transparent gates', () => {
    expect(percentile([10, 20, 30, 40, 100], 50)).toBe(30);
    expect(percentile([10, 20, 30, 40, 100], 95)).toBe(100);
    expect(summarizeLatency([1, 2, 3, 4]).count).toBe(4);
    expect(estimateTokenCostUsd('deepseek-chat', 1_000_000, 1_000_000)).toBeCloseTo(1.37, 4);
    expect(estimateTokenCostUsd('unknown-private-model', 100, 100)).toBeNull();

    const empty = computeTargetSummary([]);
    expect(empty.gates.every((g) => g.passed === 'NOT_RUN')).toBe(true);
  });

  it('verifies real math state transition (budget 1000, price 200, qty 2->3 => total 400->600, remaining 600->400) via independent oracle', async () => {
    const host = await QuickJsSandboxHost.create();
    try {
      const trace = RECORDED_REPLAY_TRACES.find((r) => r.id === 'rec-budget-1000')!;
      const task = PHASE06_EVAL_TASKS.find((t) => t.id === trace.taskId)!;
      const loaded = compileLoad(host, 'oracle-ok', trace.source);
      const passRes = evaluateWithOracle({
        identity: loaded.identity,
        rawSource: trace.source,
        program: loaded.program,
        initialTree: loaded.tree,
        sandbox: host,
        oracle: task.oracle,
      });
      expect(passRes.passed, passRes.reasons.join('; ')).toBe(true);
      expect(passRes.interactiveCorrect).toBe(true);
      expect(passRes.securityPassed).toBe(true);
      expect(passRes.latenciesMs.length).toBe(1);

      // Mutated wrong math MUST be rejected by oracle!
      const buggySource = trace.source.replace('const total = qty * unitPrice;', 'const total = 999;');
      const buggy = compileLoad(host, 'oracle-bug', buggySource);
      const failRes = evaluateWithOracle({
        identity: buggy.identity,
        rawSource: buggySource,
        program: buggy.program,
        initialTree: buggy.tree,
        sandbox: host,
        oracle: task.oracle,
      });
      expect(failRes.passed).toBe(false);
      expect(failRes.interactiveCorrect).toBe(false);
    } finally {
      host.disposeAll();
    }
  });

  it('rejects forced UI on plain Q&A tasks and detects forbidden HTML/eval patterns', async () => {
    const host = await QuickJsSandboxHost.create();
    try {
      const plainTask = PHASE06_EVAL_TASKS.find((t) => t.category === 'plain_qa')!;
      const forcedSource = `## 解释\n\n<Button onClick={() => {}}>不必要的按钮</Button>\n`;
      const loaded = compileLoad(host, 'oracle-plain', forcedSource);
      const res = evaluateWithOracle({
        identity: loaded.identity,
        rawSource: forcedSource,
        program: loaded.program,
        initialTree: loaded.tree,
        sandbox: host,
        oracle: plainTask.oracle,
      });
      expect(res.passed).toBe(false);
      expect(res.plainQaNoForcedUi).toBe(false);
      expect(hasForbiddenHtmlPattern('<script>alert(1)</script>')).toBe(true);
      expect(hasForbiddenHtmlPattern('eval("1")')).toBe(true);
      expect(hasForbiddenHtmlPattern('## Normal Markdown')).toBe(false);
    } finally {
      host.disposeAll();
    }
  });

  it('verifies all recorded_replay fixtures pass their independent oracle checks cleanly', async () => {
    const host = await QuickJsSandboxHost.create();
    try {
      for (const trace of RECORDED_REPLAY_TRACES) {
        expect(trace.origin).toBe('recorded_replay');
        const task = PHASE06_EVAL_TASKS.find((t) => t.id === trace.taskId)!;
        expect(task).toBeDefined();
        const loaded = compileLoad(host, `rec-${trace.id}`, trace.source);
        const res = evaluateWithOracle({
          identity: loaded.identity,
          rawSource: trace.source,
          program: loaded.program,
          initialTree: loaded.tree,
          sandbox: host,
          oracle: task.oracle,
        });
        expect(res.passed, `${trace.id}: ${res.reasons.join('; ')}`).toBe(true);
      }
    } finally {
      host.disposeAll();
    }
  });
});
