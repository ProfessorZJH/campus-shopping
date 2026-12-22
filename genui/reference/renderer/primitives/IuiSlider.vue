<script setup lang="ts">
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

function onInput(ev: Event) {
  if (props.disabled || !props.eventId) return;
  const target = ev.target as HTMLInputElement;
  const num = Number(target.value);
  if (Number.isFinite(num)) {
    emit('dispatch', props.eventId, num);
  }
}
</script>

<template>
  <div class="iui-slider" :data-iui-id="id" data-iui-component="Slider">
    <div class="iui-slider__header">
      <label class="iui-field-label">{{ label ?? 'Slider' }}</label>
      <span v-if="showValue !== false" class="iui-slider__val">
        {{ value ?? min ?? 0 }}{{ unit ? (unit === '%' ? '%' : ` ${unit}`) : '' }}
      </span>
    </div>
    <input
      type="range"
      class="iui-slider__input"
      :min="min ?? 0"
      :max="max ?? 100"
      :step="step ?? 1"
      :value="value ?? min ?? 0"
      :disabled="Boolean(disabled)"
      :aria-label="label ?? id ?? 'Slider'"
      @input="onInput"
      @change="onInput"
    />
  </div>
</template>
