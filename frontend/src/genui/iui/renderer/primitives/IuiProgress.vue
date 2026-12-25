<script setup lang="ts">
import { computed } from 'vue';

const props = withDefaults(
  defineProps<{
    id?: string;
    label?: string;
    value?: number;
    max?: number;
    tone?: string;
    showPercent?: boolean;
  }>(),
  { showPercent: true },
);

const rawPct = computed(() => {
  const m = Number(props.max ?? 100);
  const v = Number(props.value ?? 0);
  if (!Number.isFinite(m) || m <= 0 || !Number.isFinite(v)) return 0;
  return Math.max(0, Math.round((v / m) * 100));
});

const isOver = computed(() => rawPct.value > 100);
const barWidthPct = computed(() => Math.min(100, rawPct.value));
const fillTone = computed(() => (isOver.value ? 'danger' : props.tone || 'default'));
</script>

<template>
  <div class="iui-progress" :data-iui-id="id" data-iui-component="Progress">
    <div v-if="label || showPercent !== false" class="iui-progress__head">
      <span class="iui-field-label">{{ label ?? '' }}</span>
      <span v-if="showPercent !== false" class="iui-progress__pct" :class="{ 'is-over': isOver }">
        {{ rawPct }}%<template v-if="isOver"> · 已超支</template>
      </span>
    </div>
    <div class="iui-progress__track">
      <div
        class="iui-progress__fill"
        :class="`iui-progress__fill--${fillTone}`"
        :style="{ width: `${barWidthPct}%` }"
      />
    </div>
  </div>
</template>
