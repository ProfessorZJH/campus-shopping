<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import type { SafePropValue } from '@iui/protocol/index.ts';

const THROTTLE_MS = 40;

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

const draggingVal = ref<number | null>(null);
let lastEmitAt = 0;
let lastEmittedVal: number | null = null;
let pendingVal: number | null = null;
let trailingTimer: ReturnType<typeof setTimeout> | null = null;

function clearTrailingTimer() {
  if (trailingTimer !== null) {
    clearTimeout(trailingTimer);
    trailingTimer = null;
  }
}

watch(
  () => props.value,
  () => {
    if (trailingTimer === null) {
      draggingVal.value = null;
    }
  },
);

const currentVal = computed(() => {
  if (draggingVal.value !== null && Number.isFinite(draggingVal.value)) {
    return draggingVal.value;
  }
  const n = Number(props.value);
  return Number.isFinite(n) ? n : props.min;
});

const fillPercent = computed(() => {
  const span = props.max - props.min;
  if (!Number.isFinite(span) || span <= 0) return 0;
  return Math.max(0, Math.min(100, ((currentVal.value - props.min) / span) * 100));
});

function emitValue(val: number) {
  if (props.disabled || !props.eventId || !Number.isFinite(val)) return;
  lastEmitAt = Date.now();
  lastEmittedVal = val;
  emit('dispatch', props.eventId, val);
}

function onInput(ev: Event) {
  if (props.disabled || !props.eventId) return;
  const target = ev.target as HTMLInputElement;
  const next = Number(target.value);
  if (!Number.isFinite(next)) return;

  draggingVal.value = next;
  const now = Date.now();
  const elapsed = now - lastEmitAt;

  if (elapsed >= THROTTLE_MS && trailingTimer === null) {
    pendingVal = null;
    emitValue(next);
    return;
  }

  pendingVal = next;
  if (trailingTimer === null) {
    const waitMs = Math.max(1, THROTTLE_MS - elapsed);
    trailingTimer = setTimeout(() => {
      trailingTimer = null;
      if (pendingVal !== null && !props.disabled && props.eventId) {
        const queued = pendingVal;
        pendingVal = null;
        if (queued !== lastEmittedVal) {
          emitValue(queued);
        }
      } else {
        pendingVal = null;
      }
    }, waitMs);
  }
}

function onChange(ev: Event) {
  clearTrailingTimer();
  draggingVal.value = null;
  if (props.disabled || !props.eventId) {
    pendingVal = null;
    return;
  }
  const target = ev.target as HTMLInputElement;
  const next = Number(target.value);
  const hadPending = pendingVal !== null;
  pendingVal = null;
  if (Number.isFinite(next) && (hadPending || next !== lastEmittedVal)) {
    emitValue(next);
  }
}

onBeforeUnmount(() => {
  clearTrailingTimer();
  pendingVal = null;
  draggingVal.value = null;
});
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
        @change="onChange"
      />
    </div>
  </div>
</template>
