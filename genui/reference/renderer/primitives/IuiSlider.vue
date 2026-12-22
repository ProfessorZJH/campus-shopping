<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue';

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
    eventId?: string;
  }>(),
  { showValue: true },
);

const emit = defineEmits<{
  (e: 'dispatch', eventId: string, payload: number): void;
}>();

const isDragging = ref(false);
const localValue = ref<number>(props.value ?? props.min ?? 0);
const pendingEchoes: number[] = [];

watch(
  () => props.value,
  (nextRaw) => {
    const nextNum = nextRaw ?? props.min ?? 0;
    if (nextNum === localValue.value) {
      const idx = pendingEchoes.indexOf(nextNum);
      if (idx !== -1) pendingEchoes.splice(0, idx + 1);
      return;
    }
    const idx = pendingEchoes.indexOf(nextNum);
    if (isDragging.value && idx !== -1) {
      pendingEchoes.splice(0, idx + 1);
      return;
    }
    pendingEchoes.length = 0;
    localValue.value = nextNum;
  },
);

function onPointerDown() {
  isDragging.value = true;
}

function onPointerUp() {
  isDragging.value = false;
}

function onInput(ev: Event) {
  if (props.disabled || !props.eventId) return;
  const target = ev.target as HTMLInputElement;
  const num = Number(target.value);
  if (Number.isFinite(num)) {
    localValue.value = num;
    pendingEchoes.push(num);
    if (pendingEchoes.length > 32) pendingEchoes.shift();
    // Emit immediately (zero buffering) to honor P0-01 discrete-event causal ordering.
    emit('dispatch', props.eventId, num);
  }
}

onBeforeUnmount(() => {
  isDragging.value = false;
  pendingEchoes.length = 0;
});
</script>

<template>
  <div class="iui-slider" :data-iui-id="id" data-iui-component="Slider">
    <div class="iui-slider__header">
      <label class="iui-field-label">{{ label ?? 'Slider' }}</label>
      <span v-if="showValue !== false" class="iui-slider__val">
        {{ localValue }}{{ unit ? (unit === '%' ? '%' : ` ${unit}`) : '' }}
      </span>
    </div>
    <input
      type="range"
      class="iui-slider__input"
      :min="min ?? 0"
      :max="max ?? 100"
      :step="step ?? 1"
      :value="localValue"
      :disabled="Boolean(disabled)"
      :aria-label="label ?? id ?? 'Slider'"
      @pointerdown="onPointerDown"
      @pointerup="onPointerUp"
      @pointercancel="onPointerUp"
      @blur="onPointerUp"
      @input="onInput"
      @change="onInput"
    />
  </div>
</template>
