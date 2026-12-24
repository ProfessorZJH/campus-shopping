<script setup lang="ts">
const props = defineProps<{
  id?: string;
  label?: string;
  checked?: boolean;
  disabled?: boolean;
  description?: string;
  eventId?: string;
}>();

const emit = defineEmits<{
  (e: 'dispatch', eventId: string, payload: boolean): void;
}>();

function onChange(ev: Event) {
  if (props.disabled || !props.eventId) return;
  const target = ev.target as HTMLInputElement;
  emit('dispatch', props.eventId, target.checked);
}
</script>

<template>
  <label
    class="iui-switch"
    :class="{ 'is-on': Boolean(checked), 'is-disabled': Boolean(disabled) }"
    :data-iui-id="id"
    data-iui-component="Switch"
  >
    <input
      type="checkbox"
      class="iui-checkbox__native"
      :checked="Boolean(checked)"
      :disabled="Boolean(disabled)"
      :aria-label="label ?? id ?? 'Switch'"
      @change="onChange"
    />
    <span class="iui-switch__body">
      <span class="iui-switch__label">{{ label ?? '' }}</span>
      <span v-if="description" class="iui-switch__desc">{{ description }}</span>
    </span>
    <span class="iui-switch__track" aria-hidden="true">
      <span class="iui-switch__thumb"></span>
    </span>
  </label>
</template>
