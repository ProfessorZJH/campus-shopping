<script setup lang="ts">
import { computed } from 'vue';
import type { SafePropValue } from '../../protocol/index.ts';

const props = withDefaults(
  defineProps<{
    id?: string;
    label?: string;
    min?: number;
    max?: number;
    step?: number;
    value?: number;
    unit?: string;
    disabled?: boolean;
    showValue?: boolean;
    inline?: boolean;
    eventId?: string;
  }>(),
  {
    min: 0,
    max: 100,
    step: 1,
    value: 0,
    unit: '',
    disabled: false,
    showValue: true,
    inline: false,
  },
);

const emit = defineEmits<{
  (e: 'dispatch', eventId: string, payload?: SafePropValue): void;
}>();

const currentVal = computed(() => {
  const n = Number(props.value);
  return Number.isFinite(n) ? n : props.min;
});

const fillPercent = computed(() => {
  const span = props.max - props.min;
  if (!Number.isFinite(span) || span <= 0) return 0;
  return Math.max(0, Math.min(100, ((currentVal.value - props.min) / span) * 100));
});

function onInput(ev: Event) {
  if (props.disabled || !props.eventId) return;
  const target = ev.target as HTMLInputElement;
  const next = Number(target.value);
  if (Number.isFinite(next)) {
    emit('dispatch', props.eventId, next);
  }
}
</script>

<template>
  <div :id="id" class="iui-slider" :class="{ 'is-inline': inline, 'is-disabled': disabled }">
    <div v-if="label || showValue" class="iui-slider-head">
      <span v-if="label" class="iui-control-label">{{ label }}</span>
      <span v-if="showValue" class="iui-slider-value">{{ currentVal }}{{ unit }}</span>
    </div>
    <div class="iui-slider-track-wrap">
      <div class="iui-slider-rail" aria-hidden="true">
        <div class="iui-slider-fill" :style="{ width: `${fillPercent}%` }" />
      </div>
      <input
        type="range"
        class="iui-slider-native"
        :min="min"
        :max="max"
        :step="step"
        :value="currentVal"
        :disabled="disabled"
        :aria-label="label || '滑杆调节'"
        @input="onInput"
      />
    </div>
  </div>
</template>
