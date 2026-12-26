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
import { ThemeProvider, black, createTheme, swatch, white, withAlpha } from '@openuidev/react-ui';
import { openuiLibrary } from '@openuidev/react-ui/genui-lib';
import '@openuidev/react-ui/layered/styles/index.css';

const CJK_SANS =
  "-apple-system, BlinkMacSystemFont, 'PingFang SC', 'HarmonyOS Sans SC', 'Segoe UI', system-ui, sans-serif";
const CODE_MONO = "'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, monospace";

const CAMPUS_LIGHT_CHARTS = [
  '#459B78',
  '#D97745',
  '#D4A43C',
  '#8871B5',
  '#98704D',
  '#DF91A9',
  '#929292',
];
const CAMPUS_DARK_CHARTS = [
  '#5BB58E',
  '#E69165',
  '#E3BA5E',
  '#A48ECF',
  '#B58D6B',
  '#EAACC0',
  '#A3A3A3',
];

export const campusOpenUiLightTheme = createTheme({
  background: swatch('neutral', 50),
  foreground: white,
  popoverBackground: white,
  sunkLight: withAlpha(black, 0.02),
  sunk: withAlpha(black, 0.035),
  sunkDeep: withAlpha(black, 0.065),
  elevatedLight: withAlpha(black, 0.03),
  elevated: withAlpha(black, 0.06),
  highlightSubtle: withAlpha(black, 0.02),
  highlight: withAlpha(black, 0.04),
  highlightStrong: withAlpha(black, 0.08),
  invertedBackground: swatch('neutral', 1000),
  infoBackground: withAlpha(swatch('sky', 500), 0.1),
  successBackground: withAlpha(swatch('emerald', 600), 0.1),
  alertBackground: withAlpha(swatch('amber', 500), 0.12),
  dangerBackground: withAlpha(swatch('red', 600), 0.1),

  textNeutralPrimary: swatch('neutral', 1000),
  textNeutralSecondary: withAlpha(swatch('neutral', 1000), 0.62),
  textNeutralTertiary: withAlpha(swatch('neutral', 1000), 0.42),
  textNeutralLink: swatch('emerald', 700),
  textBrand: swatch('emerald', 600),
  textAccentPrimary: white,
  textSuccessPrimary: swatch('emerald', 800),
  textAlertPrimary: swatch('amber', 800),
  textDangerPrimary: swatch('red', 700),
  textInfoPrimary: swatch('sky', 800),

  interactiveAccentDefault: swatch('emerald', 600),
  interactiveAccentHover: swatch('emerald', 700),
  interactiveAccentPressed: swatch('emerald', 800),
  interactiveAccentDisabled: withAlpha(swatch('emerald', 600), 0.38),
  interactiveDestructiveDefault: withAlpha(swatch('red', 600), 0.04),
  interactiveDestructiveHover: withAlpha(swatch('red', 600), 0.1),
  interactiveDestructiveAccentDefault: swatch('red', 600),

  borderDefault: withAlpha(black, 0.08),
  borderInteractive: withAlpha(black, 0.13),
  borderInteractiveEmphasis: withAlpha(black, 0.28),
  borderInteractiveSelected: swatch('neutral', 1000),
  borderAccent: withAlpha(swatch('emerald', 600), 0.2),
  borderAccentEmphasis: swatch('emerald', 600),
  borderSuccess: withAlpha(swatch('emerald', 600), 0.18),
  borderSuccessEmphasis: swatch('emerald', 600),
  borderAlert: withAlpha(swatch('amber', 600), 0.2),
  borderAlertEmphasis: swatch('amber', 600),
  borderDanger: withAlpha(swatch('red', 600), 0.2),
  borderDangerEmphasis: swatch('red', 600),

  defaultChartPalette: CAMPUS_LIGHT_CHARTS,
  barChartPalette: CAMPUS_LIGHT_CHARTS,
  horizontalBarChartPalette: CAMPUS_LIGHT_CHARTS,
  pieChartPalette: CAMPUS_LIGHT_CHARTS,
  radarChartPalette: CAMPUS_LIGHT_CHARTS,
  radialChartPalette: CAMPUS_LIGHT_CHARTS,
  lineChartPalette: CAMPUS_LIGHT_CHARTS,
  areaChartPalette: CAMPUS_LIGHT_CHARTS,

  radiusM: '8px',
  radiusL: '10px',
  radiusXl: '12px',
  radius2xl: '14px',
  radius3xl: '16px',
  radius4xl: '20px',
  radiusFull: '9999px',
  spaceXs: '6px',
  spaceS: '8px',
  spaceSM: '10px',
  spaceM: '12px',
  spaceML: '16px',
  spaceL: '18px',
  spaceXl: '24px',

  fontBody: CJK_SANS,
  fontHeading: CJK_SANS,
  fontLabel: CJK_SANS,
  fontNumbers: CJK_SANS,
  fontCode: CODE_MONO,
  fontWeightRegular: '400',
  fontWeightMedium: '560',
  fontWeightBold: '600',
  fontWeightHeavy: '700',
  textBodySm: `400 13.5px/1.55 ${CJK_SANS}`,
  textBodyDefault: `400 14px/1.55 ${CJK_SANS}`,
  textBodyDefaultHeavy: `600 14px/1.5 ${CJK_SANS}`,
  textHeadingXs: `600 15px/1.3 ${CJK_SANS}`,
  textHeadingSm: `650 17px/1.25 ${CJK_SANS}`,
  textHeadingMd: `700 22px/1.2 ${CJK_SANS}`,
  textNumbersLgHeavy: `650 18px/1.25 ${CJK_SANS}`,
  textNumbersHeadingMd: `700 24px/1.15 ${CJK_SANS}`,
  textLabelSm: `500 13px/1.25 ${CJK_SANS}`,
  textLabelSmHeavy: `600 13px/1.25 ${CJK_SANS}`,

  shadow0: 'none',
  shadowS: '0 1px 2px oklch(0 0 0 / 0.04)',
  shadowM: 'none',
  shadowL: '0 4px 12px -4px oklch(0 0 0 / 0.08)',
});

export const campusOpenUiDarkTheme = createTheme({
  background: swatch('neutral', 950),
  foreground: swatch('neutral', 900),
  popoverBackground: swatch('neutral', 900),
  sunkLight: withAlpha(white, 0.03),
  sunk: withAlpha(white, 0.055),
  sunkDeep: withAlpha(white, 0.1),
  elevatedLight: withAlpha(white, 0.04),
  elevated: withAlpha(white, 0.08),
  highlightSubtle: withAlpha(white, 0.03),
  highlight: withAlpha(white, 0.06),
  highlightStrong: withAlpha(white, 0.11),
  invertedBackground: swatch('neutral', 50),
  infoBackground: withAlpha(swatch('sky', 400), 0.14),
  successBackground: withAlpha(swatch('emerald', 400), 0.14),
  alertBackground: withAlpha(swatch('amber', 400), 0.15),
  dangerBackground: withAlpha(swatch('red', 400), 0.15),

  textNeutralPrimary: swatch('neutral', 50),
  textNeutralSecondary: withAlpha(swatch('neutral', 50), 0.68),
  textNeutralTertiary: withAlpha(swatch('neutral', 50), 0.45),
  textNeutralLink: swatch('emerald', 300),
  textBrand: swatch('emerald', 400),
  textAccentPrimary: swatch('neutral', 950),
  textSuccessPrimary: swatch('emerald', 300),
  textAlertPrimary: swatch('amber', 300),
  textDangerPrimary: swatch('red', 300),
  textInfoPrimary: swatch('sky', 300),

  interactiveAccentDefault: swatch('emerald', 400),
  interactiveAccentHover: swatch('emerald', 300),
  interactiveAccentPressed: swatch('emerald', 500),
  interactiveAccentDisabled: withAlpha(swatch('emerald', 400), 0.35),
  interactiveDestructiveAccentDefault: swatch('red', 400),

  borderDefault: withAlpha(white, 0.09),
  borderInteractive: withAlpha(white, 0.16),
  borderInteractiveEmphasis: withAlpha(white, 0.36),
  borderInteractiveSelected: swatch('neutral', 50),
  borderAccent: withAlpha(swatch('emerald', 400), 0.25),
  borderAccentEmphasis: swatch('emerald', 400),

  defaultChartPalette: CAMPUS_DARK_CHARTS,
  barChartPalette: CAMPUS_DARK_CHARTS,
  horizontalBarChartPalette: CAMPUS_DARK_CHARTS,
  pieChartPalette: CAMPUS_DARK_CHARTS,
  radarChartPalette: CAMPUS_DARK_CHARTS,
  radialChartPalette: CAMPUS_DARK_CHARTS,
  lineChartPalette: CAMPUS_DARK_CHARTS,
  areaChartPalette: CAMPUS_DARK_CHARTS,

  fontBody: CJK_SANS,
  fontHeading: CJK_SANS,
  fontLabel: CJK_SANS,
  fontNumbers: CJK_SANS,
  fontCode: CODE_MONO,

  shadow0: 'none',
  shadowS: 'none',
  shadowM: 'none',
  shadowL: '0 8px 24px -8px oklch(0 0 0 / 0.45)',
});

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

const CampusBudgetSummarySchema = z.object({
  budgetYuan: z.number().describe('Current budget ceiling in yuan'),
  totalYuan: z.number().describe('Current selected cart total in yuan'),
  people: z.number().optional().describe('Optional headcount to show per-person cost'),
});

function CampusProductRowView({
  props,
}: ComponentRenderProps<z.infer<typeof CampusProductRowSchema>>) {
  const bridge = useContext(CartBridgeContext);
  const field = useStateField(props.skuId || 'qty', props.qty);
  const qty = Math.max(0, Math.trunc(toNum(field.value, 0)));
  const unitPrice = Math.max(0, toNum(props.priceYuan, 0));
  const maxCap = Math.max(1, Math.min(20, Math.trunc(toNum(props.maxStock, 20))));
  const isSelected = qty > 0;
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
      className: `iui-row iui-items-center iui-justify-between iui-border-bottom iui-campus-row${isSelected ? ' is-selected' : ' is-zero'}`,
      style: {
        paddingTop: '11px',
        paddingBottom: '11px',
        gap: '12px',
        width: '100%',
        opacity: isSelected ? 1 : 0.56,
        transition: 'opacity 0.16s ease',
      },
    },
    React.createElement(
      'div',
      {
        className: 'iui-row iui-items-center',
        style: { flex: '1', minWidth: '0', gap: '12px' },
      },
      isSafeImageUrl(props.imageUrl)
        ? React.createElement('img', {
            src: props.imageUrl,
            alt: props.title || '商品图',
            loading: 'lazy',
            style: {
              width: '48px',
              height: '48px',
              borderRadius: '11px',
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
          style: { flex: '1', minWidth: '0', gap: '3px' },
        },
        React.createElement(
          'span',
          {
            className: `iui-text iui-text-sm iui-clamp-1 ${isSelected ? 'iui-weight-semibold iui-tone-primary' : 'iui-weight-medium iui-tone-secondary'}`,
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
          {
            className: `iui-text iui-text-sm iui-tabular ${isSelected ? 'iui-weight-semibold iui-tone-primary' : 'iui-weight-medium iui-tone-tertiary'}`,
          },
          isSelected ? `¥${lineTotal.toFixed(2)}` : `未选 · ¥${unitPrice.toFixed(2)}`,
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

function CampusBudgetSummaryView({
  props,
}: ComponentRenderProps<z.infer<typeof CampusBudgetSummarySchema>>) {
  const budget = Math.max(0, toNum(props.budgetYuan, 0));
  const total = Math.max(0, toNum(props.totalYuan, 0));
  const people = Math.max(0, Math.trunc(toNum(props.people, 0)));
  const remain = Number((budget - total).toFixed(2));
  const over = budget > 0 && total > budget;
  const rawPct = budget > 0 ? Math.round((total / budget) * 100) : 0;
  const fillPct = Math.max(0, Math.min(100, rawPct));
  const perPerson = people > 1 ? total / people : 0;

  return React.createElement(
    'div',
    { className: 'iui-dil-summary' },
    React.createElement(
      'div',
      { className: 'iui-dil-summary__grid' },
      React.createElement(
        'div',
        { className: 'iui-dil-summary__cell' },
        React.createElement('span', { className: 'iui-dil-summary__label' }, '当前预算'),
        React.createElement('span', { className: 'iui-dil-summary__val' }, `¥${budget.toFixed(2)}`),
      ),
      React.createElement(
        'div',
        { className: 'iui-dil-summary__cell' },
        React.createElement(
          'span',
          { className: 'iui-dil-summary__label' },
          people > 1 ? `商品合计 · 人均 ¥${perPerson.toFixed(2)}` : '商品合计',
        ),
        React.createElement(
          'span',
          { className: `iui-dil-summary__val${over ? ' is-danger' : ''}` },
          `¥${total.toFixed(2)}`,
        ),
      ),
      React.createElement(
        'div',
        { className: 'iui-dil-summary__cell' },
        React.createElement(
          'span',
          { className: 'iui-dil-summary__label' },
          over ? `超出预算 (${rawPct}%)` : `剩余预算 (${rawPct}%)`,
        ),
        React.createElement(
          'span',
          { className: `iui-dil-summary__val ${over ? 'is-danger' : 'is-success'}` },
          over ? `-¥${Math.abs(remain).toFixed(2)}` : `¥${remain.toFixed(2)}`,
        ),
      ),
    ),
    React.createElement(
      'div',
      { className: 'iui-dil-summary__track', 'aria-hidden': 'true' },
      React.createElement('div', {
        className: `iui-dil-summary__fill${over ? ' is-danger' : ''}`,
        style: { width: `${fillPct}%` },
      }),
    ),
    over
      ? React.createElement(
          'div',
          { className: 'iui-dil-summary__over', role: 'alert' },
          `超出预算 ¥${Math.abs(remain).toFixed(2)}，可调减件数或点击下方预设回到预算内。`,
        )
      : null,
  );
}

export const campusReactOpenUiLibrary = openuiLibrary.extend({
  components: {
    add: [
      defineComponent({
        name: 'CampusBudgetSummary',
        description:
          'OpenAI DIL minimalist borderless 3-column budget KPI + 3px progress bar + conditional borderless over-budget warning.',
        props: CampusBudgetSummarySchema,
        component: CampusBudgetSummaryView,
      }),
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
      {
        mode: p.mode,
        cssSelector: '.iui-openui-scope',
        lightTheme: campusOpenUiLightTheme,
        darkTheme: campusOpenUiDarkTheme,
      },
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
