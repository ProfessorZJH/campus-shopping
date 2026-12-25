<script setup lang="ts">
import { computed, ref } from 'vue';

interface DonutItem {
  label: string;
  value: number;
  color?: string;
}

const props = defineProps<{
  id?: string;
  title?: string;
  items?: DonutItem[];
  unit?: string;
  prefix?: string;
  centerLabel?: string;
}>();

const PALETTE = ['#10a37f', '#3b82f6', '#6366f1', '#f59e0b', '#0ea5a4', '#ec4899', '#64748b'];

const activeIdx = ref<number | null>(null);

const normalized = computed(() =>
  Array.isArray(props.items)
    ? props.items
        .map((it, idx) => ({
          label: String(it?.label ?? `项 ${idx + 1}`),
          value: Math.max(0, Number(it?.value ?? 0) || 0),
          color: it?.color || PALETTE[idx % PALETTE.length],
        }))
        .filter((it) => it.value > 0)
    : [],
);

const total = computed(() => normalized.value.reduce((acc, x) => acc + x.value, 0));

const r = 64;
const circ = 2 * Math.PI * r;

const slices = computed(() => {
  const sum = Math.max(1e-6, total.value);
  let offset = 0;
  return normalized.value.map((item) => {
    const frac = item.value / sum;
    const len = frac * circ;
    const gap = normalized.value.length > 1 ? 2.5 : 0;
    const dashLen = Math.max(1, len - gap);
    const slice = {
      ...item,
      pct: Math.round(frac * 100),
      dasharray: `${dashLen} ${circ}`,
      dashoffset: -offset,
    };
    offset += len;
    return slice;
  });
});

function fmtVal(v: number): string {
  const p = props.prefix || '';
  const u = props.unit ? ` ${props.unit}` : '';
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
</script>

<template>
  <section class="iui-chart-card" :data-iui-id="id" data-iui-component="DonutChart">
    <header v-if="title" class="iui-chart-head">
      <h4 class="iui-chart-title">{{ title }}</h4>
      <span class="iui-barchart__count">{{ slices.length }} 项构成</span>
    </header>

    <div v-if="slices.length > 0" class="iui-donut-layout">
      <div class="iui-donut-ring">
        <svg
          viewBox="0 0 164 164"
          class="iui-donut-svg"
          role="img"
          :aria-label="title || '占比环形图'"
        >
          <circle
            cx="82"
            cy="82"
            :r="r"
            fill="none"
            stroke="rgba(15,23,42,0.06)"
            stroke-width="18"
          />
          <circle
            v-for="(s, idx) in slices"
            :key="`${s.label}-${idx}`"
            cx="82"
            cy="82"
            :r="r"
            fill="none"
            :stroke="s.color"
            :stroke-width="activeIdx === idx ? 22 : 18"
            stroke-linecap="round"
            :stroke-dasharray="s.dasharray"
            :stroke-dashoffset="s.dashoffset"
            transform="rotate(-90 82 82)"
            class="iui-donut-slice"
            :class="{ 'is-dimmed': activeIdx !== null && activeIdx !== idx }"
            @mouseenter="activeIdx = idx"
            @mouseleave="activeIdx = null"
          />
        </svg>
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
          :class="{ 'is-active': activeIdx === idx }"
          @mouseenter="activeIdx = idx"
          @mouseleave="activeIdx = null"
        >
          <span class="iui-chart-leg-dot" :style="{ backgroundColor: s.color }"></span>
          <span class="iui-donut-leg-name">{{ s.label }}</span>
          <span class="iui-donut-leg-pct">{{ s.pct }}%</span>
          <strong class="iui-donut-leg-val">{{ fmtVal(s.value) }}</strong>
        </li>
      </ul>
    </div>
    <div v-else class="iui-chart-empty">暂无占比数据</div>
  </section>
</template>
