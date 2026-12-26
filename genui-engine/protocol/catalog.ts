/**
 * Formal primitive component catalog & security allowlists for GenUI Omega Rebuild Phase 01.
 *
 * Design aligns with OpenAI Intelligent UI's published principle:
 * - Low-level layout/text primitives (`Stack`/`box`, `Row`, `Grid`, `Text`/`text`) plus
 *   common interactive controls (`Button`/`button`, `Slider`, `Input`, `Select`, `Checkbox`,
 *   `Heading`, `Metric`, `Progress`, `Badge`, `BarChart`, `Divider`, `Alert`, `AsyncResource`)
 * - Strong zero-prop defaults so responses stay compact, token-efficient, and visually cohesive.
 * - Zero business-specific card templates (no ProductCard, no OrderCard, no QuizCard).
 */

export const ALLOWED_COMPONENTS = [
  // Core layout & editorial typography atoms (OpenAI Intelligent UI style)
  'Box',
  'Prose',
  'Stack',
  'Row',
  'Grid',
  'Text',
  'Heading',
  // Controlled declarative SVG vector primitives
  'Svg',
  'G',
  'Path',
  'Rect',
  'Circle',
  'Ellipse',
  'Line',
  'Polyline',
  'Polygon',
  'SvgText',
  // Controlled authoritative media primitive (zero raw HTML escape hatch)
  'Media',
  // Consumer interactive atoms
  'Button',
  'Slider',
  'Input',
  'Select',
  'Checkbox',
  'Switch',
  'Segmented',
  'Stepper',
  'Pill',
  'Tabs',
  // Refined data & feedback primitives (backward-compatible)
  'Metric',
  'Progress',
  'SegmentedProgress',
  'Timer',
  'Badge',
  'BarChart',
  'LineChart',
  'DonutChart',
  'Table',
  'Divider',
  'Alert',
  'AsyncResource',
] as const;

export type AllowedComponentName = (typeof ALLOWED_COMPONENTS)[number];

export const ALLOWED_COMPONENT_SET: ReadonlySet<string> = new Set(ALLOWED_COMPONENTS);

/**
 * Lowercase primitive aliases accepted in JSX authoring (e.g. `<box>`, `<text>`, `<svg>`,
 * `<path>`, `<media>`).
 * NOTE: Dangerous/raw HTML tags such as `<script>`, `<iframe>`, `<img>`, `<style>`, `<div>`,
 * `<foreignObject>`, `<a href>` are deliberately NOT aliased to executable JSX components.
 */
export const PRIMITIVE_TAG_ALIASES: Readonly<Record<string, AllowedComponentName>> = Object.freeze({
  box: 'Box',
  prose: 'Prose',
  stack: 'Stack',
  row: 'Row',
  grid: 'Grid',
  text: 'Text',
  heading: 'Heading',
  svg: 'Svg',
  g: 'G',
  path: 'Path',
  rect: 'Rect',
  circle: 'Circle',
  ellipse: 'Ellipse',
  line: 'Line',
  polyline: 'Polyline',
  polygon: 'Polygon',
  svgtext: 'SvgText',
  media: 'Media',
  button: 'Button',
  slider: 'Slider',
  input: 'Input',
  select: 'Select',
  checkbox: 'Checkbox',
  segmented: 'Segmented',
  stepper: 'Stepper',
  pill: 'Pill',
  metric: 'Metric',
  progress: 'Progress',
  segmentedprogress: 'SegmentedProgress',
  timer: 'Timer',
  badge: 'Badge',
  barchart: 'BarChart',
  linechart: 'LineChart',
  donutchart: 'DonutChart',
  table: 'Table',
  tabs: 'Tabs',
  switch: 'Switch',
  divider: 'Divider',
  alert: 'Alert',
  asyncresource: 'AsyncResource',
});

export function resolvePrimitiveTagName(tagName: string): AllowedComponentName | null {
  if (ALLOWED_COMPONENT_SET.has(tagName)) return tagName as AllowedComponentName;
  return PRIMITIVE_TAG_ALIASES[tagName] ?? null;
}

export const SVG_COMPONENT_SET: ReadonlySet<string> = new Set([
  'Svg',
  'G',
  'Path',
  'Rect',
  'Circle',
  'Ellipse',
  'Line',
  'Polyline',
  'Polygon',
  'SvgText',
]);

export const COMPONENT_ALLOWED_PROPS: Record<AllowedComponentName, ReadonlySet<string>> = {
  Box: new Set([
    'id',
    'display',
    'direction',
    'columns',
    'span',
    'flex',
    'wrap',
    'align',
    'justify',
    'gap',
    'p',
    'px',
    'py',
    'pt',
    'pb',
    'pl',
    'pr',
    'w',
    'maxW',
    'minW',
    'surface',
    'border',
    'radius',
    'shadow',
    'overflow',
    'title',
  ]),
  Prose: new Set(['id', 'size', 'tone', 'align', 'leading']),
  Stack: new Set(['id', 'gap', 'padding', 'variant', 'align', 'title']),
  Row: new Set(['id', 'gap', 'align', 'justify', 'wrap']),
  Grid: new Set(['id', 'columns', 'gap']),
  Text: new Set(['id', 'text', 'tone', 'weight', 'size', 'inline', 'tabular', 'strike', 'clamp', 'align', 'leading']),
  Heading: new Set(['id', 'text', 'level']),
  Svg: new Set(['id', 'viewBox', 'width', 'height', 'maxW', 'ariaLabel', 'preserveAspectRatio', 'align']),
  G: new Set(['id', 'transform', 'opacity', 'fill', 'stroke', 'strokeWidth', 'strokeLinecap', 'strokeLinejoin', 'strokeDasharray']),
  Path: new Set(['id', 'd', 'fill', 'stroke', 'strokeWidth', 'strokeLinecap', 'strokeLinejoin', 'strokeDasharray', 'strokeDashoffset', 'opacity', 'transform']),
  Rect: new Set(['id', 'x', 'y', 'width', 'height', 'rx', 'ry', 'fill', 'stroke', 'strokeWidth', 'strokeLinecap', 'strokeLinejoin', 'strokeDasharray', 'strokeDashoffset', 'opacity', 'transform']),
  Circle: new Set(['id', 'cx', 'cy', 'r', 'fill', 'stroke', 'strokeWidth', 'strokeLinecap', 'strokeLinejoin', 'strokeDasharray', 'strokeDashoffset', 'opacity', 'transform']),
  Ellipse: new Set(['id', 'cx', 'cy', 'rx', 'ry', 'fill', 'stroke', 'strokeWidth', 'strokeLinecap', 'strokeDasharray', 'strokeDashoffset', 'opacity', 'transform']),
  Line: new Set(['id', 'x1', 'y1', 'x2', 'y2', 'stroke', 'strokeWidth', 'strokeLinecap', 'strokeDasharray', 'opacity', 'transform']),
  Polyline: new Set(['id', 'points', 'fill', 'stroke', 'strokeWidth', 'strokeLinecap', 'strokeLinejoin', 'strokeDasharray', 'opacity', 'transform']),
  Polygon: new Set(['id', 'points', 'fill', 'stroke', 'strokeWidth', 'strokeLinejoin', 'opacity', 'transform']),
  SvgText: new Set(['id', 'x', 'y', 'dx', 'dy', 'text', 'fill', 'fontSize', 'fontWeight', 'textAnchor', 'dominantBaseline', 'opacity', 'transform']),
  Media: new Set(['id', 'skuId', 'resourceId', 'aspect', 'radius', 'fit', 'alt', 'showFallback', 'size', 'w', 'h']),
  Button: new Set(['id', 'label', 'variant', 'disabled', 'size', 'icon', 'fullWidth']),
  Slider: new Set(['id', 'label', 'min', 'max', 'step', 'value', 'unit', 'disabled', 'showValue', 'inline']),
  Input: new Set(['id', 'label', 'type', 'value', 'placeholder', 'error', 'disabled', 'min', 'max', 'step']),
  Select: new Set(['id', 'label', 'value', 'options', 'disabled', 'placeholder']),
  Checkbox: new Set(['id', 'label', 'checked', 'disabled', 'description']),
  Segmented: new Set(['id', 'label', 'value', 'options', 'disabled', 'size', 'fullWidth']),
  Stepper: new Set(['id', 'value', 'min', 'max', 'step', 'disabled', 'size', 'label', 'unit', 'inline']),
  Pill: new Set(['id', 'label', 'tone', 'active', 'size', 'disabled']),
  Metric: new Set(['id', 'label', 'value', 'hint', 'delta', 'trend', 'tone']),
  Progress: new Set(['id', 'label', 'value', 'max', 'tone', 'showPercent']),
  SegmentedProgress: new Set(['id', 'label', 'total', 'completed', 'currentProgress', 'unit', 'tone', 'labels']),
  Timer: new Set([
    'id',
    'label',
    'subtitle',
    'statusText',
    'durationSec',
    'mode',
    'autoStart',
    'resetKey',
    'showControls',
    'startLabel',
    'pauseLabel',
    'resetLabel',
    'skipLabel',
    'size',
  ]),
  Badge: new Set(['id', 'label', 'tone']),
  BarChart: new Set(['id', 'title', 'subtitle', 'items', 'unit', 'prefix', 'max', 'height', 'selectedLabel']),
  LineChart: new Set([
    'id',
    'title',
    'subtitle',
    'labels',
    'items',
    'series',
    'unit',
    'prefix',
    'height',
    'mode',
    'variant',
    'points',
    'xLabel',
    'yLabel',
    'xThreshold',
    'yThreshold',
    'xMin',
    'xMax',
    'yMin',
    'yMax',
    'quadrantLabels',
  ]),
  DonutChart: new Set(['id', 'title', 'subtitle', 'items', 'unit', 'prefix', 'height', 'centerLabel', 'selectedLabel']),
  Table: new Set(['id', 'title', 'columns', 'rows']),
  Tabs: new Set(['id', 'label', 'value', 'options', 'disabled']),
  Switch: new Set(['id', 'label', 'checked', 'disabled', 'description']),
  Divider: new Set(['id', 'label']),
  Alert: new Set(['id', 'title', 'text', 'tone']),
  AsyncResource: new Set(['id', 'resourceId', 'query', 'label', 'status', 'data']),
};

export const COMPONENT_ALLOWED_EVENTS: Record<AllowedComponentName, ReadonlySet<string>> = {
  Box: new Set(['onClick']),
  Prose: new Set(),
  Stack: new Set(),
  Row: new Set(),
  Grid: new Set(),
  Text: new Set(),
  Heading: new Set(),
  Svg: new Set(),
  G: new Set(['onClick']),
  Path: new Set(['onClick']),
  Rect: new Set(['onClick']),
  Circle: new Set(['onClick']),
  Ellipse: new Set(),
  Line: new Set(),
  Polyline: new Set(),
  Polygon: new Set(),
  SvgText: new Set(),
  Media: new Set(['onClick']),
  Button: new Set(['onClick']),
  Slider: new Set(['onChange']),
  Input: new Set(['onChange', 'onInput']),
  Select: new Set(['onChange']),
  Checkbox: new Set(['onChange']),
  Segmented: new Set(['onChange']),
  Stepper: new Set(['onChange']),
  Pill: new Set(['onClick']),
  Metric: new Set(),
  Progress: new Set(),
  SegmentedProgress: new Set(),
  Timer: new Set(['onToggle', 'onReset', 'onSkip', 'onComplete']),
  Badge: new Set(),
  BarChart: new Set(['onSelect', 'onClick']),
  LineChart: new Set(['onSelect', 'onClick']),
  DonutChart: new Set(['onSelect', 'onClick']),
  Table: new Set(),
  Tabs: new Set(['onChange']),
  Switch: new Set(['onChange']),
  Divider: new Set(),
  Alert: new Set(),
  AsyncResource: new Set(),
};

export const FORBIDDEN_PROP_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'prototype',
  'constructor',
  'innerHTML',
  'outerHTML',
  'dangerouslySetInnerHTML',
  'vHtml',
  'srcdoc',
  'src',
  'href',
  'xlink:href',
  'xlinkHref',
  'formaction',
  'formAction',
  'style',
  'class',
  'className',
  'is',
  'eval',
  'Function',
]);

export const PROTOCOL_LIMITS = Object.freeze({
  maxSourceBytes: 64 * 1024,
  maxWireBytes: 256 * 1024,
  maxNodes: 512,
  maxDepth: 18,
  maxPropsPerNode: 28,
  maxEventsPerMessage: 128,
  maxStringLen: 4096,
  maxArrayItems: 128,
  defaultMemoryLimitBytes: 16 * 1024 * 1024,
  defaultStackSizeBytes: 512 * 1024,
  defaultCpuBudgetMs: 150,
  workerWatchdogMs: 600,
});

export interface FnHelperSpec {
  readonly name: string;
  readonly signature: string;
  readonly description: string;
}

/**
 * Curated pure utility helpers injected as frozen global `Fn` inside the QuickJS sandbox.
 * Deliberately kept minimal (8 high-value helpers) to prevent common LLM JS mistakes
 * (NaN/divide-by-zero, negative currency `¥-3.50`, mutating frozen `__CATALOG__.items`,
 * empty-array `Math.min(...[]) === Infinity`) without bloating the runtime.
 */
export const ALLOWED_FN_HELPERS: readonly FnHelperSpec[] = Object.freeze([
  Object.freeze({
    name: 'clamp',
    signature: 'Fn.clamp(value, min, max)',
    description: '将数值安全钳制在 [min, max] 区间内（非有限数回退 min）',
  }),
  Object.freeze({
    name: 'percent',
    signature: 'Fn.percent(part, total, decimals = 0)',
    description: '安全计算百分比（total<=0 返回 0，不截断 >100% 超预算真实占比）',
  }),
  Object.freeze({
    name: 'round',
    signature: 'Fn.round(value, decimals = 2)',
    description: '定点四舍五入返回 number（消除 JS 浮点尾数误差与 NaN）',
  }),
  Object.freeze({
    name: 'formatYuan',
    signature: 'Fn.formatYuan(cent, opts?)',
    description: '分转人民币字符串，负数规范为 -¥X.XX（绝不出现 ¥-X.XX）；opts.signed=true 显示正号',
  }),
  Object.freeze({
    name: 'sum',
    signature: 'Fn.sum(items, keyOrSelector?)',
    description: '安全求和（支持数字数组、字段名或选择器函数，忽略非有限值）',
  }),
  Object.freeze({
    name: 'stats',
    signature: 'Fn.stats(items, keyOrSelector?)',
    description: '一次返回 { count, sum, avg, min, max }（空数组全 0，绝不返回 Infinity）',
  }),
  Object.freeze({
    name: 'groupBy',
    signature: 'Fn.groupBy(items, keyOrSelector)',
    description: '按字段名或选择器分组为安全纯对象（自动过滤原型链危险键）',
  }),
  Object.freeze({
    name: 'sortBy',
    signature: 'Fn.sortBy(items, keyOrSelector, order = "asc")',
    description: '非破坏性稳定排序（可直接对冻结数组 __CATALOG__.items 排序，不抛 TypeError）',
  }),
]);

export const ALLOWED_FN_HELPER_NAMES: readonly string[] = Object.freeze(
  ALLOWED_FN_HELPERS.map((helper) => helper.name),
);

export const ALLOWED_FN_HELPER_SET: ReadonlySet<string> = new Set(ALLOWED_FN_HELPER_NAMES);

export interface ProtocolComponentSpec {
  readonly name: AllowedComponentName;
  readonly props: readonly string[];
  readonly events: readonly string[];
  readonly svg: boolean;
}

export interface ProtocolSpec {
  readonly schemaVersion: 'iui-protocol-spec/1.0';
  readonly sourceOfTruth: 'genui-engine/protocol/catalog.ts';
  readonly components: readonly ProtocolComponentSpec[];
  readonly aliases: Readonly<Record<string, AllowedComponentName>>;
  readonly forbiddenPropKeys: readonly string[];
  readonly limits: typeof PROTOCOL_LIMITS;
  readonly fnHelpers: readonly FnHelperSpec[];
}

export function buildProtocolSpec(): ProtocolSpec {
  const components: ProtocolComponentSpec[] = ALLOWED_COMPONENTS.map((name) => ({
    name,
    props: Array.from(COMPONENT_ALLOWED_PROPS[name]),
    events: Array.from(COMPONENT_ALLOWED_EVENTS[name]),
    svg: SVG_COMPONENT_SET.has(name),
  }));
  const aliases: Record<string, AllowedComponentName> = {};
  for (const key of Object.keys(PRIMITIVE_TAG_ALIASES).sort()) {
    aliases[key] = PRIMITIVE_TAG_ALIASES[key];
  }
  return {
    schemaVersion: 'iui-protocol-spec/1.0',
    sourceOfTruth: 'genui-engine/protocol/catalog.ts',
    components,
    aliases,
    forbiddenPropKeys: Array.from(FORBIDDEN_PROP_KEYS),
    limits: PROTOCOL_LIMITS,
    fnHelpers: ALLOWED_FN_HELPERS,
  };
}
