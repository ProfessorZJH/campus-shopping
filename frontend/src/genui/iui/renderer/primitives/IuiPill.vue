<script setup lang="ts">
import type { SafePropValue } from '../../protocol/index.ts';

const props = withDefaults(
  defineProps<{
    id?: string;
    label?: string;
    tone?: 'default' | 'accent' | 'success' | 'warning' | 'danger' | 'muted';
    active?: boolean;
    size?: 'sm' | 'md';
    disabled?: boolean;
    eventId?: string;
  }>(),
  {
    tone: 'default',
    active: false,
    size: 'sm',
    disabled: false,
  },
);

const emit = defineEmits<{
  (e: 'dispatch', eventId: string, payload?: SafePropValue): void;
}>();

function onClick() {
  if (props.disabled || !props.eventId) return;
  emit('dispatch', props.eventId, props.label ?? props.id ?? null);
}
</script>

<template>
  <button
    v-if="eventId"
    :id="id"
    type="button"
    class="iui-pill is-clickable"
    :class="[`iui-pill-${tone}`, `iui-pill-${size}`, { 'is-active': active }]"
    :disabled="disabled"
    :aria-pressed="active"
    @click="onClick"
  >
    {{ label }}
  </button>
  <span
    v-else
    :id="id"
    class="iui-pill"
    :class="[`iui-pill-${tone}`, `iui-pill-${size}`, { 'is-active': active }]"
  >
    {{ label }}
  </span>
</template>
