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
    role="switch"
    class="iui-switch-row"
    :class="{ 'is-checked': checked, 'is-disabled': disabled }"
    :aria-checked="checked"
    :disabled="disabled"
    @click="toggle"
  >
    <span class="iui-switch-copy">
      <span class="iui-switch-label">{{ label }}</span>
      <span v-if="description" class="iui-switch-desc">{{ description }}</span>
    </span>
    <span class="iui-switch-track" aria-hidden="true">
      <span class="iui-switch-thumb" />
    </span>
  </button>
</template>
