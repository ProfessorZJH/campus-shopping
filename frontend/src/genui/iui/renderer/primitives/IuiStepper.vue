<script setup lang="ts">
import { computed } from 'vue';
import type { SafePropValue } from '../../protocol/index.ts';

const props = withDefaults(
  defineProps<{
    id?: string;
    value?: number;
    min?: number;
    max?: number;
    step?: number;
    disabled?: boolean;
    size?: 'sm' | 'md';
    label?: string;
    unit?: string;
    inline?: boolean;
    eventId?: string;
  }>(),
  {
    value: 0,
    min: 0,
    max: 99,
    step: 1,
    disabled: false,
    size: 'md',
    inline: false,
  },
);

const emit = defineEmits<{
  (e: 'dispatch', eventId: string, payload?: SafePropValue): void;
}>();

const current = computed(() => {
  const n = Number(props.value);
  return Number.isFinite(n) ? n : props.min;
});

function update(delta: number) {
  if (props.disabled || !props.eventId) return;
  const next = Math.max(props.min, Math.min(props.max, Number((current.value + delta).toFixed(4))));
  if (next === current.value) return;
  emit('dispatch', props.eventId, next);
}
</script>

<template>
  <span
    :id="id"
    class="iui-stepper"
    :class="[`iui-stepper-${size}`, { 'is-inline': inline, 'is-disabled': disabled }]"
  >
    <span v-if="label" class="iui-stepper-label">{{ label }}</span>
    <span class="iui-stepper-control">
      <button
        type="button"
        class="iui-stepper-btn"
        aria-label="减少"
        :disabled="disabled || current <= min"
        @click="update(-step)"
      >
        <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
          <path d="M3.5 8h9" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" />
        </svg>
      </button>
      <span class="iui-stepper-value"
        >{{ current }}<span v-if="unit" class="iui-stepper-unit">{{ unit }}</span></span
      >
      <button
        type="button"
        class="iui-stepper-btn"
        aria-label="增加"
        :disabled="disabled || current >= max"
        @click="update(step)"
      >
        <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
          <path
            d="M8 3.5v9M3.5 8h9"
            stroke="currentColor"
            stroke-width="1.75"
            stroke-linecap="round"
          />
        </svg>
      </button>
    </span>
  </span>
</template>
