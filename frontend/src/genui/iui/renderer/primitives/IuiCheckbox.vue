<script setup lang="ts">
import { Check } from 'lucide-vue-next';
import type { SafePropValue } from '@iui/protocol/index.ts';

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
      <Check
        v-if="checked"
        :size="11"
        :stroke-width="2.4"
        class="iui-check-mark"
        aria-hidden="true"
      />
    </span>
    <span class="iui-check-copy">
      <span class="iui-check-label">{{ label }}</span>
      <span v-if="description" class="iui-check-desc">{{ description }}</span>
    </span>
  </button>
</template>
