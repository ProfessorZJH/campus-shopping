<script setup lang="ts">
import { computed } from 'vue';
import type { SafePropValue } from '../../protocol/index.ts';

interface ChartItem {
  label: string;
  value: number;
}

const props = defineProps<{
  id?: string;
  title?: string;
  items?: ChartItem[];
  unit?: string;
  max?: number;
  selectedLabel?: string;
  eventId?: string;
}>();

const emit = defineEmits<{
  (e: 'dispatch', eventId: string, payload?: SafePropValue): void;
}>();

const normalized = computed<ChartItem[]>(() =>
  Array.isArray(props.items)
    ? props.items.map((x) => ({ label: String(x.label ?? ''), value: Number(x.value ?? 0) || 0 }))
    : [],
);

const maxVal = computed(() => {
  if (typeof props.max === 'number' && props.max > 0) return props.max;
  return Math.max(1, ...normalized.value.map((x) => x.value));
});

const peakValue = computed(() =>
  normalized.value.length > 0 ? Math.max(...normalized.value.map((x) => x.value)) : 0,
);

function formatNum(v: number): string {
  return Number.isInteger(v)
    ? v.toLocaleString('en-US')
    : v.toLocaleString('en-US', { maximumFractionDigits: 2 });
}

function handleSelect(item: ChartItem, index: number) {
  if (!props.eventId) return;
  emit('dispatch', props.eventId, { label: item.label, value: item.value, index });
}
</script>

<template>
  <div class="iui-barchart" :data-iui-id="id" data-iui-component="BarChart">
    <div v-if="title" class="iui-barchart__head">
      <div class="iui-barchart__title">{{ title }}</div>
      <span v-if="normalized.length > 0" class="iui-barchart__count"
        >{{ normalized.length }} 项</span
      >
    </div>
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
      :aria-pressed="selectedLabel === item.label"
      @click="handleSelect(item, idx)"
    >
      <div class="iui-barchart__meta">
        <span class="iui-barchart__label">
          <span class="iui-barchart__rank">{{ idx + 1 }}</span>
          <span>{{ item.label }}</span>
        </span>
        <span class="iui-barchart__val">
          {{ formatNum(item.value) }}{{ unit ? ` ${unit}` : '' }}
        </span>
      </div>
      <div class="iui-barchart__track">
        <div
          class="iui-barchart__bar"
          :style="{ width: `${Math.min(100, Math.max(2, (item.value / maxVal) * 100))}%` }"
        />
      </div>
    </button>
  </div>
</template>
