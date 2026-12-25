<script setup lang="ts">
import { computed, ref } from 'vue';
import type { Chart, Plugin } from 'chart.js';
import type { SafePropValue } from '@iui/protocol/index.ts';
import {
  buildDefaultCornerBadgeBoxes,
  rectsOverlap,
  solveQuadrantLabels,
  type PlacedQuadrantLabel,
  type PlotRect,
} from '../quadrantLayout.ts';
import { resolvePaletteSwatchClass, useChartJs, type IuiChartThemeTokens } from '../useChartJs.ts';

interface LineItem {
  label: string;
  value: number;
}

interface LineSeries {
  name: string;
  values?: number[];
  data?: number[];
  color?: string;
}

interface QuadrantRawPoint {
  id?: string;
  skuId?: string;
  label?: string;
  title?: string;
  name?: string;
  x?: number | string;
  y?: number | string;
  price?: number | string;
  priceCent?: number;
  sweetness?: number | string;
  sugar?: number | string;
  score?: number | string;
  selected?: boolean;
  active?: boolean;
  matched?: boolean;
}

interface QuadrantCornerMap {
  topLeft?: string;
  topRight?: string;
  bottomLeft?: string;
  bottomRight?: string;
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
  mode?: string;
  variant?: string;
  points?: QuadrantRawPoint[];
  xLabel?: string;
  yLabel?: string;
  xThreshold?: number;
  yThreshold?: number;
  xMin?: number;
  xMax?: number;
  yMin?: number;
  yMax?: number;
  quadrantLabels?: string[] | QuadrantCornerMap;
  eventId?: string;
}>();

const emit = defineEmits<{
  (e: 'dispatch', eventId: string, payload?: SafePropValue): void;
}>();

const canvasRef = ref<HTMLCanvasElement | null>(null);
let lastSolvedQuadrantLabels: PlacedQuadrantLabel[] = [];

function toNum(raw: unknown): number {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : 0;
  if (typeof raw === 'string') {
    const cleaned = raw.replace(/[¥$€£,\s元%]/g, '');
    const n = Number(cleaned);
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

function hexToRgba(hex: string, alpha: number): string {
  const cleaned = hex.replace('#', '').trim();
  if (cleaned.length === 6) {
    const r = Number.parseInt(cleaned.slice(0, 2), 16);
    const g = Number.parseInt(cleaned.slice(2, 4), 16);
    const b = Number.parseInt(cleaned.slice(4, 6), 16);
    if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
      return `rgba(${r}, ${g}, ${b}, ${alpha})`;
    }
  }
  return `rgba(16, 163, 127, ${alpha})`;
}

function drawRoundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const radius = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

const isQuadrantMode = computed(
  () =>
    props.mode === 'quadrant' ||
    props.variant === 'quadrant' ||
    (Array.isArray(props.points) &&
      props.points.length > 0 &&
      (!Array.isArray(props.series) || props.series.length === 0) &&
      (!Array.isArray(props.items) || props.items.length === 0)),
);

interface NormalizedQuadrantPoint {
  id: string;
  skuId?: string;
  label: string;
  x: number;
  y: number;
  selected: boolean;
}

const normalizedQuadrantPoints = computed<NormalizedQuadrantPoint[]>(() => {
  if (!Array.isArray(props.points)) return [];
  return props.points.map((pt, idx) => {
    const rawX =
      pt?.x !== undefined
        ? pt.x
        : pt?.price !== undefined
          ? pt.price
          : typeof pt?.priceCent === 'number'
            ? pt.priceCent / 100
            : 0;
    const rawY =
      pt?.y !== undefined
        ? pt.y
        : pt?.sweetness !== undefined
          ? pt.sweetness
          : pt?.sugar !== undefined
            ? pt.sugar
            : (pt?.score ?? 0);
    const selFlag = pt?.selected ?? pt?.active ?? pt?.matched;
    const selected = typeof selFlag === 'boolean' ? selFlag : true;
    const skuId = pt?.skuId ? String(pt.skuId) : undefined;
    const id = String(pt?.id ?? skuId ?? `qpt-${idx}`);
    const label = String(pt?.label ?? pt?.title ?? pt?.name ?? `商品 ${idx + 1}`);
    return {
      id,
      skuId,
      label,
      x: toNum(rawX),
      y: toNum(rawY),
      selected,
    };
  });
});

const allSameY = computed(() => {
  const pts = normalizedQuadrantPoints.value;
  if (pts.length < 2) return false;
  const firstY = pts[0].y;
  return pts.every((p) => Math.abs(p.y - firstY) < 1e-6);
});

const effectiveSubtitle = computed(() => {
  if (props.subtitle && String(props.subtitle).trim()) {
    return String(props.subtitle).trim();
  }
  if (isQuadrantMode.value && allSameY.value) {
    return `当前 ${normalizedQuadrantPoints.value.length} 款纵轴数值相同，横轴按数值分布`;
  }
  return '';
});

const resolvedQuadrantCorners = computed(() => {
  const defaults = {
    topLeft: '实惠偏甜',
    topRight: '高价偏甜',
    bottomLeft: '实惠清爽',
    bottomRight: '高价清爽',
  };
  const raw = props.quadrantLabels;
  if (Array.isArray(raw) && raw.length >= 4) {
    return {
      topLeft: String(raw[0] || defaults.topLeft),
      topRight: String(raw[1] || defaults.topRight),
      bottomLeft: String(raw[2] || defaults.bottomLeft),
      bottomRight: String(raw[3] || defaults.bottomRight),
    };
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return {
      topLeft: String(raw.topLeft || defaults.topLeft),
      topRight: String(raw.topRight || defaults.topRight),
      bottomLeft: String(raw.bottomLeft || defaults.bottomLeft),
      bottomRight: String(raw.bottomRight || defaults.bottomRight),
    };
  }
  return defaults;
});

const normalizedLabels = computed<string[]>(() => {
  if (Array.isArray(props.labels) && props.labels.length > 0) {
    return props.labels.map((l) => String(l ?? ''));
  }
  if (Array.isArray(props.items) && props.items.length > 0) {
    return props.items.map((x) => String(x?.label ?? ''));
  }
  return [];
});

const normalizedSeries = computed<Array<{ name: string; values: number[]; swatchClass: string }>>(
  () => {
    if (Array.isArray(props.series) && props.series.length > 0) {
      return props.series.map((s, idx) => {
        const rawVals = Array.isArray(s?.values) ? s.values : Array.isArray(s?.data) ? s.data : [];
        return {
          name: String(s?.name ?? `系列 ${idx + 1}`),
          values: rawVals.map(toNum),
          swatchClass: resolvePaletteSwatchClass(idx),
        };
      });
    }
    if (Array.isArray(props.items) && props.items.length > 0) {
      return [
        {
          name: props.title || '数值',
          values: props.items.map((x) => toNum(x?.value)),
          swatchClass: resolvePaletteSwatchClass(0),
        },
      ];
    }
    return [];
  },
);

const pointCount = computed(() =>
  isQuadrantMode.value
    ? normalizedQuadrantPoints.value.length
    : Math.max(
        normalizedLabels.value.length,
        ...normalizedSeries.value.map((s) => s.values.length),
        0,
      ),
);

const stageClass = computed(() => {
  if (isQuadrantMode.value) {
    return ['iui-chart-stage', 'iui-chart-stage--quadrant', props.eventId ? 'is-interactive' : ''];
  }
  const h = Number(props.height ?? 216);
  const sizeMod =
    h <= 180 ? 'iui-chart-stage--sm' : h >= 260 ? 'iui-chart-stage--lg' : 'iui-chart-stage--md';
  return ['iui-chart-stage', sizeMod, props.eventId ? 'is-interactive' : ''];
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
  return Number.isInteger(v) ? `${p}${v}` : `${p}${Number(v.toFixed(1))}`;
}

function fmtValue(v: number): string {
  const p = props.prefix || '';
  const u = props.unit ? ` ${props.unit}` : '';
  const formatted = Number.isInteger(v)
    ? v.toLocaleString('en-US')
    : v.toLocaleString('en-US', { maximumFractionDigits: 2 });
  return `${p}${formatted}${u}`;
}

function formatQuadrantX(v: number): string {
  const xl = String(props.xLabel || '');
  const isCurrency = props.prefix === '¥' || /价|元|预算/.test(xl);
  const numStr = Number.isInteger(v) ? String(v) : v.toFixed(2).replace(/\.?0+$/, '');
  return isCurrency ? `¥${Number.isInteger(v) ? v : v.toFixed(2)}` : numStr;
}

function formatQuadrantY(v: number): string {
  return Number.isInteger(v) ? String(v) : v.toFixed(1).replace(/\.0$/, '');
}

function dispatchQuadrantPoint(pt: NormalizedQuadrantPoint): void {
  if (!props.eventId) return;
  emit('dispatch', props.eventId, pt.skuId ?? pt.id ?? pt.label);
}

const quadrantDomain = computed(() => {
  const pts = normalizedQuadrantPoints.value;
  const xs = pts.map((p) => p.x);
  const ys = pts.map((p) => p.y);
  if (typeof props.xThreshold === 'number' && Number.isFinite(props.xThreshold)) {
    xs.push(props.xThreshold);
  }
  if (typeof props.yThreshold === 'number' && Number.isFinite(props.yThreshold)) {
    ys.push(props.yThreshold);
  }

  const rawMinX = xs.length ? Math.min(...xs) : 0;
  const rawMaxX = xs.length ? Math.max(...xs) : 30;
  const spanX = Math.max(4, rawMaxX - rawMinX);
  const padX = spanX * 0.18;
  const xMin =
    typeof props.xMin === 'number' && Number.isFinite(props.xMin)
      ? props.xMin
      : Math.max(0, Math.floor((rawMinX - padX) * 2) / 2);
  const xMax =
    typeof props.xMax === 'number' && Number.isFinite(props.xMax)
      ? props.xMax
      : Math.ceil((rawMaxX + padX) * 2) / 2;

  const rawMinY = ys.length ? Math.min(...ys) : 0;
  const rawMaxY = ys.length ? Math.max(...ys) : 10;
  const spanY = Math.max(2, rawMaxY - rawMinY);
  const padY = spanY * 0.24;
  const yMin =
    typeof props.yMin === 'number' && Number.isFinite(props.yMin)
      ? props.yMin
      : Math.max(0, Math.floor((rawMinY - padY) * 2) / 2);
  const yMax =
    typeof props.yMax === 'number' && Number.isFinite(props.yMax)
      ? props.yMax
      : Math.ceil((rawMaxY + padY) * 2) / 2;

  const midX =
    typeof props.xThreshold === 'number' && Number.isFinite(props.xThreshold)
      ? props.xThreshold
      : (xMin + xMax) / 2;
  const midY =
    typeof props.yThreshold === 'number' && Number.isFinite(props.yThreshold)
      ? props.yThreshold
      : (yMin + yMax) / 2;

  return { xMin, xMax: Math.max(xMin + 2, xMax), yMin, yMax: Math.max(yMin + 2, yMax), midX, midY };
});

function createQuadrantCanvasPlugin(theme: IuiChartThemeTokens): Plugin<'scatter'> {
  return {
    id: 'iuiQuadrantOverlay',
    beforeDatasetsDraw(chart: Chart<'scatter'>) {
      const area = chart.chartArea;
      const xScale = chart.scales.x;
      const yScale = chart.scales.y;
      if (!area || !xScale || !yScale) return;

      const { ctx } = chart;
      const dom = quadrantDomain.value;
      const xThreshPx = Math.max(
        area.left,
        Math.min(area.right, xScale.getPixelForValue(dom.midX)),
      );
      const yThreshPx = Math.max(
        area.top,
        Math.min(area.bottom, yScale.getPixelForValue(dom.midY)),
      );

      ctx.save();
      ctx.beginPath();
      ctx.rect(area.left, area.top, area.right - area.left, area.bottom - area.top);
      ctx.clip();

      // Subtle quadrant background tinting (sweet-spot bottom-left emerald wash)
      ctx.fillStyle = theme.isDark ? 'rgba(52, 211, 153, 0.065)' : 'rgba(16, 163, 127, 0.045)';
      ctx.fillRect(
        area.left,
        yThreshPx,
        Math.max(0, xThreshPx - area.left),
        Math.max(0, area.bottom - yThreshPx),
      );
      ctx.fillStyle = theme.isDark ? 'rgba(148, 163, 184, 0.04)' : 'rgba(15, 23, 42, 0.018)';
      ctx.fillRect(
        xThreshPx,
        area.top,
        Math.max(0, area.right - xThreshPx),
        Math.max(0, yThreshPx - area.top),
      );

      // Compute 4 safe corner badge boxes (compact on <380px mobile plot width)
      const isCompactPlot = area.right - area.left < 380;
      const badgeW = isCompactPlot ? 56 : 68;
      const badgeH = isCompactPlot ? 19 : 21;
      const cornerBoxes = buildDefaultCornerBadgeBoxes(area as PlotRect, badgeW, badgeH);

      // Horizontal yThreshold dashed line (skip when threshold is at outer ceiling/floor)
      ctx.strokeStyle = theme.isDark ? 'rgba(148, 163, 184, 0.34)' : 'rgba(100, 116, 139, 0.32)';
      ctx.lineWidth = 1.15;
      ctx.setLineDash([4, 4]);
      const yInsideDomain = dom.midY > dom.yMin + 1 && dom.midY < dom.yMax - 1;
      const yHitsTopCorners = yThreshPx < cornerBoxes[0].bottom + 4;
      const yHitsBottomCorners = yThreshPx > cornerBoxes[2].top - 4;
      const yStartX = yHitsTopCorners || yHitsBottomCorners ? cornerBoxes[0].right + 8 : area.left;
      const yEndX = yHitsTopCorners || yHitsBottomCorners ? cornerBoxes[1].left - 8 : area.right;
      if (yInsideDomain && yEndX > yStartX) {
        ctx.beginPath();
        ctx.moveTo(yStartX, yThreshPx);
        ctx.lineTo(yEndX, yThreshPx);
        ctx.stroke();
      }

      // Vertical xThreshold dashed line (accent green)
      ctx.strokeStyle = theme.accent;
      ctx.lineWidth = 1.4;
      ctx.setLineDash([5, 4]);
      const xHitsLeftCorners = xThreshPx < cornerBoxes[0].right + 3;
      const xHitsRightCorners = xThreshPx > cornerBoxes[1].left - 3;
      const xStartY = xHitsLeftCorners || xHitsRightCorners ? cornerBoxes[0].bottom + 6 : area.top;
      const xEndY = xHitsLeftCorners || xHitsRightCorners ? cornerBoxes[2].top - 6 : area.bottom;
      if (xEndY > xStartY) {
        ctx.beginPath();
        ctx.moveTo(xThreshPx, xStartY);
        ctx.lineTo(xThreshPx, xEndY);
        ctx.stroke();
      }
      ctx.setLineDash([]);

      // Draw 4 corner quadrant badges in safe corner zones
      const corners = resolvedQuadrantCorners.value;
      const badgeTexts = [
        { box: cornerBoxes[0], text: corners.topLeft, sweet: false },
        { box: cornerBoxes[1], text: corners.topRight, sweet: false },
        { box: cornerBoxes[2], text: corners.bottomLeft, sweet: true },
        { box: cornerBoxes[3], text: corners.bottomRight, sweet: false },
      ];
      ctx.font = `600 ${isCompactPlot ? '9.5px' : '10.5px'} ${theme.fontFamily}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      for (const item of badgeTexts) {
        drawRoundedRectPath(ctx, item.box.left, item.box.top, item.box.width, item.box.height, 6);
        ctx.fillStyle = item.sweet
          ? theme.isDark
            ? 'rgba(16, 163, 127, 0.2)'
            : 'rgba(236, 253, 245, 0.92)'
          : theme.isDark
            ? 'rgba(30, 41, 59, 0.78)'
            : 'rgba(248, 250, 252, 0.9)';
        ctx.fill();
        ctx.strokeStyle = item.sweet
          ? theme.isDark
            ? 'rgba(52, 211, 153, 0.35)'
            : 'rgba(16, 163, 127, 0.24)'
          : theme.border;
        ctx.lineWidth = 1;
        ctx.stroke();
        ctx.fillStyle = item.sweet ? theme.accent : theme.subtle;
        ctx.fillText(
          item.text,
          item.box.left + item.box.width / 2,
          item.box.top + item.box.height / 2,
        );
      }

      ctx.restore();
    },
    afterDatasetsDraw(chart: Chart<'scatter'>) {
      const area = chart.chartArea;
      const xScale = chart.scales.x;
      const yScale = chart.scales.y;
      if (!area || !xScale || !yScale) return;

      const pts = normalizedQuadrantPoints.value;
      if (pts.length === 0) {
        lastSolvedQuadrantLabels = [];
        return;
      }

      const { ctx } = chart;
      const isCompactPlot = area.right - area.left < 380;
      const labelFontPx = isCompactPlot ? '10.5px' : '11.5px';
      ctx.save();
      ctx.font = `500 ${labelFontPx} ${theme.fontFamily}`;

      const dom = quadrantDomain.value;
      const xThreshPx = xScale.getPixelForValue(dom.midX);
      const yThreshPx = yScale.getPixelForValue(dom.midY);
      const cornerBoxes = buildDefaultCornerBadgeBoxes(
        area as PlotRect,
        isCompactPlot ? 56 : 68,
        isCompactPlot ? 19 : 21,
      );

      const solverInputs = pts.map((pt) => ({
        id: pt.id,
        label: pt.label,
        px: xScale.getPixelForValue(pt.x),
        py: yScale.getPixelForValue(pt.y),
        radius: pt.selected ? (isCompactPlot ? 5.2 : 6) : isCompactPlot ? 4.2 : 4.6,
        selected: pt.selected,
      }));

      const placed = solveQuadrantLabels(solverInputs, area as PlotRect, {
        xThresholdPx: xThreshPx,
        yThresholdPx: yThreshPx,
        cornerBadgeBoxes: cornerBoxes,
        labelHeight: isCompactPlot ? 18 : 20,
        labelPadX: isCompactPlot ? 5 : 7,
        maxChars: isCompactPlot ? 7 : 10,
        measureTextWidth: (txt) => ctx.measureText(txt).width,
      });
      lastSolvedQuadrantLabels = placed;

      // 1. Non-crossing dashed leader lines
      for (const item of placed) {
        if (!item.needsLeaderLine) continue;
        ctx.save();
        ctx.strokeStyle = item.selected
          ? hexToRgba(theme.accent, theme.isDark ? 0.65 : 0.55)
          : theme.isDark
            ? 'rgba(148, 163, 184, 0.42)'
            : 'rgba(100, 116, 139, 0.42)';
        ctx.lineWidth = 1.15;
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.moveTo(item.leaderFromX, item.leaderFromY);
        ctx.lineTo(item.leaderToX, item.leaderToY);
        ctx.stroke();
        ctx.restore();
      }

      // 2. Crisp scatter points (selected emerald halo ring vs unmatched muted dot)
      for (const item of placed) {
        if (item.selected) {
          ctx.beginPath();
          ctx.arc(item.pointX, item.pointY, item.radius + 4, 0, Math.PI * 2);
          ctx.fillStyle = hexToRgba(theme.accent, theme.isDark ? 0.24 : 0.16);
          ctx.fill();

          ctx.beginPath();
          ctx.arc(item.pointX, item.pointY, item.radius, 0, Math.PI * 2);
          ctx.fillStyle = theme.accent;
          ctx.fill();
          ctx.lineWidth = 1.8;
          ctx.strokeStyle = theme.isDark ? '#0f172a' : '#ffffff';
          ctx.stroke();
        } else {
          ctx.beginPath();
          ctx.arc(item.pointX, item.pointY, item.radius, 0, Math.PI * 2);
          ctx.fillStyle = theme.isDark ? 'rgba(148, 163, 184, 0.52)' : 'rgba(148, 163, 184, 0.72)';
          ctx.fill();
          ctx.lineWidth = 1.4;
          ctx.strokeStyle = theme.isDark ? '#1e293b' : '#ffffff';
          ctx.stroke();
        }
      }

      // 3. Non-overlapping pill labels
      ctx.font = `500 ${labelFontPx} ${theme.fontFamily}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      for (const item of placed) {
        // Guard against any residual overlap by subtly nudging opacity only if needed
        drawRoundedRectPath(ctx, item.box.left, item.box.top, item.box.width, item.box.height, 6);
        ctx.fillStyle = item.selected
          ? theme.isDark
            ? 'rgba(15, 23, 42, 0.9)'
            : 'rgba(255, 255, 255, 0.95)'
          : theme.isDark
            ? 'rgba(15, 23, 42, 0.74)'
            : 'rgba(248, 250, 252, 0.88)';
        ctx.fill();
        ctx.strokeStyle = item.selected
          ? hexToRgba(theme.accent, theme.isDark ? 0.55 : 0.36)
          : theme.border;
        ctx.lineWidth = 1;
        ctx.stroke();

        ctx.fillStyle = item.selected ? theme.ink : theme.subtle;
        ctx.fillText(
          item.displayText,
          item.box.left + item.box.width / 2,
          item.box.top + item.box.height / 2 + 0.5,
        );
      }

      ctx.restore();
    },
  };
}

useChartJs<'line' | 'scatter'>({
  canvasRef,
  watchDeps: [
    isQuadrantMode,
    normalizedQuadrantPoints,
    quadrantDomain,
    resolvedQuadrantCorners,
    normalizedLabels,
    normalizedSeries,
    () => props.xLabel,
    () => props.yLabel,
    () => props.xThreshold,
    () => props.yThreshold,
    () => props.unit,
    () => props.prefix,
  ],
  buildConfig: (theme, ctx) => {
    if (pointCount.value === 0) return null;

    if (isQuadrantMode.value) {
      const pts = normalizedQuadrantPoints.value;
      const dom = quadrantDomain.value;
      const xAxisTitle = props.xLabel || '价格 (元)';
      const yAxisTitle = props.yLabel || '甜度 / 指标';

      return {
        type: 'scatter',
        plugins: [createQuadrantCanvasPlugin(theme) as Plugin<'line' | 'scatter'>],
        data: {
          datasets: [
            {
              label: props.title || '商品分布',
              data: pts.map((p) => ({ x: p.x, y: p.y })),
              // Visual dots & jitter are drawn crisply by iuiQuadrantOverlay; keep generous hit radius for Tooltip!
              pointRadius: 0,
              pointHoverRadius: 0,
              pointHitRadius: 16,
            },
          ],
        },
        options: {
          layout: {
            padding: { top: 18, right: 18, bottom: 8, left: 10 },
          },
          onClick: (event, elements) => {
            if (!props.eventId) return;
            const ex = typeof event.x === 'number' ? event.x : null;
            const ey = typeof event.y === 'number' ? event.y : null;
            if (ex !== null && ey !== null && lastSolvedQuadrantLabels.length === pts.length) {
              const clickRect = {
                left: ex,
                right: ex,
                top: ey,
                bottom: ey,
                width: 1,
                height: 1,
              };
              for (let i = 0; i < lastSolvedQuadrantLabels.length; i++) {
                const pl = lastSolvedQuadrantLabels[i];
                if (
                  rectsOverlap(clickRect, pl.box, 2) ||
                  Math.hypot(ex - pl.pointX, ey - pl.pointY) <= pl.radius + 7
                ) {
                  dispatchQuadrantPoint(pts[i]);
                  return;
                }
              }
            }
            if (elements && elements.length > 0) {
              const hit = pts[elements[0].index];
              if (hit) dispatchQuadrantPoint(hit);
            }
          },
          plugins: {
            tooltip: {
              backgroundColor: theme.tooltipBg,
              titleColor: theme.tooltipTitle,
              bodyColor: theme.tooltipBody,
              borderColor: theme.tooltipBorder,
              borderWidth: 1,
              cornerRadius: 10,
              padding: 10,
              displayColors: false,
              titleFont: { family: theme.fontFamily, size: 12.5, weight: 600 },
              bodyFont: { family: theme.fontFamily, size: 11.5 },
              callbacks: {
                title: (items) => {
                  const idx = items[0]?.dataIndex ?? 0;
                  return pts[idx]?.label || '';
                },
                label: (item) => {
                  const pt = pts[item.dataIndex];
                  if (!pt) return '';
                  const lines = [
                    `${xAxisTitle}：${formatQuadrantX(pt.x)}`,
                    `${yAxisTitle}：${formatQuadrantY(pt.y)}`,
                  ];
                  if (props.eventId) {
                    lines.push('点击切换/查看该商品');
                  }
                  return lines;
                },
              },
            },
          },
          scales: {
            x: {
              type: 'linear',
              min: dom.xMin,
              max: Number((dom.xMax + Math.max(1, (dom.xMax - dom.xMin) * 0.08)).toFixed(2)),
              border: { display: false },
              grid: { color: theme.gridLine },
              title: {
                display: Boolean(xAxisTitle),
                text: xAxisTitle,
                color: theme.muted,
                font: { family: theme.fontFamily, size: 11.5, weight: 600 },
              },
              ticks: {
                color: theme.subtle,
                font: { family: theme.fontFamily, size: 11 },
                maxTicksLimit: 6,
                callback: (val) => {
                  const n = Number(val);
                  if (n < dom.xMin - 1e-6 || n > dom.xMax + 1e-6) return '';
                  return formatQuadrantX(n);
                },
              },
            },
            y: {
              type: 'linear',
              min: dom.yMin - Math.max(8, (dom.yMax - dom.yMin) * 0.11),
              max: dom.yMax + Math.max(8, (dom.yMax - dom.yMin) * 0.11),
              border: { display: false },
              grid: { color: theme.gridLine },
              // Never draw rotated vertical Chinese text on Canvas; rendered horizontally above stage!
              title: {
                display: false,
              },
              ticks: {
                color: theme.subtle,
                font: { family: theme.fontFamily, size: 11 },
                stepSize: 25,
                callback: (val) => {
                  const n = Number(val);
                  if (n < dom.yMin - 1e-6 || n > dom.yMax + 1e-6) return '';
                  return formatQuadrantY(n);
                },
              },
            },
          },
        },
      };
    }

    // Standard LineChart mode
    const labels =
      normalizedLabels.value.length >= pointCount.value
        ? normalizedLabels.value
        : Array.from(
            { length: pointCount.value },
            (_, idx) => normalizedLabels.value[idx] ?? `${idx + 1}`,
          );

    const datasets = normalizedSeries.value.map((s, idx) => {
      const color = theme.palette[idx % theme.palette.length];
      const grad = ctx.createLinearGradient(0, 0, 0, 220);
      grad.addColorStop(0, hexToRgba(color, theme.isDark ? 0.28 : 0.22));
      grad.addColorStop(1, hexToRgba(color, 0.01));

      return {
        label: s.name,
        data: s.values,
        borderColor: color,
        backgroundColor: idx === 0 ? grad : hexToRgba(color, 0.08),
        fill: idx === 0,
        tension: 0.35,
        borderWidth: 2.4,
        pointRadius: pointCount.value <= 1 ? 4.5 : 2.5,
        pointHoverRadius: 5.5,
        pointBackgroundColor: color,
        pointBorderColor: theme.surface,
        pointBorderWidth: 1.8,
      };
    });

    return {
      type: 'line',
      data: {
        labels,
        datasets,
      },
      options: {
        layout: {
          padding: { top: 16, right: 16, bottom: 8, left: 8 },
        },
        interaction: {
          mode: 'index',
          intersect: false,
        },
        onClick: (_event, elements) => {
          if (!props.eventId || !elements?.length) return;
          const idx = elements[0].index;
          emit('dispatch', props.eventId, {
            label: labels[idx] ?? String(idx + 1),
            value: normalizedSeries.value[0]?.values[idx] ?? 0,
            index: idx,
          });
        },
        plugins: {
          tooltip: {
            backgroundColor: theme.tooltipBg,
            titleColor: theme.tooltipTitle,
            bodyColor: theme.tooltipBody,
            borderColor: theme.tooltipBorder,
            borderWidth: 1,
            cornerRadius: 10,
            padding: 10,
            displayColors: true,
            titleFont: { family: theme.fontFamily, size: 12, weight: 600 },
            bodyFont: { family: theme.fontFamily, size: 12 },
            callbacks: {
              label: (item) => {
                const val = Number(item.parsed.y ?? 0);
                return ` ${item.dataset.label || '数值'}：${fmtValue(val)}`;
              },
            },
          },
        },
        scales: {
          x: {
            border: { display: false },
            grid: { display: false },
            ticks: {
              color: theme.subtle,
              font: { family: theme.fontFamily, size: 11 },
              maxRotation: 0,
              autoSkip: true,
              maxTicksLimit: 7,
            },
          },
          y: {
            beginAtZero: true,
            border: { display: false },
            grid: {
              color: theme.gridLine,
            },
            ticks: {
              color: theme.subtle,
              font: { family: theme.fontFamily, size: 11 },
              maxTicksLimit: 5,
              callback: (val) => fmtAxis(Number(val)),
            },
          },
        },
      },
    };
  },
});
</script>

<template>
  <section
    class="iui-chart-card"
    :data-iui-id="id"
    data-iui-component="LineChart"
    :data-chart-mode="isQuadrantMode ? 'quadrant' : 'line'"
  >
    <header
      v-if="title || effectiveSubtitle || (!isQuadrantMode && normalizedSeries.length > 1)"
      class="iui-chart-head"
    >
      <div class="iui-chart-titles">
        <h4 v-if="title" class="iui-chart-title">{{ title }}</h4>
        <p v-if="effectiveSubtitle" class="iui-chart-sub">{{ effectiveSubtitle }}</p>
      </div>
      <div v-if="!isQuadrantMode && normalizedSeries.length > 1" class="iui-chart-legend">
        <span v-for="s in normalizedSeries" :key="s.name" class="iui-chart-leg-item">
          <span class="iui-chart-leg-dot" :class="s.swatchClass"></span>
          <span>{{ s.name }}</span>
        </span>
      </div>
    </header>

    <template v-if="pointCount > 0">
      <div v-if="isQuadrantMode" class="iui-chart-y-caption">
        ↑ {{ yLabel || '甜度指数（越低越清爽）' }}
      </div>
      <div
        :class="stageClass"
        role="img"
        :aria-label="title || (isQuadrantMode ? '四象限对比散点图' : '趋势折线图')"
      >
        <canvas ref="canvasRef" class="iui-chart-canvas" />
      </div>

      <div
        v-if="isQuadrantMode && eventId"
        class="iui-quadrant-pills"
        role="group"
        :aria-label="(title || '四象限商品') + '快捷选择'"
      >
        <button
          v-for="pt in normalizedQuadrantPoints"
          :key="pt.id"
          type="button"
          class="iui-quadrant-pill"
          :class="{ 'is-selected': pt.selected }"
          :data-quadrant-point="pt.skuId || pt.id"
          @click="dispatchQuadrantPoint(pt)"
        >
          <span class="iui-quadrant-pill__dot" />
          <span class="iui-quadrant-pill__name">{{ pt.label }}</span>
          <span class="iui-quadrant-pill__meta">{{ formatQuadrantX(pt.x) }}</span>
        </button>
      </div>
    </template>
    <div v-else class="iui-chart-empty">
      {{ isQuadrantMode ? '暂无分布对比数据' : '暂无趋势数据' }}
    </div>
  </section>
</template>
