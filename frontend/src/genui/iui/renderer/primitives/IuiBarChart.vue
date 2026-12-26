<script setup lang="ts">
import { computed } from 'vue';
import type { SafePropValue } from '@iui/protocol/index.ts';
import { resolvePaletteSwatchClass } from '../useChartJs.ts';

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
  return Math.max(1e-6, ...normalized.value.map((x) => Math.max(0, x.value)));
});

const minPositiveVal = computed(() => {
  const positives = normalized.value.map((x) => x.value).filter((v) => v > 0);
  return positives.length > 0 ? Math.min(...positives) : 0;
});

const isCostMetric = computed(() => {
  const p = (props.prefix || '').trim();
  const t = `${props.title || ''} ${props.unit || ''}`;
  return p.includes('¥') || /价|成本|元/.test(t);
});

const peakValue = computed(() =>
  normalized.value.length > 0 ? Math.max(...normalized.value.map((x) => x.value)) : 0,
);

const rows = computed(() =>
  normalized.value.map((item, idx) => {
    const pct = Math.max(
      4,
      Math.min(100, Math.round((Math.max(0, item.value) / maxVal.value) * 100)),
    );
    const isBest = isCostMetric.value
      ? minPositiveVal.value > 0 && item.value === minPositiveVal.value
      : peakValue.value > 0 && item.value === peakValue.value;
    return {
      ...item,
      idx,
      pct,
      isBest,
      swatchClass: resolvePaletteSwatchClass(idx),
    };
  }),
);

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
</script>

<template>
  <section class="iui-chart-card iui-barchart" :data-iui-id="id" data-iui-component="BarChart">
    <header v-if="title || subtitle" class="iui-chart-head iui-barchart__head">
      <div class="iui-chart-titles">
        <h4 v-if="title" class="iui-chart-title iui-barchart__title">{{ title }}</h4>
        <p v-if="subtitle" class="iui-chart-sub">{{ subtitle }}</p>
      </div>
      <span v-if="rows.length > 0" class="iui-barchart__count">{{ rows.length }} 项</span>
    </header>

    <div
      v-if="rows.length > 0"
      class="iui-dil-bars"
      role="group"
      :aria-label="title || '横向对比柱状图'"
    >
      <button
        v-for="row in rows"
        :key="`${row.label}-${row.idx}`"
        type="button"
        class="iui-dil-bar-row"
        :class="{
          'is-interactive': Boolean(eventId),
          'is-selected': selectedLabel === row.label,
          'is-best': row.isBest,
        }"
        :data-bar-label="row.label"
        :aria-pressed="eventId ? selectedLabel === row.label : undefined"
        :disabled="!eventId"
        @click="handleSelect(row, row.idx)"
      >
        <div class="iui-dil-bar-head">
          <span class="iui-dil-bar-name">{{ row.label }}</span>
          <span class="iui-dil-bar-val" :class="{ 'is-best': row.isBest }">
            {{ formatWithUnit(row.value) }}
          </span>
        </div>
        <div class="iui-dil-bar-track" aria-hidden="true">
          <div
            class="iui-dil-bar-fill"
            :class="row.swatchClass"
            :style="{ width: `${row.pct}%` }"
          />
        </div>
      </button>
    </div>
    <div v-else class="iui-chart-empty">暂无对比数据</div>
  </section>
</template>
