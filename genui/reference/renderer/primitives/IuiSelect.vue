<script setup lang="ts">
import { computed } from 'vue';

interface SelectOption {
  label: string;
  value: string;
}

const props = defineProps<{
  id?: string;
  label?: string;
  value?: string;
  options?: SelectOption[];
  disabled?: boolean;
  placeholder?: string;
  eventId?: string;
}>();

const emit = defineEmits<{
  (e: 'dispatch', eventId: string, payload: string): void;
}>();

const normalizedOptions = computed<SelectOption[]>(() =>
  Array.isArray(props.options)
    ? props.options.map((o) => ({ label: String(o.label ?? o.value), value: String(o.value ?? '') }))
    : [],
);

function onChange(ev: Event) {
  if (props.disabled || !props.eventId) return;
  const target = ev.target as HTMLSelectElement;
  emit('dispatch', props.eventId, target.value);
}
</script>

<template>
  <div class="iui-select-wrap" :data-iui-id="id" data-iui-component="Select">
    <label v-if="label" class="iui-field-label">{{ label }}</label>
    <select
      class="iui-select"
      :value="value ?? ''"
      :disabled="Boolean(disabled)"
      :aria-label="label ?? id ?? 'Select'"
      @change="onChange"
    >
      <option v-if="placeholder" value="" disabled>{{ placeholder }}</option>
      <option v-for="opt in normalizedOptions" :key="opt.value" :value="opt.value">
        {{ opt.label }}
      </option>
    </select>
  </div>
</template>
