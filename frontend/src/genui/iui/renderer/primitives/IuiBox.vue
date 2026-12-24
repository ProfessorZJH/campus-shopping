<script setup lang="ts">
import { computed, inject, provide } from 'vue';
import { IUI_SURFACE_DEPTH_KEY } from '../context.ts';

const props = withDefaults(
  defineProps<{
    id?: string;
    display?: 'flex' | 'grid' | 'inline-flex' | 'block';
    direction?: 'row' | 'column';
    columns?: number | string;
    span?: number | string;
    flex?: number | string;
    wrap?: boolean;
    align?: 'start' | 'center' | 'end' | 'stretch' | 'baseline';
    justify?: 'start' | 'center' | 'end' | 'between' | 'around';
    gap?: number | 'none' | 'xs' | 'sm' | 'md' | 'lg' | 'xl';
    p?: number | 'none' | 'xs' | 'sm' | 'md' | 'lg' | 'xl';
    px?: number | 'none' | 'xs' | 'sm' | 'md' | 'lg' | 'xl';
    py?: number | 'none' | 'xs' | 'sm' | 'md' | 'lg' | 'xl';
    pt?: number | 'none' | 'xs' | 'sm' | 'md' | 'lg' | 'xl';
    pb?: number | 'none' | 'xs' | 'sm' | 'md' | 'lg' | 'xl';
    pl?: number | 'none' | 'xs' | 'sm' | 'md' | 'lg' | 'xl';
    pr?: number | 'none' | 'xs' | 'sm' | 'md' | 'lg' | 'xl';
    w?: 'auto' | 'full' | 'fit' | number | string;
    maxW?: 'none' | 'sm' | 'md' | 'lg' | 'full' | number | string;
    minW?: number | string;
    surface?: 'none' | 'subtle' | 'card' | 'tinted' | 'accent-soft' | 'inverse';
    border?: 'none' | 'hairline' | 'top' | 'bottom' | 'left' | 'strong';
    radius?: 'none' | 'sm' | 'md' | 'lg' | 'xl' | 'full';
    shadow?: 'none' | 'xs' | 'float';
    overflow?: 'visible' | 'hidden' | 'x-auto';
    title?: string;
  }>(),
  {
    display: 'flex',
    direction: 'column',
    wrap: false,
    surface: 'none',
    border: 'none',
    radius: 'none',
    shadow: 'none',
    overflow: 'visible',
  },
);

const emit = defineEmits<{
  (e: 'click'): void;
}>();

const parentDepth = inject(IUI_SURFACE_DEPTH_KEY, 0);
const isSurfaceContainer = computed(
  () => props.surface === 'card' || props.surface === 'subtle' || props.surface === 'tinted',
);
const effectiveDepth = computed(() => parentDepth + (isSurfaceContainer.value ? 1 : 0));
provide(IUI_SURFACE_DEPTH_KEY, effectiveDepth.value);

// Auto-flattening rule: inside an existing surface container, nested `card` boxes
// drop heavy borders/shadows so layouts never degenerate into box-inside-box soup.
const effectiveSurface = computed(() => {
  if (parentDepth >= 1 && props.surface === 'card') return 'subtle';
  return props.surface;
});
const effectiveBorder = computed(() => {
  if (parentDepth >= 1 && props.border === 'strong') return 'hairline';
  if (parentDepth >= 2 && props.border === 'hairline') return 'none';
  return props.border;
});
const effectiveShadow = computed(() => (parentDepth >= 1 ? 'none' : props.shadow));

const SPACE_MAP: Record<string, string> = {
  none: '0px',
  xs: '4px',
  sm: '8px',
  md: '12px',
  lg: '16px',
  xl: '24px',
};

const MAX_W_MAP: Record<string, string> = {
  none: 'none',
  sm: '360px',
  md: '520px',
  lg: '760px',
  full: '100%',
};

function toSpace(val?: number | string): string | undefined {
  if (val === undefined || val === null || val === '') return undefined;
  if (typeof val === 'number' && Number.isFinite(val)) {
    return `${Math.max(0, Math.min(64, val))}px`;
  }
  const s = String(val).trim();
  if (Object.prototype.hasOwnProperty.call(SPACE_MAP, s)) return SPACE_MAP[s];
  if (/^\d+$/.test(s)) return `${Math.max(0, Math.min(64, Number(s)))}px`;
  return undefined;
}

const computedStyle = computed(() => {
  const s: Record<string, string> = {};
  const gapPx = toSpace(props.gap);
  if (gapPx) s.gap = gapPx;
  const pAll = toSpace(props.p);
  if (pAll) s.padding = pAll;
  const pX = toSpace(props.px);
  if (pX) {
    s.paddingLeft = pX;
    s.paddingRight = pX;
  }
  const pY = toSpace(props.py);
  if (pY) {
    s.paddingTop = pY;
    s.paddingBottom = pY;
  }
  const pT = toSpace(props.pt);
  if (pT) s.paddingTop = pT;
  const pB = toSpace(props.pb);
  if (pB) s.paddingBottom = pB;
  const pL = toSpace(props.pl);
  if (pL) s.paddingLeft = pL;
  const pR = toSpace(props.pr);
  if (pR) s.paddingRight = pR;
  if (props.display === 'grid' && props.columns !== undefined) {
    const col = Number(props.columns);
    if (Number.isInteger(col) && col >= 1 && col <= 12) {
      s.gridTemplateColumns = `repeat(${col}, minmax(0, 1fr))`;
    } else if (String(props.columns) === 'auto-fit') {
      s.gridTemplateColumns = 'repeat(auto-fit, minmax(180px, 1fr))';
    }
  }
  if (props.span !== undefined) {
    const sp = Number(props.span);
    if (Number.isInteger(sp) && sp >= 1 && sp <= 12) {
      s.gridColumn = `span ${sp} / span ${sp}`;
    }
  }
  if (props.flex !== undefined) {
    const fl = String(props.flex).trim();
    if (/^(?:\d+(?:\.\d+)?|none|auto)$/.test(fl)) {
      s.flex = fl;
      if (fl !== 'none' && fl !== '0') s.minWidth = '0';
    }
  }
  if (props.w !== undefined) {
    if (props.w === 'full') s.width = '100%';
    else if (props.w === 'fit') s.width = 'fit-content';
    else if (props.w === 'auto') s.width = 'auto';
    else if (typeof props.w === 'number' && Number.isFinite(props.w))
      s.width = `${Math.max(0, Math.min(1200, props.w))}px`;
    else if (/^\d{1,3}%$/.test(String(props.w).trim())) s.width = String(props.w).trim();
  }
  if (props.maxW !== undefined) {
    const mw = String(props.maxW).trim();
    if (Object.prototype.hasOwnProperty.call(MAX_W_MAP, mw)) s.maxWidth = MAX_W_MAP[mw];
    else if (typeof props.maxW === 'number' && Number.isFinite(props.maxW))
      s.maxWidth = `${Math.max(0, Math.min(1200, props.maxW))}px`;
  }
  if (props.minW !== undefined && typeof props.minW === 'number' && Number.isFinite(props.minW)) {
    s.minWidth = `${Math.max(0, Math.min(600, props.minW))}px`;
  }
  return s;
});

const ALIGN_CLASS: Record<string, string> = {
  start: 'iui-items-start',
  center: 'iui-items-center',
  end: 'iui-items-end',
  stretch: 'iui-items-stretch',
  baseline: 'iui-items-baseline',
};

const JUSTIFY_CLASS: Record<string, string> = {
  start: 'iui-justify-start',
  center: 'iui-justify-center',
  end: 'iui-justify-end',
  between: 'iui-justify-between',
  around: 'iui-justify-around',
};
</script>

<template>
  <div
    :id="id"
    class="iui-box"
    :class="[
      `iui-display-${display}`,
      display === 'flex' || display === 'inline-flex' ? `iui-dir-${direction}` : '',
      wrap ? 'iui-wrap' : '',
      align ? ALIGN_CLASS[align] : '',
      justify ? JUSTIFY_CLASS[justify] : '',
      `iui-surface-${effectiveSurface}`,
      `iui-border-${effectiveBorder}`,
      `iui-radius-${radius}`,
      `iui-shadow-${effectiveShadow}`,
      `iui-overflow-${overflow}`,
    ]"
    :style="computedStyle"
    :title="title"
    @click="emit('click')"
  >
    <slot />
  </div>
</template>
