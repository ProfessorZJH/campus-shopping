<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue';

const props = defineProps<{
  id?: string;
  label?: string;
  type?: string;
  value?: string | number;
  placeholder?: string;
  error?: string;
  disabled?: boolean;
  min?: number;
  max?: number;
  step?: number;
  eventId?: string;
}>();

const emit = defineEmits<{
  (e: 'dispatch', eventId: string, payload: string): void;
}>();

const inputEl = ref<HTMLInputElement | null>(null);
const localDraft = ref<string>(String(props.value ?? ''));
const isComposing = ref(false);
const pendingEchoes: string[] = [];

function trimPendingEchoes(val: string) {
  const idx = pendingEchoes.indexOf(val);
  if (idx !== -1) {
    pendingEchoes.splice(0, idx + 1);
    return true;
  }
  return false;
}

watch(
  () => props.value,
  (nextRaw) => {
    const nextStr = String(nextRaw ?? '');
    // Never overwrite user's active Chinese IME composition session.
    if (isComposing.value) return;
    // If this matches our own current draft or an older in-flight echo while focused,
    // leave DOM value, caret position, and text selection completely untouched.
    if (nextStr === localDraft.value) {
      trimPendingEchoes(nextStr);
      return;
    }
    const isFocused = typeof document !== 'undefined' && document.activeElement === inputEl.value;
    if (isFocused && trimPendingEchoes(nextStr)) {
      return;
    }
    pendingEchoes.length = 0;
    localDraft.value = nextStr;
    if (inputEl.value && inputEl.value.value !== nextStr) {
      inputEl.value.value = nextStr;
    }
  },
);

function emitValue(val: string) {
  if (props.disabled || !props.eventId) return;
  pendingEchoes.push(val);
  if (pendingEchoes.length > 32) pendingEchoes.shift();
  emit('dispatch', props.eventId, val);
}

function onCompositionStart() {
  isComposing.value = true;
}

function onCompositionEnd(ev: CompositionEvent) {
  isComposing.value = false;
  const target = ev.target as HTMLInputElement;
  localDraft.value = target.value;
  emitValue(target.value);
}

function onInput(ev: Event) {
  const target = ev.target as HTMLInputElement;
  localDraft.value = target.value;
  if (isComposing.value) return;
  emitValue(target.value);
}

onBeforeUnmount(() => {
  isComposing.value = false;
  pendingEchoes.length = 0;
});
</script>

<template>
  <div class="iui-input-wrap" :data-iui-id="id" data-iui-component="Input">
    <label v-if="label" class="iui-field-label">{{ label }}</label>
    <input
      ref="inputEl"
      class="iui-input"
      :class="{ 'iui-input--err': Boolean(error) }"
      :type="type === 'number' ? 'number' : 'text'"
      :value="localDraft"
      :placeholder="placeholder ?? ''"
      :disabled="Boolean(disabled)"
      :min="min"
      :max="max"
      :step="step"
      :aria-label="label ?? id ?? 'Input'"
      @compositionstart="onCompositionStart"
      @compositionend="onCompositionEnd"
      @input="onInput"
    />
    <span v-if="error" class="iui-input__err">{{ error }}</span>
  </div>
</template>
