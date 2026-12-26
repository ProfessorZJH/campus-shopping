import React, { createContext, useContext, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { z } from 'zod/v4';
import {
  defineComponent,
  defineFunction,
  reactive,
  Renderer,
  useStateField,
  type ComponentRenderProps,
  type OpenUIError,
} from '@openuidev/react-lang';
import { ThemeProvider } from '@openuidev/react-ui';
import { openuiLibrary } from '@openuidev/react-ui/genui-lib';
import '@openuidev/react-ui/defaults.css';
import '@openuidev/react-ui/layered/styles/index.css';

export interface ReactOpenUiBridge {
  reportSkuQty: (skuId: string, qty: number) => void;
  reportBudgetYuan: (yuan: number) => void;
}

const CartBridgeContext = createContext<ReactOpenUiBridge | null>(null);

function toNum(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function isSafeImageUrl(url?: string): boolean {
  if (!url) return false;
  const s = url.trim();
  return s.startsWith('/media/') || s.startsWith('https://') || s.startsWith('http://');
}

const CampusProductRowSchema = z.object({
  skuId: z.string().describe('Authoritative SKU ID from locked catalog'),
  title: z.string().describe('Product title'),
  subtitle: z.string().describe('Store, spec, unit price, and stock summary'),
  priceYuan: z.number().describe('Unit price in yuan'),
  maxStock: z.number().describe('Available stock cap'),
  qty: reactive(z.number().describe('Reactive $variable bound to item quantity stepper')),
  imageUrl: z.string().optional().describe('Optional real product image URL from catalog'),
});

const CampusBudgetSliderSchema = z.object({
  label: z.string().describe('Slider label, e.g. 本轮预算上限'),
  min: z.number(),
  max: z.number(),
  step: z.number(),
  unit: z.string().describe('Unit suffix, e.g. 元 or 人'),
  value: reactive(z.number().describe('Reactive $variable bound to this slider')),
});

function CampusProductRowView({
  props,
}: ComponentRenderProps<z.infer<typeof CampusProductRowSchema>>) {
  const bridge = useContext(CartBridgeContext);
  const field = useStateField(props.skuId || 'qty', props.qty);
  const qty = Math.max(0, Math.trunc(toNum(field.value, 0)));
  const unitPrice = Math.max(0, toNum(props.priceYuan, 0));
  const maxCap = Math.max(1, Math.min(20, Math.trunc(toNum(props.maxStock, 20))));
  const lineTotal = qty > 1 ? unitPrice * qty : unitPrice;

  useEffect(() => {
    const skuId = String(props.skuId || '').trim();
    if (bridge && skuId) {
      bridge.reportSkuQty(skuId, qty);
    }
  }, [bridge, props.skuId, qty]);

  const setQty = (next: number) => {
    const clamped = Math.max(0, Math.min(maxCap, Math.trunc(next)));
    if (clamped !== qty) {
      field.setValue(clamped);
    }
  };

  return React.createElement(
    'div',
    {
      className: 'iui-row iui-items-center iui-justify-between iui-border-bottom',
      style: { paddingTop: '10px', paddingBottom: '10px', gap: '12px', width: '100%' },
    },
    React.createElement(
      'div',
      {
        className: 'iui-row iui-items-center',
        style: { flex: '1', minWidth: '0', gap: '10px' },
      },
      isSafeImageUrl(props.imageUrl)
        ? React.createElement('img', {
            src: props.imageUrl,
            alt: props.title || '商品图',
            loading: 'lazy',
            style: {
              width: '44px',
              height: '44px',
              borderRadius: '10px',
              objectFit: 'cover',
              flexShrink: 0,
              border: '1px solid rgba(0, 0, 0, 0.08)',
              background: '#f7f7f7',
            },
          })
        : null,
      React.createElement(
        'div',
        {
          className: 'iui-box iui-display-flex iui-dir-column',
          style: { flex: '1', minWidth: '0', gap: '2px' },
        },
        React.createElement(
          'span',
          {
            className: `iui-text iui-text-sm iui-clamp-1 ${qty > 0 ? 'iui-weight-semibold' : 'iui-weight-medium'} iui-tone-primary`,
          },
          props.title,
        ),
        React.createElement(
          'span',
          { className: 'iui-text iui-text-xs iui-tone-tertiary' },
          props.subtitle,
        ),
      ),
    ),
    React.createElement(
      'div',
      { className: 'iui-row iui-items-center', style: { gap: '12px', flexShrink: 0 } },
      React.createElement(
        'div',
        {
          className: 'iui-box iui-display-flex iui-dir-column iui-items-end',
          style: { gap: '1px' },
        },
        React.createElement(
          'span',
          { className: 'iui-text iui-text-sm iui-weight-semibold iui-tabular iui-tone-primary' },
          `¥${lineTotal.toFixed(2)}`,
        ),
        qty > 1
          ? React.createElement(
              'span',
              { className: 'iui-text iui-text-xs iui-tabular iui-tone-tertiary' },
              `¥${unitPrice.toFixed(2)} × ${qty}`,
            )
          : null,
      ),
      React.createElement(
        'span',
        { className: 'iui-stepper iui-stepper-sm' },
        React.createElement(
          'span',
          { className: 'iui-stepper-control' },
          React.createElement(
            'button',
            {
              type: 'button',
              className: 'iui-stepper-btn',
              'aria-label': '减少',
              disabled: qty <= 0,
              onClick: () => setQty(qty - 1),
            },
            '−',
          ),
          React.createElement('span', { className: 'iui-stepper-value' }, String(qty)),
          React.createElement(
            'button',
            {
              type: 'button',
              className: 'iui-stepper-btn',
              'aria-label': '增加',
              disabled: qty >= maxCap,
              onClick: () => setQty(qty + 1),
            },
            '+',
          ),
        ),
      ),
    ),
  );
}

function CampusBudgetSliderView({
  props,
}: ComponentRenderProps<z.infer<typeof CampusBudgetSliderSchema>>) {
  const bridge = useContext(CartBridgeContext);
  const field = useStateField(props.label || 'budget', props.value);
  const minVal = toNum(props.min, 0);
  const maxVal = Math.max(minVal + 1, toNum(props.max, 100));
  const stepVal = Math.max(1, toNum(props.step, 1));
  const curVal = toNum(field.value, minVal);
  const pct = Math.max(0, Math.min(100, ((curVal - minVal) / (maxVal - minVal)) * 100));

  useEffect(() => {
    const label = String(props.label || '');
    const unit = String(props.unit || '');
    if (bridge && Number.isFinite(curVal) && (/预算/.test(label) || unit === '元')) {
      bridge.reportBudgetYuan(curVal);
    }
  }, [bridge, props.label, props.unit, curVal]);

  return React.createElement(
    'div',
    { className: 'iui-slider', style: { width: '100%' } },
    React.createElement(
      'div',
      { className: 'iui-slider-head' },
      React.createElement('span', { className: 'iui-control-label' }, props.label),
      React.createElement(
        'span',
        { className: 'iui-slider-value' },
        `${curVal}${props.unit || ''}`,
      ),
    ),
    React.createElement(
      'div',
      { className: 'iui-slider-track-wrap' },
      React.createElement(
        'div',
        { className: 'iui-slider-rail', 'aria-hidden': 'true' },
        React.createElement('div', {
          className: 'iui-slider-fill',
          style: { width: `${pct}%` },
        }),
      ),
      React.createElement('input', {
        type: 'range',
        className: 'iui-slider-native',
        min: minVal,
        max: maxVal,
        step: stepVal,
        value: curVal,
        'aria-label': props.label || '滑杆调节',
        onChange: (ev: React.ChangeEvent<HTMLInputElement>) => {
          const next = Number(ev.target.value);
          if (Number.isFinite(next)) {
            field.setValue(next);
          }
        },
      }),
    ),
  );
}

export const campusReactOpenUiLibrary = openuiLibrary.extend({
  components: {
    add: [
      defineComponent({
        name: 'CampusProductRow',
        description:
          'Authoritative campus product row with optional real thumbnail, line subtotal, and interactive stepper bound to $qN.',
        props: CampusProductRowSchema,
        component: CampusProductRowView,
      }),
      defineComponent({
        name: 'CampusBudgetSlider',
        description:
          'Single-number interactive slider bound two-way to a $number variable (e.g. $budget or $people).',
        props: CampusBudgetSliderSchema,
        component: CampusBudgetSliderView,
      }),
    ],
  },
  functions: {
    add: [
      defineFunction({
        name: 'Yuan',
        description: 'Format a numeric yuan amount as ¥XX.XX or -¥XX.XX',
        params: z.object({ amount: z.number() }),
        returns: z.string(),
        fn: ({ amount }) => {
          const n = toNum(amount, 0);
          return n < 0 ? `-¥${Math.abs(n).toFixed(2)}` : `¥${n.toFixed(2)}`;
        },
      }),
      defineFunction({
        name: 'Mul',
        description: 'Multiply two numbers',
        params: z.object({ a: z.number(), b: z.number() }),
        returns: z.number(),
        fn: ({ a, b }) => Number((toNum(a, 0) * toNum(b, 0)).toFixed(2)),
      }),
      defineFunction({
        name: 'Sub',
        description: 'Subtract b from a',
        params: z.object({ a: z.number(), b: z.number() }),
        returns: z.number(),
        fn: ({ a, b }) => Number((toNum(a, 0) - toNum(b, 0)).toFixed(2)),
      }),
      defineFunction({
        name: 'Div',
        description: 'Divide a by b safely',
        params: z.object({ a: z.number(), b: z.number() }),
        returns: z.number(),
        fn: ({ a, b }) => {
          const denom = toNum(b, 0);
          return denom > 0 ? Number((toNum(a, 0) / denom).toFixed(2)) : 0;
        },
      }),
      defineFunction({
        name: 'Pct',
        description: 'Uncapped integer percentage of part / total',
        params: z.object({ part: z.number(), total: z.number() }),
        returns: z.number(),
        fn: ({ part, total }) => {
          const t = toNum(total, 0);
          return t > 0 ? Math.round((toNum(part, 0) / t) * 100) : 0;
        },
      }),
      defineFunction({
        name: 'Gt',
        description: 'Return true if a > b',
        params: z.object({ a: z.number(), b: z.number() }),
        returns: z.boolean(),
        fn: ({ a, b }) => toNum(a, 0) > toNum(b, 0),
      }),
      defineFunction({
        name: 'Eq',
        description: 'Return true if a === b',
        params: z.object({ a: z.unknown(), b: z.unknown() }),
        returns: z.boolean(),
        fn: ({ a, b }) => a === b,
      }),
      defineFunction({
        name: 'If',
        description: 'Return thenVal when cond is true, else elseVal',
        params: z.object({
          cond: z.boolean(),
          thenVal: z.unknown(),
          elseVal: z.unknown(),
        }),
        returns: z.unknown(),
        fn: ({ cond, thenVal, elseVal }) => (cond ? thenVal : elseVal),
      }),
    ],
  },
});

export interface OpenUiIslandRenderProps {
  code: string;
  streaming: boolean;
  mode: 'light' | 'dark';
  bridge: ReactOpenUiBridge;
}

export interface OpenUiIslandHandle {
  update: (next: OpenUiIslandRenderProps) => void;
  unmount: () => void;
}

function renderIslandTree(root: Root, p: OpenUiIslandRenderProps) {
  const onError = (errors: OpenUIError[]) => {
    if (errors.length > 0 && !p.streaming) {
      console.warn('[OpenUI ReactUI]', errors);
    }
  };
  root.render(
    React.createElement(
      ThemeProvider,
      { mode: p.mode },
      React.createElement(
        CartBridgeContext.Provider,
        { value: p.bridge },
        React.createElement(Renderer, {
          response: p.code,
          library: campusReactOpenUiLibrary,
          isStreaming: p.streaming,
          onError,
        }),
      ),
    ),
  );
}

export function mountOpenUiReactIsland(
  container: HTMLElement,
  initial: OpenUiIslandRenderProps,
): OpenUiIslandHandle {
  const root = createRoot(container);
  renderIslandTree(root, initial);
  return {
    update(next: OpenUiIslandRenderProps) {
      renderIslandTree(root, next);
    },
    unmount() {
      root.unmount();
    },
  };
}
