<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import {
  readImageFileAsDataUrl,
  validateComposerImageFile,
  type ComposerImageAttachment,
} from '../services/guide-helpers';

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
    placeholder?: string;
    attachedImage?: ComposerImageAttachment | null;
    imageRecognizing?: boolean;
    allowImageAttach?: boolean;
  }>(),
  {
    maxLength: 500,
    placeholder: '问问校内现货、预算搭单或取件进度…',
    attachedImage: null,
    imageRecognizing: false,
    allowImageAttach: true,
  },
);

const emit = defineEmits<{
  'update:modelValue': [value: string];
  submit: [question?: string];
  cancel: [];
  'attach-image': [attachment: ComposerImageAttachment];
  'remove-image': [];
  'attach-error': [message: string];
}>();

const textareaRef = ref<HTMLTextAreaElement | null>(null);
const fileInputRef = ref<HTMLInputElement | null>(null);
const isDragOver = ref(false);
let dragDepth = 0;

// ChatGPT Web 交互：生成期间保持输入框可自由编辑下一句，仅阻止回车/快捷发送，不阻塞打字
const textareaDisabled = computed(() => props.openingConversation || props.proposalBusy);
const submitBlocked = computed(
  () =>
    props.thinking ||
    props.openingConversation ||
    props.proposalBusy ||
    Boolean(props.imageRecognizing),
);

const canSubmit = computed(() => Boolean(props.modelValue.trim() || props.attachedImage?.dataUrl));

const sendDisabled = computed(
  () =>
    props.openingConversation ||
    props.proposalBusy ||
    Boolean(props.imageRecognizing) ||
    !canSubmit.value,
);

const charCount = computed(() => props.modelValue.length);
const showCharCount = computed(() => charCount.value >= Math.floor(props.maxLength * 0.7));
const nearLimit = computed(() => charCount.value >= Math.floor(props.maxLength * 0.9));

function resizeInput() {
  const el = textareaRef.value;
  if (!el) return;
  el.style.height = 'auto';
  const nextHeight = Math.min(140, Math.max(28, el.scrollHeight));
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
  if (event.isComposing || event.keyCode === 229) return;
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    if (!submitBlocked.value && canSubmit.value) {
      emit('submit');
    }
  }
}

async function handleImageFile(file: File | null | undefined) {
  if (!props.allowImageAttach || !file) return;
  const check = validateComposerImageFile(file);
  if (!check.valid) {
    emit('attach-error', check.error);
    return;
  }
  try {
    const attachment = await readImageFileAsDataUrl(file);
    emit('attach-image', attachment);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : '图片读取失败，请重试';
    emit('attach-error', msg);
  }
}

function openFilePicker() {
  if (!props.allowImageAttach || textareaDisabled.value || props.imageRecognizing) return;
  fileInputRef.value?.click();
}

function onFileChange(event: Event) {
  const inputEl = event.target as HTMLInputElement | null;
  const file = inputEl?.files?.[0];
  if (file) {
    handleImageFile(file);
  }
  if (inputEl) inputEl.value = '';
}

function onPaste(event: ClipboardEvent) {
  if (!props.allowImageAttach || textareaDisabled.value || props.imageRecognizing) return;
  const items = event.clipboardData?.items;
  if (items && items.length > 0) {
    for (const item of items) {
      if (item.kind === 'file' && String(item.type || '').startsWith('image/')) {
        const file = item.getAsFile();
        if (file) {
          event.preventDefault();
          handleImageFile(file);
          return;
        }
      }
    }
  }
  const files = event.clipboardData?.files;
  if (files && files.length > 0) {
    for (const file of files) {
      if (String(file.type || '').startsWith('image/')) {
        event.preventDefault();
        handleImageFile(file);
        return;
      }
    }
  }
}

function onDragEnter(event: DragEvent) {
  if (!props.allowImageAttach || textareaDisabled.value || props.imageRecognizing) return;
  if (event.dataTransfer?.types?.includes('Files')) {
    dragDepth += 1;
    isDragOver.value = true;
  }
}

function onDragOver(event: DragEvent) {
  if (!props.allowImageAttach || textareaDisabled.value || props.imageRecognizing) return;
  if (event.dataTransfer) {
    event.dataTransfer.dropEffect = 'copy';
  }
  isDragOver.value = true;
}

function onDragLeave() {
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) {
    isDragOver.value = false;
  }
}

function onDrop(event: DragEvent) {
  dragDepth = 0;
  isDragOver.value = false;
  if (!props.allowImageAttach || textareaDisabled.value || props.imageRecognizing) return;
  const files = event.dataTransfer?.files;
  if (!files || files.length === 0) return;
  const file = files[0];
  if (file) {
    handleImageFile(file);
  }
}

function onFormSubmit() {
  if (!submitBlocked.value && canSubmit.value) {
    emit('submit');
  }
}

function focus() {
  textareaRef.value?.focus?.();
}

defineExpose({ focus });
</script>

<template>
  <div class="guide-composer-zone">
    <form
      class="chat-composer"
      :class="{ 'is-drag-over': isDragOver }"
      @submit.prevent="onFormSubmit"
      @dragenter.prevent="onDragEnter"
      @dragover.prevent="onDragOver"
      @dragleave="onDragLeave"
      @drop.prevent="onDrop"
    >
      <input
        ref="fileInputRef"
        type="file"
        class="composer-file-input"
        accept="image/jpeg,image/png,image/webp,image/gif"
        tabindex="-1"
        aria-hidden="true"
        @change="onFileChange"
      />

      <div
        v-if="attachedImage"
        class="composer-attach-bar"
        role="region"
        aria-label="已附加商品图片"
      >
        <div class="composer-attach-pill" :class="{ 'is-recognizing': imageRecognizing }">
          <img
            class="composer-attach-thumb"
            :src="attachedImage.dataUrl"
            :alt="attachedImage.filename || '已附加图片'"
          />
          <div class="composer-attach-meta">
            <span class="composer-attach-name">{{ attachedImage.filename || '商品图片' }}</span>
            <small class="composer-attach-sub">
              {{ imageRecognizing ? '正在识别图片商品…' : '发送后自动识图找同款现货' }}
            </small>
          </div>
          <button
            type="button"
            class="composer-attach-remove"
            :disabled="Boolean(imageRecognizing)"
            aria-label="移除图片附件"
            title="移除图片"
            @click="$emit('remove-image')"
          >
            <Icon name="x" :size="12" :stroke="2.2" />
          </button>
        </div>
      </div>

      <textarea
        ref="textareaRef"
        rows="1"
        :value="modelValue"
        :disabled="textareaDisabled"
        aria-label="输入问题"
        :maxlength="maxLength"
        :placeholder="
          isDragOver
            ? '松开鼠标即可附加商品图片…'
            : attachedImage
              ? '补充预算、口味或偏好，或直接发送识图找同款…'
              : placeholder
        "
        @input="onInput"
        @keydown="onKeydown"
        @paste="onPaste"
      ></textarea>

      <div class="composer-bottom-row">
        <div class="composer-toolbar-left guide-composer-toolbar-left">
          <button
            v-if="allowImageAttach"
            type="button"
            class="composer-attach-btn"
            :disabled="textareaDisabled || Boolean(imageRecognizing)"
            aria-label="上传商品图片"
            title="上传商品图片（支持 Ctrl+V 粘贴或拖拽）"
            @click="openFilePicker"
          >
            <Icon name="plus" :size="15" :stroke="2" />
          </button>
          <slot name="toolbar-left" />
        </div>

        <div class="composer-toolbar-right">
          <span
            v-if="showCharCount"
            class="composer-char-count"
            :class="{ 'is-near-limit': nearLimit }"
            aria-live="polite"
          >
            {{ charCount }}/{{ maxLength }}
          </span>
          <button
            v-if="thinking"
            type="button"
            class="stream-cancel composer-action-btn"
            :disabled="cancelRequested || !canCancel"
            :aria-label="cancelRequested ? '停止中' : '停止生成'"
            :title="cancelRequested ? '停止中…' : '停止生成'"
            @click="$emit('cancel')"
          >
            <Icon name="stop" :size="14" />
          </button>
          <button
            v-else
            type="submit"
            class="wenwen-send-btn composer-action-btn"
            :disabled="sendDisabled"
            :aria-label="imageRecognizing ? '正在识别图片商品' : '发送问题'"
            :title="imageRecognizing ? '正在识别图片商品…' : '发送问题'"
          >
            <Icon name="arrowUp" :size="16" :stroke="2.2" />
          </button>
        </div>
      </div>
    </form>

    <div v-if="prompts.length" class="quick-prompts" aria-label="快捷提问">
      <button
        v-for="p in prompts"
        :key="p.label"
        type="button"
        class="guide-suggestion-pill"
        :disabled="submitBlocked"
        @click="$emit('submit', p.query)"
      >
        <Icon :name="p.icon" :size="14" />
        <span>{{ p.label }}</span>
      </button>
    </div>
  </div>
</template>
