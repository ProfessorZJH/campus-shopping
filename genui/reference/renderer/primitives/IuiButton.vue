<script setup lang="ts">
import { computed } from 'vue';

const props = defineProps<{
  id?: string;
  label?: string;
  variant?: string;
  disabled?: boolean;
  size?: string;
  eventId?: string;
}>();

const emit = defineEmits<{
  (e: 'dispatch', eventId: string, payload?: null): void;
}>();

const classes = computed(() => [
  'iui-btn',
  `iui-btn--${props.variant || 'secondary'}`,
  props.size === 'sm' ? 'iui-btn--sm' : '',
]);

function handleClick() {
  if (props.disabled || !props.eventId) return;
  emit('dispatch', props.eventId, null);
}
</script>

<template>
  <button
    type="button"
    :class="classes"
    :disabled="Boolean(disabled)"
    :data-iui-id="id"
    data-iui-component="Button"
    @click="handleClick"
  >
    {{ label ?? 'Button' }}
  </button>
</template>
