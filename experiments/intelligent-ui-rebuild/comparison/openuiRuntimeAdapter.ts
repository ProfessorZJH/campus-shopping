import { z } from 'zod';
import {
  action,
  createLibrary,
  defineComponent,
  type ElementNode,
} from '@openuidev/lang-core';
import {
  createRendererRuntime,
  reactive,
  type RendererRuntime,
  type RendererTree,
  type RendererView,
} from '@openuidev/lang-core/runtime';

// Strict CSP compatibility (same as #144)
z.config({ jitless: true });

export type CapabilitySupportStatus =
  | 'SUPPORTED'
  | 'PARTIALLY_SUPPORTED'
  | 'UNSUPPORTED'
  | 'NOT_IMPLEMENTED_IN_TEST'
  | 'NOT_MEASURED';

/**
 * Official @openuidev/lang-core@1.3.1 Library using native `reactive(...)` and `action()` schemas
 * mirroring the exact same primitive capability surface as Route C for apples-to-apples testing.
 */
export function createRouteBLibrary() {
  const Stack = defineComponent({
    name: 'Stack',
    props: z.object({
      id: z.string().optional(),
      children: z.array(z.any()),
    }),
    description: 'Vertical stack container',
    component: null,
  });

  const Row = defineComponent({
    name: 'Row',
    props: z.object({
      id: z.string().optional(),
      children: z.array(z.any()),
    }),
    description: 'Horizontal row container',
    component: null,
  });

  const Grid = defineComponent({
    name: 'Grid',
    props: z.object({
      id: z.string().optional(),
      columns: z.number(),
      children: z.array(z.any()),
    }),
    description: 'Responsive grid container',
    component: null,
  });

  const Heading = defineComponent({
    name: 'Heading',
    props: z.object({
      id: z.string().optional(),
      text: z.string(),
      level: z.number().optional(),
    }),
    description: 'Heading text',
    component: null,
  });

  const Text = defineComponent({
    name: 'Text',
    props: z.object({
      id: z.string().optional(),
      text: z.any(),
    }),
    description: 'Body text',
    component: null,
  });

  const Metric = defineComponent({
    name: 'Metric',
    props: z.object({
      id: z.string().optional(),
      label: z.string(),
      value: z.any(),
      hint: z.string().optional(),
    }),
    description: 'KPI metric card',
    component: null,
  });

  const Progress = defineComponent({
    name: 'Progress',
    props: z.object({
      id: z.string().optional(),
      label: z.string(),
      value: z.number(),
      max: z.number(),
    }),
    description: 'Progress indicator',
    component: null,
  });

  const Alert = defineComponent({
    name: 'Alert',
    props: z.object({
      id: z.string().optional(),
      tone: z.string().optional(),
      title: z.string(),
      text: z.string(),
    }),
    description: 'Status callout alert',
    component: null,
  });

  const Button = defineComponent({
    name: 'Button',
    props: z.object({
      id: z.string().optional(),
      label: z.string(),
      variant: z.string().optional(),
      disabled: z.boolean().optional(),
      action: action().optional(),
    }),
    description: 'Interactive button executing ActionPlan',
    component: null,
  });

  const Slider = defineComponent({
    name: 'Slider',
    props: z.object({
      id: z.string().optional(),
      label: z.string(),
      min: z.number(),
      max: z.number(),
      step: z.number().optional(),
      value: reactive(z.number()),
    }),
    description: 'Reactive numeric slider bound to $var',
    component: null,
  });

  const Input = defineComponent({
    name: 'Input',
    props: z.object({
      id: z.string().optional(),
      label: z.string(),
      value: reactive(z.string()),
      placeholder: z.string().optional(),
    }),
    description: 'Reactive text/number input bound to $var',
    component: null,
  });

  const Select = defineComponent({
    name: 'Select',
    props: z.object({
      id: z.string().optional(),
      label: z.string(),
      value: reactive(z.string()),
      options: z.array(z.object({ label: z.string(), value: z.string() })),
    }),
    description: 'Reactive select dropdown bound to $var',
    component: null,
  });

  const Checkbox = defineComponent({
    name: 'Checkbox',
    props: z.object({
      id: z.string().optional(),
      label: z.string(),
      checked: reactive(z.boolean()),
    }),
    description: 'Reactive checkbox bound to $var',
    component: null,
  });

  const Badge = defineComponent({
    name: 'Badge',
    props: z.object({
      id: z.string().optional(),
      label: z.any(),
      tone: z.string().optional(),
    }),
    description: 'Compact badge',
    component: null,
  });

  return createLibrary({
    root: 'Stack',
    components: [
      Stack,
      Row,
      Grid,
      Heading,
      Text,
      Metric,
      Progress,
      Alert,
      Button,
      Slider,
      Input,
      Select,
      Checkbox,
      Badge,
    ],
  });
}

export const routeBLibrary = createRouteBLibrary();

export interface RouteBSession {
  runtime: RendererRuntime;
  render(source: string, isStreaming?: boolean): { view: RendererView; tree: RendererTree; errors: unknown[] };
  getStateSnapshot(): Record<string, unknown>;
  setBinding(varName: string, value: unknown): void;
  triggerNodeAction(node: ElementNode): Promise<void>;
  findByPropId(id: string): ElementNode | null;
  dispose(): void;
}

function searchElementByPropId(node: unknown, id: string): ElementNode | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = searchElementByPropId(item, id);
      if (hit) return hit;
    }
    return null;
  }
  const rec = node as Partial<ElementNode> & { props?: Record<string, unknown> };
  if (rec.type === 'element' && rec.props && rec.props.id === id) {
    return rec as ElementNode;
  }
  if (rec.props && typeof rec.props === 'object') {
    for (const v of Object.values(rec.props)) {
      const hit = searchElementByPropId(v, id);
      if (hit) return hit;
    }
  }
  return null;
}

/**
 * Creates a full reactive Route B session backed directly by `@openuidev/lang-core/runtime`
 * `createRendererRuntime` (Store + ActionPlan + Pratt evaluator + 14 built-ins).
 */
export function createRouteBSession(): RouteBSession {
  let latestErrors: unknown[] = [];
  let lastSource = '';
  let lastStreaming = false;
  let lastFrame: { view: RendererView; tree: RendererTree } | null = null;

  const runtime = createRendererRuntime({
    library: routeBLibrary,
    callbacks: () => ({
      onError(errs) {
        latestErrors = errs;
      },
    }),
  });
  runtime.mount();

  function render(source: string, isStreaming = false) {
    lastSource = source;
    lastStreaming = isStreaming;
    latestErrors = [];
    const frame = runtime.render(source, isStreaming);
    runtime.commit();
    // Re-render after commit so initial $var defaults initialized in commit() are reflected immediately
    const settled = runtime.render(source, isStreaming);
    runtime.commit();
    lastFrame = settled;
    return { view: settled.view, tree: settled.tree, errors: [...latestErrors] };
  }

  return {
    runtime,
    render,
    getStateSnapshot() {
      return lastFrame ? { ...lastFrame.view.store.getSnapshot() } : {};
    },
    setBinding(varName: string, value: unknown) {
      if (!lastFrame) throw new Error('Route B session not rendered yet');
      lastFrame.view.store.set(varName, value);
      lastFrame = runtime.render(lastSource, lastStreaming);
      runtime.commit();
    },
    async triggerNodeAction(node: ElementNode) {
      if (!lastFrame) throw new Error('Route B session not rendered yet');
      const act = node.props?.action as Parameters<RendererView['triggerAction']>[2];
      await lastFrame.view.triggerAction(String(node.props?.label ?? ''), undefined, act);
      lastFrame = runtime.render(lastSource, lastStreaming);
      runtime.commit();
    },
    findByPropId(id: string) {
      if (!lastFrame?.tree.root) return null;
      return searchElementByPropId(lastFrame.tree.root, id);
    },
    dispose() {
      runtime.unmount();
    },
  };
}
