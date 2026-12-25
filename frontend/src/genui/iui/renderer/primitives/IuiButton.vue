<script setup lang="ts">
import { computed } from 'vue';

const props = defineProps<{
  id?: string;
  label?: string;
  variant?: string;
  disabled?: boolean;
  size?: string;
  icon?: string;
  fullWidth?: boolean;
  eventId?: string;
}>();

const emit = defineEmits<{
  (e: 'dispatch', eventId: string, payload?: null): void;
}>();

const classes = computed(() => [
  'iui-btn',
  `iui-btn--${props.variant || 'secondary'}`,
  props.size === 'sm' ? 'iui-btn--sm' : '',
  props.fullWidth ? 'iui-btn--full' : '',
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
    <svg
      v-if="icon === 'play'"
      class="iui-btn__ico"
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
    >
      <polygon points="7 4 20 12 7 20 7 4" />
    </svg>
    <svg
      v-else-if="icon === 'pause'"
      class="iui-btn__ico"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      aria-hidden="true"
    >
      <line x1="9" x2="9" y1="6" y2="18" />
      <line x1="15" x2="15" y1="6" y2="18" />
    </svg>
    <svg
      v-else-if="icon === 'reset' || icon === 'refresh'"
      class="iui-btn__ico"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="1.9"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
      <path d="M3 3v5h5" />
    </svg>
    <svg
      v-else-if="icon === 'skip'"
      class="iui-btn__ico"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="1.9"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <polygon points="5 5 15 12 5 19 5 5" />
      <line x1="19" x2="19" y1="5" y2="19" />
    </svg>
    <svg
      v-else-if="icon === 'plus'"
      class="iui-btn__ico"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      aria-hidden="true"
    >
      <path d="M12 5v14M5 12h14" />
    </svg>
    <svg
      v-else-if="icon === 'minus'"
      class="iui-btn__ico"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      aria-hidden="true"
    >
      <path d="M5 12h14" />
    </svg>
    <svg
      v-else-if="icon === 'check'"
      class="iui-btn__ico"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2.1"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d="M20 6 9 17l-5-5" />
    </svg>
    <span>{{ label ?? 'Button' }}</span>
  </button>
</template>
