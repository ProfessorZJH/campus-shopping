<script setup lang="ts">
import { computed } from 'vue';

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
</script>

<template>
  <div class="iui-barchart" :data-iui-id="id" data-iui-component="BarChart">
    <div v-if="title" class="iui-barchart__title">{{ title }}</div>
    <div v-for="(item, idx) in normalized" :key="item.label + idx" class="iui-barchart__row">
      <div class="iui-barchart__meta">
        <span class="iui-barchart__label">{{ item.label }}</span>
        <span class="iui-barchart__val">{{ item.value }}{{ unit ? ` ${unit}` : '' }}</span>
      </div>
      <div class="iui-barchart__track">
        <div
          class="iui-barchart__bar"
          :style="{ width: `${Math.min(100, Math.max(0, (item.value / maxVal) * 100))}%` }"
        />
      </div>
    </div>
  </div>
</template>
