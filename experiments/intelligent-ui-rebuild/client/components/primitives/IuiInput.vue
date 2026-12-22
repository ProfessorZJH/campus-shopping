<script setup lang="ts">
const props = defineProps<{
  id?: string;
  label?: string;
  type?: string;
  value?: string | number;
  placeholder?: string;
  error?: string;
  disabled?: boolean;
  min?: number;
  max?: number;
  step?: number;
  eventId?: string;
}>();

const emit = defineEmits<{
  (e: 'dispatch', eventId: string, payload: string): void;
}>();

function onInput(ev: Event) {
  if (props.disabled || !props.eventId) return;
  const target = ev.target as HTMLInputElement;
  emit('dispatch', props.eventId, target.value);
}
</script>

<template>
  <div class="iui-input-wrap" :data-iui-id="id" data-iui-component="Input">
    <label v-if="label" class="iui-field-label">{{ label }}</label>
    <input
      class="iui-input"
      :class="{ 'iui-input--err': Boolean(error) }"
      :type="type === 'number' ? 'number' : 'text'"
      :value="value ?? ''"
      :placeholder="placeholder ?? ''"
      :disabled="Boolean(disabled)"
      :min="min"
      :max="max"
      :step="step"
      :aria-label="label ?? id ?? 'Input'"
      @input="onInput"
    />
    <span v-if="error" class="iui-input__err">{{ error }}</span>
  </div>
</template>
