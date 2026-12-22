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
  <label class="iui-checkbox" :class="{ 'is-disabled': Boolean(disabled) }" :data-iui-id="id" data-iui-component="Checkbox">
    <input
      type="checkbox"
      :checked="Boolean(checked)"
      :disabled="Boolean(disabled)"
      :aria-label="label ?? id ?? 'Checkbox'"
      @change="onChange"
    />
    <span class="iui-checkbox__body">
      <span class="iui-checkbox__label">{{ label ?? '' }}</span>
      <span v-if="description" class="iui-checkbox__desc">{{ description }}</span>
    </span>
  </label>
</template>
