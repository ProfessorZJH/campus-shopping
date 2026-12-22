import { z } from 'zod';
import { createParser, createStreamingParser } from '@openuidev/lang-core';
import { performance } from 'node:perf_hooks';
import { createRouteBSession, routeBLibrary } from './openuiRuntimeAdapter.ts';

z.config({ jitless: true });

const schemaJson = routeBLibrary.toJSONSchema();

/**
 * Route A (#144 pattern): One-shot full re-parse via `createParser().parse()`,
 * without mounting OpenUI's reactive runtime.
 */
export function runRouteAOneShot(source: string) {
  const t0 = performance.now();
  const parser = createParser(schemaJson);
  const parsed = parser.parse(source);
  const ms = performance.now() - t0;
  return {
    route: 'Route A (#144 one-shot OpenUI parse-only)',
    parseMs: Number(ms.toFixed(3)),
    hasRoot: Boolean(parsed.root),
    errorCount: parsed.meta.errors.length,
  };
}

/**
 * Route B (Official `@openuidev/lang-core@1.3.1/runtime` full reactive runtime):
 * Measures real streaming parse + runtime init + initial render + reactive state/action execution.
 */
export function runRouteBStreamingParseOnly(chunks: string[]) {
  const t0 = performance.now();
  const sp = createStreamingParser(schemaJson);
  const perChunkMs: number[] = [];
  let lastResult = sp.getResult();
  for (const chunk of chunks) {
    const c0 = performance.now();
    lastResult = sp.push(chunk);
    perChunkMs.push(Number((performance.now() - c0).toFixed(3)));
  }
  const totalMs = Number((performance.now() - t0).toFixed(3));
  return {
    route: 'Route B (OpenUI createStreamingParser)',
    totalMs,
    perChunkMs,
    hasRoot: Boolean(lastResult.root),
    errorCount: lastResult.meta.errors.length,
  };
}

export async function runRouteBReactiveCycle(
  source: string,
  steps: Array<
    | { kind: 'set'; target: string; value: unknown }
    | { kind: 'action'; propId: string }
  >,
) {
  const tInit0 = performance.now();
  const session = createRouteBSession();
  const initMs = performance.now() - tInit0;

  try {
    const tRender0 = performance.now();
    const initial = session.render(source, false);
    const firstRenderMs = performance.now() - tRender0;

    const interactionSamplesMs: number[] = [];
    for (const step of steps) {
      const ti0 = performance.now();
      if (step.kind === 'set') {
        session.setBinding(step.target, step.value);
      } else {
        const node = session.findByPropId(step.propId);
        if (!node) throw new Error(`Route B node "${step.propId}" not found`);
        await session.triggerNodeAction(node);
      }
      interactionSamplesMs.push(Number((performance.now() - ti0).toFixed(3)));
    }

    return {
      ok: initial.errors.length === 0,
      initMs: Number(initMs.toFixed(3)),
      firstRenderMs: Number(firstRenderMs.toFixed(3)),
      interactionSamplesMs,
      finalState: session.getStateSnapshot(),
      errorCount: initial.errors.length,
    };
  } finally {
    session.dispose();
  }
}
