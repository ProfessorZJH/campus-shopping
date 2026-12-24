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
  'Stack',
  'Row',
  'Grid',
  'Text',
  'Heading',
  'Button',
  'Slider',
  'Input',
  'Select',
  'Checkbox',
  'Metric',
  'Progress',
  'SegmentedProgress',
  'Timer',
  'Badge',
  'BarChart',
  'LineChart',
  'DonutChart',
  'Table',
  'Tabs',
  'Switch',
  'Divider',
  'Alert',
  'AsyncResource',
] as const;

export type AllowedComponentName = (typeof ALLOWED_COMPONENTS)[number];

export const ALLOWED_COMPONENT_SET: ReadonlySet<string> = new Set(ALLOWED_COMPONENTS);

/**
 * Lowercase primitive aliases accepted in JSX authoring (e.g. `<button>`, `<text>`, `<box>`,
 * `<checkbox>` as shown in the OpenAI Intelligent UI article).
 * NOTE: Dangerous/raw HTML tags such as `<script>`, `<iframe>`, `<img>`, `<style>`, `<div>`
 * are deliberately NOT aliased to executable JSX components.
 */
export const PRIMITIVE_TAG_ALIASES: Readonly<Record<string, AllowedComponentName>> = Object.freeze({
  box: 'Stack',
  stack: 'Stack',
  row: 'Row',
  grid: 'Grid',
  text: 'Text',
  heading: 'Heading',
  button: 'Button',
  slider: 'Slider',
  input: 'Input',
  select: 'Select',
  checkbox: 'Checkbox',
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

export const COMPONENT_ALLOWED_PROPS: Record<AllowedComponentName, ReadonlySet<string>> = {
  Stack: new Set(['id', 'gap', 'padding', 'variant', 'align', 'title']),
  Row: new Set(['id', 'gap', 'align', 'justify', 'wrap']),
  Grid: new Set(['id', 'columns', 'gap']),
  Text: new Set(['id', 'text', 'tone', 'weight', 'size', 'inline']),
  Heading: new Set(['id', 'text', 'level']),
  Button: new Set(['id', 'label', 'variant', 'disabled', 'size', 'icon', 'fullWidth']),
  Slider: new Set(['id', 'label', 'min', 'max', 'step', 'value', 'unit', 'disabled', 'showValue']),
  Input: new Set(['id', 'label', 'type', 'value', 'placeholder', 'error', 'disabled', 'min', 'max', 'step']),
  Select: new Set(['id', 'label', 'value', 'options', 'disabled', 'placeholder']),
  Checkbox: new Set(['id', 'label', 'checked', 'disabled', 'description']),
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
  BarChart: new Set(['id', 'title', 'items', 'unit', 'max', 'selectedLabel']),
  LineChart: new Set(['id', 'title', 'subtitle', 'labels', 'items', 'series', 'unit', 'prefix', 'height']),
  DonutChart: new Set(['id', 'title', 'items', 'unit', 'prefix', 'centerLabel']),
  Table: new Set(['id', 'title', 'columns', 'rows']),
  Tabs: new Set(['id', 'label', 'value', 'options', 'disabled']),
  Switch: new Set(['id', 'label', 'checked', 'disabled', 'description']),
  Divider: new Set(['id', 'label']),
  Alert: new Set(['id', 'title', 'text', 'tone']),
  AsyncResource: new Set(['id', 'resourceId', 'query', 'label', 'status', 'data']),
};

export const COMPONENT_ALLOWED_EVENTS: Record<AllowedComponentName, ReadonlySet<string>> = {
  Stack: new Set(),
  Row: new Set(),
  Grid: new Set(),
  Text: new Set(),
  Heading: new Set(),
  Button: new Set(['onClick']),
  Slider: new Set(['onChange']),
  Input: new Set(['onChange', 'onInput']),
  Select: new Set(['onChange']),
  Checkbox: new Set(['onChange']),
  Metric: new Set(),
  Progress: new Set(),
  SegmentedProgress: new Set(),
  Timer: new Set(['onToggle', 'onReset', 'onSkip', 'onComplete']),
  Badge: new Set(),
  BarChart: new Set(['onSelect']),
  LineChart: new Set(),
  DonutChart: new Set(),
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
  maxDepth: 16,
  maxPropsPerNode: 24,
  maxEventsPerMessage: 128,
  maxStringLen: 4096,
  maxArrayItems: 128,
  defaultMemoryLimitBytes: 16 * 1024 * 1024,
  defaultStackSizeBytes: 512 * 1024,
  defaultCpuBudgetMs: 150,
  workerWatchdogMs: 600,
});
