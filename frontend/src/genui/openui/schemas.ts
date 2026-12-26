import type { InjectionKey } from 'vue';
import { z } from 'zod/v4';
import { action, reactive } from '@openuidev/vue-lang';

export interface OpenUiCartBridge {
  reportSkuQty: (skuId: string, qty: number) => void;
  reportBudgetYuan: (yuan: number) => void;
}

export const OPENUI_CART_BRIDGE_KEY: InjectionKey<OpenUiCartBridge> = Symbol('OPENUI_CART_BRIDGE');

export const StackSchema = z.object({
  children: z.array(z.unknown()).describe('Vertical list of child blocks'),
  gap: z.enum(['sm', 'md', 'lg']).optional().describe('Vertical spacing'),
});

export const CardSchema = z.object({
  title: z.string().describe('Card header title'),
  status: z.string().optional().describe('Right-aligned concise status text'),
  statusTone: z
    .enum(['default', 'success', 'danger', 'accent'])
    .optional()
    .describe('Tone for status text'),
  children: z.array(z.unknown()).describe('Card body children'),
});

export const SubtleGroupSchema = z.object({
  children: z.array(z.unknown()).describe('Nested soft-surface grouped controls'),
  gap: z.enum(['sm', 'md', 'lg']).optional(),
});

export const GridSchema = z.object({
  columns: z
    .number()
    .min(2)
    .max(3)
    .describe('2 or 3 columns for KPIs, 2x2 cards, or preset buttons'),
  children: z.array(z.unknown()),
});

export const RowSchema = z.object({
  children: z.array(z.unknown()),
  justify: z.enum(['start', 'between', 'end']).optional(),
});

export const MetricSchema = z.object({
  label: z.string().describe('Metric label'),
  value: z.string().describe('Formatted metric value, e.g. ¥25.90'),
  tone: z.enum(['default', 'accent', 'success', 'warning', 'danger']).optional(),
  hint: z.string().optional(),
});

export const ProgressSchema = z.object({
  label: z.string().describe('Progress label'),
  value: z.number().describe('Current value'),
  max: z.number().describe('Target maximum value'),
  tone: z.enum(['default', 'success', 'warning', 'danger']).optional(),
});

export const AlertSchema = z.object({
  text: z.string().describe('Concise inline status or over-budget warning'),
  tone: z.enum(['info', 'success', 'warning', 'danger']).optional(),
});

export const SliderSchema = z.object({
  label: z.string().describe('Slider label, e.g. 预算上限'),
  min: z.number(),
  max: z.number(),
  step: z.number(),
  unit: z.string().describe('Unit suffix, e.g. 元 or 人'),
  value: reactive(z.number().describe('Reactive $variable bound to this slider')),
});

export const ProductRowSchema = z.object({
  skuId: z.string().describe('Authoritative SKU ID from locked catalog'),
  title: z.string().describe('Product title'),
  subtitle: z.string().describe('Store, spec, unit price, and stock summary'),
  priceYuan: z.number().describe('Unit price in yuan'),
  maxStock: z.number().describe('Available stock cap'),
  qty: reactive(z.number().describe('Reactive $variable bound to item quantity stepper')),
});

export const CompareCardSchema = z.object({
  skuId: z.string().describe('Authoritative SKU ID from locked catalog'),
  title: z.string().describe('Product title'),
  subtitle: z.string().describe('Spec, sugar/caffeine, and stock summary'),
  priceLabel: z.string().describe('Formatted price label, e.g. ¥12.00'),
  unitPriceLabel: z.string().optional().describe('Unit cost label, e.g. ¥0.80/100ml'),
  badge: z.string().optional().describe('Short highlight label for #1 best item only'),
  maxStock: z.number().describe('Available stock cap'),
  qty: reactive(z.number().describe('Reactive $variable bound to item quantity stepper')),
});

export const SegmentedSchema = z.object({
  options: z
    .array(
      z.object({
        label: z.string(),
        value: z.string(),
      }),
    )
    .describe('Tab options'),
  value: reactive(z.string().describe('Reactive $variable bound to active tab value')),
});

export const BarChartSchema = z.object({
  title: z.string().describe('Comparison bar chart title'),
  items: z
    .array(
      z.object({
        label: z.string(),
        value: z.number(),
      }),
    )
    .describe('Items to compare horizontally'),
  prefix: z.string().optional().describe('Value prefix, e.g. ¥'),
  unit: z.string().optional().describe('Value unit, e.g. 100ml or 元'),
});

export const DonutChartSchema = z.object({
  title: z.string().describe('Donut chart title'),
  items: z.array(
    z.object({
      label: z.string(),
      value: z.number(),
    }),
  ),
  prefix: z.string().optional(),
  centerLabel: z.string().optional(),
});

export const TableSchema = z.object({
  title: z.string().describe('Table title'),
  columns: z.array(z.string()).describe('Column headers'),
  rows: z.array(z.array(z.union([z.string(), z.number()]))).describe('Data rows from catalog'),
});

export const ButtonSchema = z.object({
  label: z.string().describe('Button label'),
  variant: z.enum(['secondary', 'primary']).optional(),
  action: action().optional().describe('Action plan, e.g. Action([@Set($q1, 1), @Set($q2, 1)])'),
});

export const TextSchema = z.object({
  text: z.string().describe('Text copy'),
  tone: z.enum(['primary', 'secondary', 'tertiary', 'success', 'danger']).optional(),
  size: z.enum(['xs', 'sm', 'md', 'lg']).optional(),
});
