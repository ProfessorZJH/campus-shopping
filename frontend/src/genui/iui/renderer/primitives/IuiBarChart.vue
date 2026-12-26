<script setup lang="ts">
import { computed, ref } from 'vue';
import type { SafePropValue } from '@iui/protocol/index.ts';
import { useChartJs } from '../useChartJs.ts';

interface ChartItem {
  label: string;
  value: number;
}

const props = defineProps<{
  id?: string;
  title?: string;
  subtitle?: string;
  items?: ChartItem[];
  unit?: string;
  prefix?: string;
  max?: number;
  selectedLabel?: string;
  eventId?: string;
}>();

const emit = defineEmits<{
  (e: 'dispatch', eventId: string, payload?: SafePropValue): void;
}>();

const canvasRef = ref<HTMLCanvasElement | null>(null);

const normalized = computed<ChartItem[]>(() =>
  Array.isArray(props.items)
    ? props.items.map((x) => ({
        label: String(x?.label ?? ''),
        value: Number(x?.value ?? 0) || 0,
      }))
    : [],
);

const maxVal = computed(() => {
  if (typeof props.max === 'number' && props.max > 0) return props.max;
  return Math.max(1, ...normalized.value.map((x) => x.value));
});

const peakValue = computed(() =>
  normalized.value.length > 0 ? Math.max(...normalized.value.map((x) => x.value)) : 0,
);

const stageClass = computed(() => {
  const n = normalized.value.length;
  const sizeMod =
    n <= 3
      ? 'iui-chart-stage--sm'
      : n <= 5
        ? 'iui-chart-stage--md'
        : n <= 8
          ? 'iui-chart-stage--lg'
          : 'iui-chart-stage--xl';
  return ['iui-chart-stage', sizeMod, props.eventId ? 'is-interactive' : ''];
});

function formatNum(v: number): string {
  return Number.isInteger(v)
    ? v.toLocaleString('en-US')
    : v.toLocaleString('en-US', { maximumFractionDigits: 2 });
}

function formatWithUnit(v: number): string {
  const p = (props.prefix || '').trim();
  const rawU = (props.unit || '').trim();
  let u = '';
  if (rawU) {
    if (p.includes('¥') && rawU === '元') {
      u = '';
    } else if (p.includes('¥') && !rawU.startsWith('/')) {
      u = `/${rawU}`;
    } else {
      u = rawU.startsWith('/') || rawU === '%' ? rawU : ` ${rawU}`;
    }
  }
  return `${p}${formatNum(v)}${u}`;
}

function handleSelect(item: ChartItem, index: number) {
  if (!props.eventId) return;
  emit('dispatch', props.eventId, { label: item.label, value: item.value, index });
}

const ariaLabel = computed(() => {
  const heading = props.title || '横向柱状图';
  if (!normalized.value.length) return `${heading}（暂无数据）`;
  const summary = normalized.value
    .slice(0, 5)
    .map((it) => `${it.label} ${formatWithUnit(it.value)}`)
    .join('，');
  return `${heading}：${summary}`;
});

useChartJs<'bar'>({
  canvasRef,
  watchDeps: [normalized, maxVal, () => props.selectedLabel, () => props.unit, () => props.prefix],
  buildConfig: (theme) => {
    if (normalized.value.length === 0) return null;
    const items = normalized.value;
    const bgColors = items.map((item) => {
      if (props.selectedLabel && props.selectedLabel === item.label) {
        return theme.accent;
      }
      if (item.value === peakValue.value && peakValue.value > 0) {
        return theme.accent;
      }
      return theme.isDark ? 'rgba(148, 163, 184, 0.34)' : 'rgba(15, 23, 42, 0.16)';
    });
    const hoverColors = items.map((item) => {
      if (
        (props.selectedLabel && props.selectedLabel === item.label) ||
        (item.value === peakValue.value && peakValue.value > 0)
      ) {
        return theme.accent;
      }
      return theme.isDark ? 'rgba(148, 163, 184, 0.52)' : 'rgba(15, 23, 42, 0.28)';
    });

    return {
      type: 'bar',
      data: {
        labels: items.map((it) => it.label),
        datasets: [
          {
            label: props.title || '数值',
            data: items.map((it) => it.value),
            backgroundColor: bgColors,
            hoverBackgroundColor: hoverColors,
            borderRadius: 6,
            borderSkipped: false,
            barPercentage: 0.68,
            categoryPercentage: 0.82,
            maxBarThickness: 22,
          },
        ],
      },
      options: {
        indexAxis: 'y',
        layout: {
          padding: { top: 6, right: 16, bottom: 4, left: 8 },
        },
        onClick: (_event, elements) => {
          if (!props.eventId || !elements?.length) return;
          const idx = elements[0].index;
          const hit = items[idx];
          if (hit) handleSelect(hit, idx);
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
              title: (tooltipItems) => {
                const idx = tooltipItems[0]?.dataIndex ?? 0;
                return items[idx]?.label || '';
              },
              label: (ctx) => {
                const val = Number(ctx.parsed.x ?? 0);
                return ` ${formatWithUnit(val)}`;
              },
            },
          },
        },
        scales: {
          x: {
            beginAtZero: true,
            suggestedMax: maxVal.value,
            border: { display: false },
            grid: {
              color: theme.gridLine,
            },
            ticks: {
              color: theme.subtle,
              font: { family: theme.fontFamily, size: 11 },
              maxTicksLimit: 5,
              callback: (val) => formatWithUnit(Number(val)),
            },
          },
          y: {
            border: { display: false },
            grid: { display: false },
            ticks: {
              color: theme.ink,
              font: { family: theme.fontFamily, size: 11.5, weight: 500 },
              callback: function (_val, index) {
                const raw = String(items[index]?.label ?? '').trim();
                const chartW =
                  (this as unknown as { chart?: { width?: number } })?.chart?.width ?? 560;
                const maxChars = chartW < 400 ? 8 : 13;
                const chars = Array.from(raw);
                return chars.length > maxChars ? `${chars.slice(0, maxChars - 1).join('')}…` : raw;
              },
            },
          },
        },
      },
    };
  },
});
</script>

<template>
  <section class="iui-chart-card iui-barchart" :data-iui-id="id" data-iui-component="BarChart">
    <header v-if="title || subtitle" class="iui-chart-head iui-barchart__head">
      <div class="iui-chart-titles">
        <h4 v-if="title" class="iui-chart-title iui-barchart__title">{{ title }}</h4>
        <p v-if="subtitle" class="iui-chart-sub">{{ subtitle }}</p>
      </div>
      <span v-if="normalized.length > 0" class="iui-barchart__count"
        >{{ normalized.length }} 项</span
      >
    </header>

    <template v-if="normalized.length > 0">
      <div :class="stageClass" role="img" :aria-label="ariaLabel">
        <canvas ref="canvasRef" class="iui-chart-canvas" />
      </div>

      <div class="iui-barchart__selector-list" role="group" :aria-label="title || '数据明细'">
        <button
          v-for="(item, idx) in normalized"
          :key="item.label + idx"
          type="button"
          class="iui-barchart__row"
          :class="{
            'is-interactive': Boolean(eventId),
            'is-selected': selectedLabel === item.label,
            'is-peak': item.value === peakValue && peakValue > 0,
          }"
          :data-bar-label="item.label"
          :aria-pressed="eventId ? selectedLabel === item.label : undefined"
          :disabled="!eventId"
          @click="handleSelect(item, idx)"
        >
          <span class="iui-barchart__label">
            <span class="iui-barchart__rank">{{ idx + 1 }}</span>
            <span class="iui-barchart__name">{{ item.label }}</span>
          </span>
          <span class="iui-barchart__val">{{ formatWithUnit(item.value) }}</span>
        </button>
      </div>
    </template>
    <div v-else class="iui-chart-empty">暂无对比数据</div>
  </section>
</template>
