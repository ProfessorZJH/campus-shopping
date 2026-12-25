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
    class="iui-checkbox"
    :class="{ 'is-disabled': Boolean(disabled), 'is-checked': Boolean(checked) }"
    :data-iui-id="id"
    data-iui-component="Checkbox"
  >
    <input
      type="checkbox"
      class="iui-checkbox__native"
      :checked="Boolean(checked)"
      :disabled="Boolean(disabled)"
      :aria-label="label ?? id ?? 'Checkbox'"
      @change="onChange"
    />
    <span class="iui-checkbox__box" aria-hidden="true">
      <svg
        v-if="checked"
        class="iui-checkbox__check"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        stroke-width="2.2"
        stroke-linecap="round"
        stroke-linejoin="round"
      >
        <path d="M3.5 8.4 6.5 11.4 12.5 4.8" />
      </svg>
    </span>
    <span class="iui-checkbox__body">
      <span class="iui-checkbox__label">{{ label ?? '' }}</span>
      <span v-if="description" class="iui-checkbox__desc">{{ description }}</span>
    </span>
  </label>
</template>
