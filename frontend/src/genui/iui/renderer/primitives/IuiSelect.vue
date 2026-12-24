<script setup lang="ts">
import { computed } from 'vue';

interface SelectOption {
  label: string;
  value: string;
}

const props = defineProps<{
  id?: string;
  label?: string;
  value?: string | number;
  options?: Array<SelectOption | string | number>;
  disabled?: boolean;
  placeholder?: string;
  eventId?: string;
}>();

const emit = defineEmits<{
  (e: 'dispatch', eventId: string, payload: string): void;
}>();

const normalizedOptions = computed<SelectOption[]>(() =>
  Array.isArray(props.options)
    ? props.options.map((o) =>
        typeof o === 'object' && o !== null
          ? { label: String(o.label ?? o.value ?? ''), value: String(o.value ?? o.label ?? '') }
          : { label: String(o), value: String(o) },
      )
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
    <div class="iui-select-box">
      <select
        class="iui-select"
        :value="value === undefined || value === null ? '' : String(value)"
        :disabled="Boolean(disabled)"
        :aria-label="label ?? id ?? 'Select'"
        @change="onChange"
      >
        <option v-if="placeholder" value="" disabled>{{ placeholder }}</option>
        <option v-for="opt in normalizedOptions" :key="opt.value" :value="opt.value">
          {{ opt.label }}
        </option>
      </select>
      <svg
        class="iui-select-caret"
        width="14"
        height="14"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <path d="m6 9 6 6 6-6" />
      </svg>
    </div>
  </div>
</template>
