<script setup lang="ts">
import { computed, ref } from 'vue';

interface LineItem {
  label: string;
  value: number;
}

interface LineSeries {
  name: string;
  values: number[];
  color?: string;
}

const props = defineProps<{
  id?: string;
  title?: string;
  subtitle?: string;
  labels?: string[];
  items?: LineItem[];
  series?: LineSeries[];
  unit?: string;
  prefix?: string;
  height?: number;
}>();

const PALETTE = ['#10a37f', '#3b82f6', '#6366f1', '#f59e0b', '#ec4899'];

const chartHeight = computed(() => Math.max(150, Math.min(340, Number(props.height ?? 216))));
const vbW = 640;
const vbH = computed(() => chartHeight.value);
const pad = { top: 20, right: 20, bottom: 32, left: 56 };

const normalizedLabels = computed<string[]>(() => {
  if (Array.isArray(props.labels) && props.labels.length > 0) {
    return props.labels.map((l) => String(l ?? ''));
  }
  if (Array.isArray(props.items) && props.items.length > 0) {
    return props.items.map((x) => String(x?.label ?? ''));
  }
  return [];
});

function toNum(raw: unknown): number {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : 0;
  if (typeof raw === 'string') {
    const cleaned = raw.replace(/[¥$€£,\s元%]/g, '');
    const n = Number(cleaned);
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

const normalizedSeries = computed<Array<{ name: string; values: number[]; color: string }>>(() => {
  if (Array.isArray(props.series) && props.series.length > 0) {
    return props.series.map((s, idx) => {
      const rawVals = Array.isArray(s?.values)
        ? s.values
        : Array.isArray((s as any)?.data)
          ? (s as any).data
          : [];
      return {
        name: String(s?.name ?? `系列 ${idx + 1}`),
        values: rawVals.map(toNum),
        color: s?.color || PALETTE[idx % PALETTE.length],
      };
    });
  }
  if (Array.isArray(props.items) && props.items.length > 0) {
    return [
      {
        name: props.title || '数值',
        values: props.items.map((x) => toNum(x?.value)),
        color: PALETTE[0],
      },
    ];
  }
  return [];
});

const pointCount = computed(() =>
  Math.max(
    normalizedLabels.value.length,
    ...normalizedSeries.value.map((s) => s.values.length),
    0,
  ),
);

const allValues = computed(() =>
  normalizedSeries.value.flatMap((s) => s.values).filter((v) => Number.isFinite(v)),
);
const maxVal = computed(() => {
  if (allValues.value.length === 0) return 10;
  let m = 0;
  for (const v of allValues.value) {
    if (v > m) m = v;
  }
  if (m <= 0) return 10;
  // 取整到易读的好看上界并留出顶部呼吸空间，确保曲线永远不顶格裁切
  const raw = m * 1.15;
  const pow = Math.pow(10, Math.floor(Math.log10(raw)));
  return Math.ceil(raw / (pow / 2)) * (pow / 2);
});
const minVal = computed(() => {
  let m = 0;
  for (const v of allValues.value) {
    if (v < m) m = v;
  }
  return m < 0 ? m * 1.12 : 0;
});

function fmtAxis(v: number): string {
  const abs = Math.abs(v);
  const p = props.prefix || '';
  const useWan = /万/.test(`${props.title || ''} ${props.unit || ''}`) && abs >= 10_000;
  if (useWan) {
    const wan = v / 10_000;
    return `${p}${Number.isInteger(wan) ? wan : wan.toFixed(1)}万`;
  }
  if (abs >= 1_000_000) return `${p}${(v / 1_000_000).toFixed(abs % 1_000_000 === 0 ? 0 : 1)}M`;
  if (abs >= 10_000) return `${p}${(v / 1000).toFixed(0)}k`;
  if (abs >= 1000) return `${p}${(v / 1000).toFixed(1)}k`;
  return `${p}${Math.round(v)}`;
}

function fmtValue(v: number): string {
  const p = props.prefix || '';
  const u = props.unit ? ` ${props.unit}` : '';
  const formatted = Number.isInteger(v)
    ? v.toLocaleString('en-US')
    : v.toLocaleString('en-US', { maximumFractionDigits: 2 });
  return `${p}${formatted}${u}`;
}

const plotW = computed(() => vbW - pad.left - pad.right);
const plotH = computed(() => vbH.value - pad.top - pad.bottom);

function getX(idx: number): number {
  if (pointCount.value <= 1) return pad.left + plotW.value / 2;
  return pad.left + (idx / (pointCount.value - 1)) * plotW.value;
}

function getY(val: number): number {
  const span = Math.max(1e-6, maxVal.value - minVal.value);
  const ratio = (val - minVal.value) / span;
  return pad.top + (1 - ratio) * plotH.value;
}

/** 生成丝滑且绝不越界的 SVG 三次贝塞尔曲线路径 */
function buildSmoothPath(pts: Array<{ x: number; y: number }>): string {
  if (pts.length === 0) return '';
  if (pts.length === 1) return `M ${pts[0].x} ${pts[0].y}`;
  const yMin = pad.top;
  const yMax = vbH.value - pad.bottom;
  const clampY = (y: number) => Math.max(yMin, Math.min(yMax, y));
  let d = `M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i - 1] ?? pts[i];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[i + 2] ?? p2;
    const cp1x = p1.x + (p2.x - p0.x) / 6;
    const cp1y = clampY(p1.y + (p2.y - p0.y) / 6);
    const cp2x = p2.x - (p3.x - p1.x) / 6;
    const cp2y = clampY(p2.y - (p3.y - p1.y) / 6);
    d += ` C ${cp1x.toFixed(1)} ${cp1y.toFixed(1)}, ${cp2x.toFixed(1)} ${cp2y.toFixed(1)}, ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`;
  }
  return d;
}

const yTicks = computed(() => {
  const steps = 4;
  return Array.from({ length: steps + 1 }, (_, i) => {
    const v = minVal.value + ((maxVal.value - minVal.value) * i) / steps;
    return { val: v, y: getY(v), text: fmtAxis(v) };
  });
});

const xTickIndices = computed(() => {
  const n = pointCount.value;
  if (n <= 6) return Array.from({ length: n }, (_, i) => i);
  const step = Math.ceil((n - 1) / 5);
  const list: number[] = [];
  for (let i = 0; i < n; i += step) list.push(i);
  if (list[list.length - 1] !== n - 1) list.push(n - 1);
  return list;
});

const renderedSeries = computed(() =>
  normalizedSeries.value.map((s, sIdx) => {
    const pts = s.values.map((v, i) => ({ x: getX(i), y: getY(v), v }));
    const linePath = buildSmoothPath(pts);
    const baselineY = getY(Math.max(0, minVal.value));
    const areaPath =
      pts.length >= 2
        ? `${linePath} L ${pts[pts.length - 1].x.toFixed(1)} ${baselineY.toFixed(1)} L ${pts[0].x.toFixed(1)} ${baselineY.toFixed(1)} Z`
        : '';
    return { ...s, gradId: `iui-lc-g-${props.id || 'c'}-${sIdx}`, pts, linePath, areaPath };
  }),
);

const hoverIdx = ref<number | null>(null);

function onSvgMove(ev: MouseEvent) {
  const svg = ev.currentTarget as SVGSVGElement;
  const rect = svg.getBoundingClientRect();
  if (!rect.width || pointCount.value === 0) return;
  const relX = ((ev.clientX - rect.left) / rect.width) * vbW;
  const clamped = Math.max(pad.left, Math.min(vbW - pad.right, relX));
  if (pointCount.value === 1) {
    hoverIdx.value = 0;
    return;
  }
  const idx = Math.round(((clamped - pad.left) / plotW.value) * (pointCount.value - 1));
  hoverIdx.value = Math.max(0, Math.min(pointCount.value - 1, idx));
}

function onSvgLeave() {
  hoverIdx.value = null;
}

const tooltipLeftPct = computed(() => {
  if (hoverIdx.value === null) return 0;
  return (getX(hoverIdx.value) / vbW) * 100;
});
</script>

<template>
  <section class="iui-chart-card" :data-iui-id="id" data-iui-component="LineChart">
    <header v-if="title || subtitle || renderedSeries.length > 1" class="iui-chart-head">
      <div class="iui-chart-titles">
        <h4 v-if="title" class="iui-chart-title">{{ title }}</h4>
        <p v-if="subtitle" class="iui-chart-sub">{{ subtitle }}</p>
      </div>
      <div v-if="renderedSeries.length > 1" class="iui-chart-legend">
        <span v-for="s in renderedSeries" :key="s.name" class="iui-chart-leg-item">
          <span class="iui-chart-leg-dot" :style="{ backgroundColor: s.color }"></span>
          <span>{{ s.name }}</span>
        </span>
      </div>
    </header>

    <div v-if="pointCount > 0" class="iui-lc-stage" @mousemove="onSvgMove" @mouseleave="onSvgLeave">
      <svg
        class="iui-lc-svg"
        :viewBox="`0 0 ${vbW} ${vbH}`"
        preserveAspectRatio="xMidYMid meet"
        role="img"
        :aria-label="title || '趋势折线图'"
      >
        <defs>
          <linearGradient
            v-for="s in renderedSeries"
            :id="s.gradId"
            :key="s.gradId"
            x1="0"
            y1="0"
            x2="0"
            y2="1"
          >
            <stop offset="0%" :stop-color="s.color" stop-opacity="0.24" />
            <stop offset="100%" :stop-color="s.color" stop-opacity="0.01" />
          </linearGradient>
        </defs>

        <!-- 极克制水平网格 -->
        <g class="iui-lc-grid">
          <template v-for="(t, i) in yTicks" :key="i">
            <line
              :x1="pad.left"
              :x2="vbW - pad.right"
              :y1="t.y"
              :y2="t.y"
              stroke="rgba(15,23,42,0.065)"
              :stroke-dasharray="i === 0 ? undefined : '3 4'"
            />
            <text
              :x="pad.left - 8"
              :y="t.y + 4"
              text-anchor="end"
              class="iui-lc-tick"
            >
              {{ t.text }}
            </text>
          </template>
        </g>

        <!-- X 轴标签 -->
        <g class="iui-lc-xaxis">
          <text
            v-for="xi in xTickIndices"
            :key="xi"
            :x="getX(xi)"
            :y="vbH - 10"
            text-anchor="middle"
            class="iui-lc-tick"
          >
            {{ normalizedLabels[xi] ?? xi + 1 }}
          </text>
        </g>

        <!-- 渐变面积填充 + 平滑主曲线 -->
        <g v-for="s in renderedSeries" :key="`plot-${s.name}`">
          <path v-if="s.areaPath" :d="s.areaPath" :fill="`url(#${s.gradId})`" />
          <path
            :d="s.linePath"
            fill="none"
            :stroke="s.color"
            stroke-width="2.5"
            stroke-linecap="round"
            stroke-linejoin="round"
            class="iui-lc-line"
          />
          <circle
            v-if="s.pts.length === 1"
            :cx="s.pts[0].x"
            :cy="s.pts[0].y"
            r="4.5"
            :fill="s.color"
          />
        </g>

        <!-- 悬停十字准星与发光圆点 -->
        <g v-if="hoverIdx !== null" class="iui-lc-hover">
          <line
            :x1="getX(hoverIdx)"
            :x2="getX(hoverIdx)"
            :y1="pad.top"
            :y2="vbH - pad.bottom"
            stroke="rgba(15,23,42,0.16)"
            stroke-dasharray="3 3"
          />
          <template v-for="s in renderedSeries" :key="`dot-${s.name}`">
            <circle
              v-if="s.pts[hoverIdx]"
              :cx="s.pts[hoverIdx].x"
              :cy="s.pts[hoverIdx].y"
              r="7"
              :fill="s.color"
              fill-opacity="0.18"
            />
            <circle
              v-if="s.pts[hoverIdx]"
              :cx="s.pts[hoverIdx].x"
              :cy="s.pts[hoverIdx].y"
              r="4"
              fill="#ffffff"
              :stroke="s.color"
              stroke-width="2.2"
            />
          </template>
        </g>
      </svg>

      <!-- 白色磨砂玻璃浮动 Tooltip -->
      <div
        v-if="hoverIdx !== null"
        class="iui-lc-tooltip"
        :class="{ 'is-flip': tooltipLeftPct > 70 }"
        :style="{ left: `${tooltipLeftPct}%` }"
      >
        <div class="iui-lc-tt-label">{{ normalizedLabels[hoverIdx] ?? `#${hoverIdx + 1}` }}</div>
        <div v-for="s in renderedSeries" :key="`tt-${s.name}`" class="iui-lc-tt-row">
          <span class="iui-chart-leg-dot" :style="{ backgroundColor: s.color }"></span>
          <span class="iui-lc-tt-name">{{ s.name }}</span>
          <strong class="iui-lc-tt-val">{{ fmtValue(s.values[hoverIdx] ?? 0) }}</strong>
        </div>
      </div>
    </div>
    <div v-else class="iui-chart-empty">暂无趋势数据</div>
  </section>
</template>
