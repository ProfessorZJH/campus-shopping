<script setup lang="ts">
import type { SafePropValue } from '../../protocol/index.ts';

const props = withDefaults(
  defineProps<{
    id?: string;
    label?: string;
    description?: string;
    checked?: boolean;
    disabled?: boolean;
    eventId?: string;
  }>(),
  {
    label: '',
    checked: false,
    disabled: false,
  },
);

const emit = defineEmits<{
  (e: 'dispatch', eventId: string, payload?: SafePropValue): void;
}>();

function toggle() {
  if (props.disabled || !props.eventId) return;
  emit('dispatch', props.eventId, !props.checked);
}
</script>

<template>
  <button
    :id="id"
    type="button"
    role="checkbox"
    class="iui-check-row"
    :class="{ 'is-checked': checked, 'is-disabled': disabled }"
    :aria-checked="checked"
    :disabled="disabled"
    @click="toggle"
  >
    <span class="iui-check-ring" aria-hidden="true">
      <svg v-if="checked" viewBox="0 0 16 16" width="11" height="11" class="iui-check-mark">
        <path
          d="M3.5 8.2l3 3 6-6.2"
          fill="none"
          stroke="currentColor"
          stroke-width="2.1"
          stroke-linecap="round"
          stroke-linejoin="round"
        />
      </svg>
    </span>
    <span class="iui-check-copy">
      <span class="iui-check-label">{{ label }}</span>
      <span v-if="description" class="iui-check-desc">{{ description }}</span>
    </span>
  </button>
</template>
