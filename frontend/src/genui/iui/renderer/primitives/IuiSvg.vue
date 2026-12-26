<script setup lang="ts">
import { computed, h, type PropType } from 'vue';
import type { SafePropValue, VNode } from '@iui/protocol/index.ts';

const props = defineProps({
  id: { type: String, default: undefined },
  node: { type: Object as PropType<VNode>, required: true },
  viewBox: { type: String, default: '0 0 360 180' },
  width: { type: [Number, String], default: '100%' },
  height: { type: [Number, String], default: 'auto' },
  maxW: { type: [Number, String], default: undefined },
  ariaLabel: { type: String, default: '示意图' },
  preserveAspectRatio: { type: String, default: 'xMidYMid meet' },
  align: { type: String, default: 'center' },
});

const emit = defineEmits<{
  (e: 'dispatch', eventId: string, payload?: SafePropValue): void;
}>();

const SVG_TAG_MAP: Record<string, string> = {
  G: 'g',
  Path: 'path',
  Rect: 'rect',
  Circle: 'circle',
  Ellipse: 'ellipse',
  Line: 'line',
  Polyline: 'polyline',
  Polygon: 'polygon',
  SvgText: 'text',
};

const SAFE_ATTR_KEYS = new Set([
  'd',
  'x',
  'y',
  'x1',
  'y1',
  'x2',
  'y2',
  'cx',
  'cy',
  'r',
  'rx',
  'ry',
  'dx',
  'dy',
  'width',
  'height',
  'points',
  'fill',
  'stroke',
  'strokeWidth',
  'strokeLinecap',
  'strokeLinejoin',
  'strokeDasharray',
  'strokeDashoffset',
  'opacity',
  'transform',
  'fontSize',
  'fontWeight',
  'textAnchor',
  'dominantBaseline',
]);

const KEBAB_ATTR: Record<string, string> = {
  strokeWidth: 'stroke-width',
  strokeLinecap: 'stroke-linecap',
  strokeLinejoin: 'stroke-linejoin',
  strokeDasharray: 'stroke-dasharray',
  strokeDashoffset: 'stroke-dashoffset',
  fontSize: 'font-size',
  fontWeight: 'font-weight',
  textAnchor: 'text-anchor',
  dominantBaseline: 'dominant-baseline',
};

const UNSAFE_PAINT_RE =
  /(?:url\s*\(\s*['"]?\s*(?:https?:|data:|javascript:|vbscript:)|expression\s*\(|javascript\s*:)/i;

function safePaint(val: unknown): string | number | undefined {
  if (val === undefined || val === null) return undefined;
  if (typeof val === 'number') return Number.isFinite(val) ? val : undefined;
  const s = String(val).trim();
  if (!s || UNSAFE_PAINT_RE.test(s)) return undefined;
  return s;
}

function renderSvgChild(vnode: VNode): ReturnType<typeof h> | null {
  const tag = SVG_TAG_MAP[vnode.component];
  if (!tag) return null;
  const attrs: Record<string, unknown> = { key: vnode.id };
  for (const [k, v] of Object.entries(vnode.props || {})) {
    if (!SAFE_ATTR_KEYS.has(k)) continue;
    const cleaned = k === 'fill' || k === 'stroke' || k === 'transform' ? safePaint(v) : v;
    if (cleaned === undefined || cleaned === null) continue;
    attrs[KEBAB_ATTR[k] || k] = cleaned;
  }
  const clickEvt = vnode.events?.onClick;
  if (clickEvt) {
    attrs.class = 'iui-svg-clickable';
    attrs.onClick = () => emit('dispatch', clickEvt, String(vnode.props?.id ?? vnode.id));
  }
  if (vnode.component === 'SvgText') {
    const label =
      typeof vnode.props?.text === 'string' || typeof vnode.props?.text === 'number'
        ? String(vnode.props.text)
        : '';
    return h(tag, attrs, label);
  }
  const children = (vnode.children || []).map(renderSvgChild).filter(Boolean);
  return h(tag, attrs, children);
}

const safeViewBox = computed(() => {
  const raw = String(props.viewBox || '').trim();
  return /^-?\d+(?:\.\d+)?(?:\s+|,)-?\d+(?:\.\d+)?(?:\s+|,)\d+(?:\.\d+)?(?:\s+|,)\d+(?:\.\d+)?$/.test(
    raw,
  )
    ? raw
    : '0 0 360 180';
});

const wrapClasses = computed(() => {
  const cls: string[] = ['iui-svg-wrap'];
  if (props.align === 'center') cls.push('is-centered');
  if (props.maxW !== undefined) {
    const n = Number(props.maxW);
    if (Number.isFinite(n) && n > 0) {
      if (n <= 120) cls.push('iui-svg-maxw--2xs');
      else if (n <= 176) cls.push('iui-svg-maxw--s');
      else if (n <= 280) cls.push('iui-svg-maxw--xs');
      else if (n <= 400) cls.push('iui-svg-maxw--sm');
      else if (n <= 560) cls.push('iui-svg-maxw--md');
      else if (n <= 760) cls.push('iui-svg-maxw--lg');
      else cls.push('iui-svg-maxw--xl');
    }
  }
  return cls;
});

const svgContent = () => (props.node.children || []).map(renderSvgChild).filter(Boolean);
</script>

<template>
  <div :class="wrapClasses">
    <svg
      :id="id"
      class="iui-svg"
      :viewBox="safeViewBox"
      :preserveAspectRatio="preserveAspectRatio"
      role="img"
      :aria-label="ariaLabel"
    >
      <component :is="() => svgContent()" />
    </svg>
  </div>
</template>
