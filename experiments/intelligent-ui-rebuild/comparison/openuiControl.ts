import { z } from 'zod';
import {
  createLibrary,
  createParser,
  createStreamingParser,
  defineComponent,
} from '@openuidev/lang-core';
import { performance } from 'node:perf_hooks';

// Ensure strict CSP compatibility (same pattern as #144 zodCspInit.ts)
z.config({ jitless: true });

function buildControlLibrary() {
  const Stack = defineComponent({
    name: 'Stack',
    props: z.object({ children: z.array(z.any()) }),
    description: 'Vertical container',
    component: null,
  });
  const Row = defineComponent({
    name: 'Row',
    props: z.object({ children: z.array(z.any()) }),
    description: 'Horizontal container',
    component: null,
  });
  const Grid = defineComponent({
    name: 'Grid',
    props: z.object({ columns: z.number(), children: z.array(z.any()) }),
    description: 'Grid layout',
    component: null,
  });
  const Heading = defineComponent({
    name: 'Heading',
    props: z.object({ text: z.string(), level: z.number().optional() }),
    description: 'Heading',
    component: null,
  });
  const Metric = defineComponent({
    name: 'Metric',
    props: z.object({ label: z.string(), value: z.any() }),
    description: 'Metric',
    component: null,
  });
  const Progress = defineComponent({
    name: 'Progress',
    props: z.object({ label: z.string(), value: z.any(), max: z.any() }),
    description: 'Progress',
    component: null,
  });
  const Slider = defineComponent({
    name: 'Slider',
    props: z.object({ label: z.string(), min: z.number(), max: z.number(), value: z.any() }),
    description: 'Slider',
    component: null,
  });
  const Button = defineComponent({
    name: 'Button',
    props: z.object({ label: z.string(), variant: z.string().optional() }),
    description: 'Button',
    component: null,
  });

  return createLibrary({
    root: 'Stack',
    components: [Stack, Row, Grid, Heading, Metric, Progress, Slider, Button],
  });
}

const controlLibrary = buildControlLibrary();
const schemaJson = controlLibrary.toJSONSchema();

/**
 * Route A (#144 pattern): One-shot full re-parse via `createParser().parse()` on every chunk,
 * zero expression evaluation, zero model-authored callbacks.
 */
export function runRouteAOneShot(source: string) {
  const t0 = performance.now();
  const parser = createParser(schemaJson);
  const parsed = parser.parse(source);
  const ms = performance.now() - t0;
  return {
    route: 'Route A (#144 one-shot OpenUI)',
    parseMs: Number(ms.toFixed(3)),
    hasRoot: Boolean(parsed.root),
    errorCount: parsed.meta.errors.length,
    evaluatesReactiveExpressions: false,
    supportsModelCallbacks: false,
  };
}

/**
 * Route B (Native @openuidev/lang-core streaming parser):
 * Uses `createStreamingParser(schemaJson)` incrementally pushing chunks.
 */
export function runRouteBStreaming(chunks: string[]) {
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
    route: 'Route B (OpenUI native createStreamingParser)',
    totalMs,
    perChunkMs,
    hasRoot: Boolean(lastResult.root),
    errorCount: lastResult.meta.errors.length,
    supportsArbitraryJsClosures: false,
    supportsDynamicListFilterSortCallbacks: false,
  };
}
