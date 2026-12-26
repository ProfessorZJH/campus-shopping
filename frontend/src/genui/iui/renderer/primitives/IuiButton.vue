<script setup lang="ts">
import { computed, type Component } from 'vue';
import {
  AlertTriangle,
  ArrowRight,
  Check,
  Info,
  Minus,
  Pause,
  Play,
  Plus,
  RotateCcw,
  Search,
  ShoppingCart,
  SkipForward,
  SlidersHorizontal,
  Sparkles,
} from 'lucide-vue-next';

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

const ICON_MAP: Record<string, Component> = {
  play: Play,
  pause: Pause,
  reset: RotateCcw,
  refresh: RotateCcw,
  skip: SkipForward,
  plus: Plus,
  minus: Minus,
  check: Check,
  cart: ShoppingCart,
  sparkles: Sparkles,
  search: Search,
  sliders: SlidersHorizontal,
  filter: SlidersHorizontal,
  info: Info,
  alert: AlertTriangle,
  warning: AlertTriangle,
  'arrow-right': ArrowRight,
};

const iconComponent = computed<Component | null>(() => {
  const key = String(props.icon || '')
    .trim()
    .toLowerCase();
  return key ? (ICON_MAP[key] ?? null) : null;
});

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
    <component
      :is="iconComponent"
      v-if="iconComponent"
      class="iui-btn__ico"
      :size="14"
      :stroke-width="2"
      aria-hidden="true"
    />
    <span>{{ label ?? 'Button' }}</span>
  </button>
</template>
