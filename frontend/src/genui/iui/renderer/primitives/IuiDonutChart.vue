<script setup lang="ts">
import { computed, ref } from 'vue';
import type { SafePropValue } from '@iui/protocol/index.ts';
import { resolvePaletteSwatchClass, useChartJs } from '../useChartJs.ts';

interface DonutItem {
  label: string;
  value: number;
  color?: string;
}

const props = defineProps<{
  id?: string;
  title?: string;
  subtitle?: string;
  items?: DonutItem[];
  unit?: string;
  prefix?: string;
  centerLabel?: string;
  eventId?: string;
}>();

const emit = defineEmits<{
  (e: 'dispatch', eventId: string, payload?: SafePropValue): void;
}>();

const canvasRef = ref<HTMLCanvasElement | null>(null);
const activeIdx = ref<number | null>(null);

const normalized = computed(() =>
  Array.isArray(props.items)
    ? props.items
        .map((it, idx) => ({
          label: String(it?.label ?? `项 ${idx + 1}`),
          value: Math.max(0, Number(it?.value ?? 0) || 0),
          swatchClass: resolvePaletteSwatchClass(idx),
        }))
        .filter((it) => it.value > 0)
    : [],
);

const total = computed(() => normalized.value.reduce((acc, x) => acc + x.value, 0));

const slices = computed(() => {
  const sum = Math.max(1e-6, total.value);
  return normalized.value.map((item) => ({
    ...item,
    pct: Math.round((item.value / sum) * 100),
  }));
});

function fmtVal(v: number): string {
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
  const f = Number.isInteger(v)
    ? v.toLocaleString('en-US')
    : v.toLocaleString('en-US', { maximumFractionDigits: 2 });
  return `${p}${f}${u}`;
}

const centerDisplay = computed(() => {
  if (activeIdx.value !== null && slices.value[activeIdx.value]) {
    const s = slices.value[activeIdx.value];
    return { label: `${s.label} (${s.pct}%)`, value: fmtVal(s.value) };
  }
  return { label: props.centerLabel || '总计', value: fmtVal(total.value) };
});

function handleSelectSlice(idx: number) {
  if (!props.eventId) return;
  const s = slices.value[idx];
  if (!s) return;
  emit('dispatch', props.eventId, { label: s.label, value: s.value, index: idx });
}

const { chartRef } = useChartJs<'doughnut'>({
  canvasRef,
  watchDeps: [slices, () => props.unit, () => props.prefix],
  buildConfig: (theme) => {
    if (slices.value.length === 0) return null;
    const colors = slices.value.map((_, idx) => theme.palette[idx % theme.palette.length]);
    return {
      type: 'doughnut',
      data: {
        labels: slices.value.map((s) => s.label),
        datasets: [
          {
            data: slices.value.map((s) => s.value),
            backgroundColor: colors,
            hoverBackgroundColor: colors,
            borderWidth: 0,
            borderRadius: 5,
            spacing: 2,
            hoverOffset: 5,
          },
        ],
      },
      options: {
        cutout: '72%',
        layout: { padding: 4 },
        onHover: (_event, elements) => {
          activeIdx.value = elements && elements.length > 0 ? elements[0].index : null;
        },
        onClick: (_event, elements) => {
          if (!elements?.length) return;
          handleSelectSlice(elements[0].index);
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
                const s = slices.value[item.dataIndex];
                if (!s) return '';
                return ` ${fmtVal(s.value)} (${s.pct}%)`;
              },
            },
          },
        },
      },
    };
  },
});

function onLegendEnter(idx: number) {
  activeIdx.value = idx;
  const chart = chartRef.value;
  if (chart && typeof chart.setActiveElements === 'function') {
    chart.setActiveElements([{ datasetIndex: 0, index: idx }]);
    chart.update('none');
  }
}

function onLegendLeave() {
  activeIdx.value = null;
  const chart = chartRef.value;
  if (chart && typeof chart.setActiveElements === 'function') {
    chart.setActiveElements([]);
    chart.update('none');
  }
}
</script>

<template>
  <section class="iui-chart-card" :data-iui-id="id" data-iui-component="DonutChart">
    <header v-if="title || subtitle" class="iui-chart-head">
      <div class="iui-chart-titles">
        <h4 v-if="title" class="iui-chart-title">{{ title }}</h4>
        <p v-if="subtitle" class="iui-chart-sub">{{ subtitle }}</p>
      </div>
      <span v-if="slices.length > 0" class="iui-barchart__count">{{ slices.length }} 项构成</span>
    </header>

    <div v-if="slices.length > 0" class="iui-donut-layout">
      <div
        class="iui-donut-ring iui-chart-stage--donut"
        :class="{ 'is-interactive': Boolean(eventId) }"
        role="img"
        :aria-label="title || '占比环形图'"
      >
        <canvas ref="canvasRef" class="iui-chart-canvas" />
        <div class="iui-donut-center">
          <span class="iui-donut-center-label">{{ centerDisplay.label }}</span>
          <strong class="iui-donut-center-val">{{ centerDisplay.value }}</strong>
        </div>
      </div>

      <ul class="iui-donut-legend">
        <li
          v-for="(s, idx) in slices"
          :key="`leg-${s.label}-${idx}`"
          class="iui-donut-leg-row"
          :class="{ 'is-active': activeIdx === idx, 'is-interactive': Boolean(eventId) }"
          :tabindex="eventId ? 0 : undefined"
          :role="eventId ? 'button' : undefined"
          @mouseenter="onLegendEnter(idx)"
          @mouseleave="onLegendLeave"
          @click="handleSelectSlice(idx)"
          @keydown.enter.prevent="handleSelectSlice(idx)"
          @keydown.space.prevent="handleSelectSlice(idx)"
        >
          <span class="iui-chart-leg-dot" :class="s.swatchClass"></span>
          <span class="iui-donut-leg-name">{{ s.label }}</span>
          <span class="iui-donut-leg-pct">{{ s.pct }}%</span>
          <strong class="iui-donut-leg-val">{{ fmtVal(s.value) }}</strong>
        </li>
      </ul>
    </div>
    <div v-else class="iui-chart-empty">暂无占比数据</div>
  </section>
</template>
