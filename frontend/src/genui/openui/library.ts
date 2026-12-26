import { defineComponent as defineVueComponent, h, inject, watchEffect } from 'vue';
import { z } from 'zod/v4';
import {
  createLibrary,
  defineComponent,
  defineFunction,
  RenderNode,
  useIsStreaming,
  useStateField,
  useTriggerAction,
  type ComponentRenderProps,
} from '@openuidev/vue-lang';
import IuiAlert from '../iui/renderer/primitives/IuiAlert.vue';
import IuiBarChart from '../iui/renderer/primitives/IuiBarChart.vue';
import IuiButton from '../iui/renderer/primitives/IuiButton.vue';
import IuiDonutChart from '../iui/renderer/primitives/IuiDonutChart.vue';
import IuiMetric from '../iui/renderer/primitives/IuiMetric.vue';
import IuiProgress from '../iui/renderer/primitives/IuiProgress.vue';
import IuiSegmented from '../iui/renderer/primitives/IuiSegmented.vue';
import IuiSlider from '../iui/renderer/primitives/IuiSlider.vue';
import IuiStepper from '../iui/renderer/primitives/IuiStepper.vue';
import IuiTable from '../iui/renderer/primitives/IuiTable.vue';
import {
  AlertSchema,
  BarChartSchema,
  ButtonSchema,
  CardSchema,
  CompareCardSchema,
  DonutChartSchema,
  GridSchema,
  MetricSchema,
  OPENUI_CART_BRIDGE_KEY,
  ProductRowSchema,
  ProgressSchema,
  RowSchema,
  SegmentedSchema,
  SliderSchema,
  StackSchema,
  SubtleGroupSchema,
  TableSchema,
  TextSchema,
} from './schemas.ts';

function toNum(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

const StackView = defineVueComponent({
  name: 'OpenUiStackView',
  props: ['props', 'renderNode', 'statementId'],
  setup(p: ComponentRenderProps<typeof StackSchema>) {
    return () => {
      const gap = p.props.gap === 'sm' ? '10px' : p.props.gap === 'lg' ? '18px' : '14px';
      return h('div', { class: 'iui-stack', style: { gap } }, [
        h(RenderNode, { value: p.props.children }),
      ]);
    };
  },
});

const CardView = defineVueComponent({
  name: 'OpenUiCardView',
  props: ['props', 'renderNode', 'statementId'],
  setup(p: ComponentRenderProps<typeof CardSchema>) {
    return () => {
      const toneClass =
        p.props.statusTone === 'danger'
          ? 'iui-tone-danger'
          : p.props.statusTone === 'success'
            ? 'iui-tone-success'
            : p.props.statusTone === 'accent'
              ? 'iui-tone-accent'
              : 'iui-tone-tertiary';
      return h('section', { class: 'iui-stack iui-stack--card', style: { gap: '14px' } }, [
        h(
          'div',
          {
            class: 'iui-row iui-items-center iui-justify-between',
            style: { gap: '8px' },
          },
          [
            h(
              'span',
              { class: 'iui-text iui-text-lg iui-weight-semibold iui-tone-primary' },
              p.props.title,
            ),
            p.props.status
              ? h(
                  'span',
                  { class: `iui-text iui-text-xs iui-weight-medium ${toneClass}` },
                  p.props.status,
                )
              : null,
          ],
        ),
        h(RenderNode, { value: p.props.children }),
      ]);
    };
  },
});

const SubtleGroupView = defineVueComponent({
  name: 'OpenUiSubtleGroupView',
  props: ['props', 'renderNode', 'statementId'],
  setup(p: ComponentRenderProps<typeof SubtleGroupSchema>) {
    return () => {
      const gap = p.props.gap === 'lg' ? '14px' : p.props.gap === 'md' ? '11px' : '8px';
      return h('div', { class: 'iui-stack iui-stack--subtle', style: { gap } }, [
        h(RenderNode, { value: p.props.children }),
      ]);
    };
  },
});

const GridView = defineVueComponent({
  name: 'OpenUiGridView',
  props: ['props', 'renderNode', 'statementId'],
  setup(p: ComponentRenderProps<typeof GridSchema>) {
    return () => {
      const cols = Math.max(2, Math.min(3, Math.trunc(toNum(p.props.columns, 2))));
      return h(
        'div',
        {
          class: 'iui-grid',
          style: { gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`, gap: '12px' },
        },
        [h(RenderNode, { value: p.props.children })],
      );
    };
  },
});

const RowView = defineVueComponent({
  name: 'OpenUiRowView',
  props: ['props', 'renderNode', 'statementId'],
  setup(p: ComponentRenderProps<typeof RowSchema>) {
    return () => {
      const justifyClass =
        p.props.justify === 'between'
          ? 'iui-justify-between'
          : p.props.justify === 'end'
            ? 'iui-justify-end'
            : 'iui-justify-start';
      return h(
        'div',
        { class: `iui-row iui-wrap iui-items-center ${justifyClass}`, style: { gap: '8px' } },
        [h(RenderNode, { value: p.props.children })],
      );
    };
  },
});

const MetricView = defineVueComponent({
  name: 'OpenUiMetricView',
  props: ['props', 'renderNode', 'statementId'],
  setup(p: ComponentRenderProps<typeof MetricSchema>) {
    return () =>
      h(IuiMetric, {
        label: p.props.label,
        value: p.props.value,
        tone: p.props.tone || 'default',
        hint: p.props.hint,
      });
  },
});

const ProgressView = defineVueComponent({
  name: 'OpenUiProgressView',
  props: ['props', 'renderNode', 'statementId'],
  setup(p: ComponentRenderProps<typeof ProgressSchema>) {
    return () =>
      h(IuiProgress, {
        label: p.props.label,
        value: toNum(p.props.value, 0),
        max: Math.max(1, toNum(p.props.max, 100)),
        tone: p.props.tone || 'default',
        showPercent: true,
      });
  },
});

const AlertView = defineVueComponent({
  name: 'OpenUiAlertView',
  props: ['props', 'renderNode', 'statementId'],
  setup(p: ComponentRenderProps<typeof AlertSchema>) {
    return () =>
      h(IuiAlert, {
        text: p.props.text,
        tone: p.props.tone || 'info',
      });
  },
});

const SliderView = defineVueComponent({
  name: 'OpenUiSliderView',
  props: ['props', 'renderNode', 'statementId'],
  setup(p: ComponentRenderProps<typeof SliderSchema>) {
    const bridge = inject(OPENUI_CART_BRIDGE_KEY, null);
    const field = useStateField(
      () => p.props.label || 'slider',
      () => p.props.value,
    );

    watchEffect(() => {
      const label = String(p.props.label || '');
      const unit = String(p.props.unit || '');
      const val = toNum(field.value, NaN);
      if (bridge && Number.isFinite(val) && (/预算/.test(label) || unit === '元')) {
        bridge.reportBudgetYuan(val);
      }
    });

    return () =>
      h(IuiSlider, {
        label: p.props.label,
        min: toNum(p.props.min, 0),
        max: toNum(p.props.max, 100),
        step: Math.max(1, toNum(p.props.step, 1)),
        unit: p.props.unit || '',
        value: toNum(field.value, toNum(p.props.min, 0)),
        eventId: 'openui-slider',
        onDispatch: (_evId: string, payload: unknown) => {
          const next = toNum(payload, NaN);
          if (Number.isFinite(next)) {
            field.setValue(next);
          }
        },
      });
  },
});

const ProductRowView = defineVueComponent({
  name: 'OpenUiProductRowView',
  props: ['props', 'renderNode', 'statementId'],
  setup(p: ComponentRenderProps<typeof ProductRowSchema>) {
    const bridge = inject(OPENUI_CART_BRIDGE_KEY, null);
    const field = useStateField(
      () => p.props.skuId || 'qty',
      () => p.props.qty,
    );

    watchEffect(() => {
      const skuId = String(p.props.skuId || '').trim();
      const qty = Math.max(0, Math.trunc(toNum(field.value, 0)));
      if (bridge && skuId) {
        bridge.reportSkuQty(skuId, qty);
      }
    });

    return () => {
      const qty = Math.max(0, Math.trunc(toNum(field.value, 0)));
      const unitPrice = Math.max(0, toNum(p.props.priceYuan, 0));
      const lineTotal = qty > 1 ? unitPrice * qty : unitPrice;
      const maxCap = Math.max(1, Math.min(20, Math.trunc(toNum(p.props.maxStock, 20))));

      return h(
        'div',
        {
          class: 'iui-row iui-items-center iui-justify-between iui-border-bottom',
          style: { paddingTop: '10px', paddingBottom: '10px', gap: '10px' },
        },
        [
          h(
            'div',
            {
              class: 'iui-box iui-display-flex iui-dir-column',
              style: { flex: '1', minWidth: '0', gap: '2px' },
            },
            [
              h(
                'span',
                {
                  class: `iui-text iui-text-sm iui-clamp-1 ${qty > 0 ? 'iui-weight-semibold' : 'iui-weight-medium'} iui-tone-primary`,
                },
                p.props.title,
              ),
              h('span', { class: 'iui-text iui-text-xs iui-tone-tertiary' }, p.props.subtitle),
            ],
          ),
          h('div', { class: 'iui-row iui-items-center', style: { gap: '12px', flexShrink: '0' } }, [
            h(
              'div',
              {
                class: 'iui-box iui-display-flex iui-dir-column iui-items-end',
                style: { gap: '1px' },
              },
              [
                h(
                  'span',
                  {
                    class: 'iui-text iui-text-sm iui-weight-semibold iui-tabular iui-tone-primary',
                  },
                  `¥${lineTotal.toFixed(2)}`,
                ),
                qty > 1
                  ? h(
                      'span',
                      { class: 'iui-text iui-text-xs iui-tabular iui-tone-tertiary' },
                      `¥${unitPrice.toFixed(2)} × ${qty}`,
                    )
                  : null,
              ],
            ),
            h(IuiStepper, {
              size: 'sm',
              value: qty,
              min: 0,
              max: maxCap,
              eventId: `qty-${p.props.skuId}`,
              onDispatch: (_evId: string, payload: unknown) => {
                const next = Math.max(0, Math.min(maxCap, Math.trunc(toNum(payload, 0))));
                field.setValue(next);
              },
            }),
          ]),
        ],
      );
    };
  },
});

const CompareCardView = defineVueComponent({
  name: 'OpenUiCompareCardView',
  props: ['props', 'renderNode', 'statementId'],
  setup(p: ComponentRenderProps<typeof CompareCardSchema>) {
    const bridge = inject(OPENUI_CART_BRIDGE_KEY, null);
    const field = useStateField(
      () => p.props.skuId || 'cmp-qty',
      () => p.props.qty,
    );

    watchEffect(() => {
      const skuId = String(p.props.skuId || '').trim();
      const qty = Math.max(0, Math.trunc(toNum(field.value, 0)));
      if (bridge && skuId) {
        bridge.reportSkuQty(skuId, qty);
      }
    });

    return () => {
      const qty = Math.max(0, Math.trunc(toNum(field.value, 0)));
      const maxCap = Math.max(1, Math.min(20, Math.trunc(toNum(p.props.maxStock, 20))));
      const isBest = Boolean(p.props.badge);
      return h(
        'div',
        {
          class:
            'iui-box iui-display-flex iui-dir-column iui-surface-subtle iui-border-hairline iui-radius-md',
          style: { padding: '12px', gap: '8px' },
        },
        [
          h(
            'div',
            { class: 'iui-row iui-items-center iui-justify-between', style: { gap: '6px' } },
            [
              h(
                'span',
                { class: 'iui-text iui-text-sm iui-weight-semibold iui-clamp-1 iui-tone-primary' },
                p.props.title,
              ),
              isBest
                ? h(
                    'span',
                    { class: 'iui-text iui-text-xs iui-weight-medium iui-tone-success' },
                    p.props.badge,
                  )
                : null,
            ],
          ),
          h('span', { class: 'iui-text iui-text-xs iui-tone-tertiary' }, p.props.subtitle),
          h(
            'div',
            { class: 'iui-row iui-items-baseline iui-justify-between', style: { gap: '8px' } },
            [
              h('div', { class: 'iui-row iui-items-baseline', style: { gap: '6px' } }, [
                h(
                  'span',
                  {
                    class: `iui-text iui-text-xl iui-weight-semibold iui-tabular ${isBest ? 'iui-tone-success' : 'iui-tone-primary'}`,
                  },
                  p.props.priceLabel,
                ),
                p.props.unitPriceLabel
                  ? h(
                      'span',
                      { class: 'iui-text iui-text-xs iui-tabular iui-tone-secondary' },
                      p.props.unitPriceLabel,
                    )
                  : null,
              ]),
              h(IuiStepper, {
                size: 'sm',
                value: qty,
                min: 0,
                max: maxCap,
                eventId: `cmp-qty-${p.props.skuId}`,
                onDispatch: (_evId: string, payload: unknown) => {
                  const next = Math.max(0, Math.min(maxCap, Math.trunc(toNum(payload, 0))));
                  field.setValue(next);
                },
              }),
            ],
          ),
        ],
      );
    };
  },
});

const SegmentedView = defineVueComponent({
  name: 'OpenUiSegmentedView',
  props: ['props', 'renderNode', 'statementId'],
  setup(p: ComponentRenderProps<typeof SegmentedSchema>) {
    const field = useStateField(
      () => 'segmented',
      () => p.props.value,
    );
    return () =>
      h(IuiSegmented, {
        size: 'sm',
        options: Array.isArray(p.props.options) ? p.props.options : [],
        value: String(field.value ?? ''),
        eventId: 'openui-seg',
        onDispatch: (_evId: string, payload: unknown) => {
          field.setValue(String(payload ?? ''));
        },
      });
  },
});

const BarChartView = defineVueComponent({
  name: 'OpenUiBarChartView',
  props: ['props', 'renderNode', 'statementId'],
  setup(p: ComponentRenderProps<typeof BarChartSchema>) {
    return () =>
      h(IuiBarChart, {
        title: p.props.title,
        items: Array.isArray(p.props.items) ? p.props.items : [],
        prefix: p.props.prefix,
        unit: p.props.unit,
      });
  },
});

const DonutChartView = defineVueComponent({
  name: 'OpenUiDonutChartView',
  props: ['props', 'renderNode', 'statementId'],
  setup(p: ComponentRenderProps<typeof DonutChartSchema>) {
    return () =>
      h(IuiDonutChart, {
        title: p.props.title,
        items: Array.isArray(p.props.items) ? p.props.items : [],
        prefix: p.props.prefix,
        centerLabel: p.props.centerLabel,
      });
  },
});

const TableView = defineVueComponent({
  name: 'OpenUiTableView',
  props: ['props', 'renderNode', 'statementId'],
  setup(p: ComponentRenderProps<typeof TableSchema>) {
    return () =>
      h(IuiTable, {
        title: p.props.title,
        columns: Array.isArray(p.props.columns) ? p.props.columns : [],
        rows: Array.isArray(p.props.rows) ? p.props.rows : [],
      });
  },
});

const ButtonView = defineVueComponent({
  name: 'OpenUiButtonView',
  props: ['props', 'renderNode', 'statementId'],
  setup(p: ComponentRenderProps<typeof ButtonSchema>) {
    const triggerAction = useTriggerAction();
    const isStreaming = useIsStreaming();
    return () =>
      h(IuiButton, {
        label: p.props.label,
        variant: p.props.variant || 'secondary',
        size: 'sm',
        disabled: isStreaming.value,
        eventId: 'openui-btn',
        onDispatch: () => {
          void triggerAction(p.props.label, undefined, p.props.action);
        },
      });
  },
});

const TextView = defineVueComponent({
  name: 'OpenUiTextView',
  props: ['props', 'renderNode', 'statementId'],
  setup(p: ComponentRenderProps<typeof TextSchema>) {
    return () => {
      const size = p.props.size || 'xs';
      const tone = p.props.tone || 'tertiary';
      return h('p', { class: `iui-text iui-text-${size} iui-tone-${tone}` }, p.props.text);
    };
  },
});

export const campusOpenUiLibrary = createLibrary({
  root: 'Stack',
  components: [
    defineComponent({
      name: 'Stack',
      description: 'Top-level 768px full-width vertical container. Always use Stack as root.',
      props: StackSchema,
      component: StackView,
    }),
    defineComponent({
      name: 'Card',
      description:
        'Clean white hairline card with header title, optional right status text, and vertical body.',
      props: CardSchema,
      component: CardView,
    }),
    defineComponent({
      name: 'SubtleGroup',
      description:
        'Soft #FCFCFC borderless container for grouping sliders or summary controls inside a Card.',
      props: SubtleGroupSchema,
      component: SubtleGroupView,
    }),
    defineComponent({
      name: 'Grid',
      description:
        '2 or 3 column grid strictly for KPI Metrics, 2x2 CompareCards, or preset Buttons. Never place Table or BarChart inside Grid.',
      props: GridSchema,
      component: GridView,
    }),
    defineComponent({
      name: 'Row',
      description: 'Horizontal wrap row for preset buttons or inline tags.',
      props: RowSchema,
      component: RowView,
    }),
    defineComponent({
      name: 'Metric',
      description: 'Restrained KPI display (label + formatted value + optional semantic tone).',
      props: MetricSchema,
      component: MetricView,
    }),
    defineComponent({
      name: 'Progress',
      description:
        'Ultra-thin 3px progress bar for budget utilization (turns red automatically when over 100%).',
      props: ProgressSchema,
      component: ProgressView,
    }),
    defineComponent({
      name: 'Alert',
      description: 'Borderless inline status or over-budget warning line.',
      props: AlertSchema,
      component: AlertView,
    }),
    defineComponent({
      name: 'Slider',
      description:
        'Interactive range slider bound two-way to a $variable (e.g. $budget or $people).',
      props: SliderSchema,
      component: SliderView,
    }),
    defineComponent({
      name: 'ProductRow',
      description:
        'Authoritative campus product row with real-time line subtotal and interactive quantity stepper bound to $qN.',
      props: ProductRowSchema,
      component: ProductRowView,
    }),
    defineComponent({
      name: 'CompareCard',
      description:
        'Compact comparison card for 2x2 Grid with highlight badge and interactive quantity stepper bound to $qN.',
      props: CompareCardSchema,
      component: CompareCardView,
    }),
    defineComponent({
      name: 'Segmented',
      description: 'Borderless segmented control bound to a $string state variable.',
      props: SegmentedSchema,
      component: SegmentedView,
    }),
    defineComponent({
      name: 'BarChart',
      description:
        'Full-width horizontal comparison bar chart highlighting only the #1 best value in calm green.',
      props: BarChartSchema,
      component: BarChartView,
    }),
    defineComponent({
      name: 'DonutChart',
      description: 'Morandi-palette doughnut chart with interactive legend.',
      props: DonutChartSchema,
      component: DonutChartView,
    }),
    defineComponent({
      name: 'Table',
      description:
        'Full-width comparison matrix table. Every row must come from real catalog items.',
      props: TableSchema,
      component: TableView,
    }),
    defineComponent({
      name: 'Button',
      description:
        'Pill button that runs @Set(...) or Action([@Set(...), ...]) for one-click presets.',
      props: ButtonSchema,
      component: ButtonView,
    }),
    defineComponent({
      name: 'Text',
      description: 'Caption or concise helper note.',
      props: TextSchema,
      component: TextView,
    }),
  ],
  functions: [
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
});
