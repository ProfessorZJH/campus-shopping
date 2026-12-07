<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';

export interface QuickPromptChip {
  label: string;
  icon: string;
  query: string;
}

const props = withDefaults(
  defineProps<{
    modelValue: string;
    prompts: QuickPromptChip[];
    thinking: boolean;
    openingConversation: boolean;
    proposalBusy: boolean;
    cancelRequested: boolean;
    canCancel: boolean;
    maxLength?: number;
  }>(),
  {
    maxLength: 500,
  },
);

const emit = defineEmits<{
  'update:modelValue': [value: string];
  submit: [question?: string];
  cancel: [];
}>();

const textareaRef = ref<HTMLTextAreaElement | null>(null);

const inputDisabled = computed(
  () => props.thinking || props.openingConversation || props.proposalBusy,
);

const sendDisabled = computed(
  () => props.openingConversation || props.proposalBusy || !props.modelValue.trim(),
);

const charCount = computed(() => props.modelValue.length);
const nearLimit = computed(() => charCount.value >= Math.floor(props.maxLength * 0.9));

function resizeInput() {
  const el = textareaRef.value;
  if (!el) return;
  el.style.height = 'auto';
  const nextHeight = Math.min(120, Math.max(40, el.scrollHeight));
  el.style.height = `${nextHeight}px`;
}

watch(
  () => props.modelValue,
  async () => {
    await nextTick();
    resizeInput();
  },
);

function onInput(event: Event) {
  const value = (event.target as HTMLTextAreaElement).value;
  emit('update:modelValue', value);
}

function onKeydown(event: KeyboardEvent) {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    if (!inputDisabled.value && props.modelValue.trim()) {
      emit('submit');
    }
  }
}
</script>

<template>
  <div class="guide-composer-zone">
    <div class="quick-prompts" aria-label="快捷提问">
      <button
        v-for="p in prompts"
        :key="p.label"
        type="button"
        :disabled="inputDisabled"
        @click="$emit('submit', p.query)"
      >
        <Icon :name="p.icon" :size="14" />{{ p.label }}
      </button>
    </div>

    <div class="chat-composer-placeholder" aria-hidden="true"></div>

    <form class="chat-composer" @submit.prevent="$emit('submit')">
      <span class="composer-spark-icon" aria-hidden="true">
        <Icon name="sparkles" :size="16" />
      </span>
      <textarea
        ref="textareaRef"
        rows="1"
        :value="modelValue"
        :disabled="inputDisabled"
        aria-label="输入问题"
        :maxlength="maxLength"
        placeholder="例如：预算20元推荐无糖饮料，或查一下我的订单进度…（Enter 发送，Shift+Enter 换行）"
        @input="onInput"
        @keydown="onKeydown"
      ></textarea>
      <span
        v-if="charCount > 0 || thinking"
        class="composer-char-count"
        :class="{ 'is-near-limit': nearLimit }"
        aria-live="polite"
      >
        {{ charCount }}/{{ maxLength }}
      </span>
      <button
        v-if="thinking"
        type="button"
        class="stream-cancel"
        :disabled="cancelRequested || !canCancel"
        @click="$emit('cancel')"
      >
        {{ cancelRequested ? '停止中…' : '停止' }}
      </button>
      <button
        v-else
        type="submit"
        class="wenwen-send-btn"
        :disabled="sendDisabled"
        aria-label="发送问题"
      >
        <Icon name="send" :size="16" />
      </button>
    </form>
  </div>
</template>
