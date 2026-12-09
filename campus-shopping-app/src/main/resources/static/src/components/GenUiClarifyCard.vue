<script setup lang="ts">
import { reactive } from 'vue';
import {
  buildClarifiedPrompt,
  CLARIFY_PREFERENCE_GROUPS,
  type ClarifyGroup,
} from '../services/guide-helpers';

defineProps<{
  disabled?: boolean;
}>();

const emit = defineEmits<{
  prompt: [query: string];
}>();

const selected = reactive<Partial<Record<ClarifyGroup['key'], string>>>({
  budget: '预算30元以内',
  scene: '泡面和无糖乌龙茶',
});

function toggleOption(key: ClarifyGroup['key'], value: string) {
  selected[key] = selected[key] === value ? undefined : value;
}

function submitSelection() {
  const query = buildClarifiedPrompt(selected);
  if (query) {
    emit('prompt', query);
  }
}
</script>

<template>
  <section class="genui-clarify-widget" aria-label="偏好快速选择器">
    <header class="genui-widget-head">
      <div class="genui-widget-title">
        <span class="genui-widget-badge">GenUI · 需求微调</span>
        <strong>勾选偏好，立刻生成校内现货方案</strong>
      </div>
    </header>

    <div class="genui-clarify-groups">
      <div v-for="group in CLARIFY_PREFERENCE_GROUPS" :key="group.key" class="genui-clarify-row">
        <span class="genui-clarify-label">{{ group.label }}</span>
        <div class="genui-clarify-options">
          <button
            v-for="opt in group.options"
            :key="opt.label"
            type="button"
            class="genui-clarify-chip"
            :class="{ 'is-selected': selected[group.key] === opt.value }"
            :aria-pressed="selected[group.key] === opt.value"
            :disabled="disabled"
            @click="toggleOption(group.key, opt.value)"
          >
            {{ opt.label }}
          </button>
        </div>
      </div>
    </div>

    <div class="genui-clarify-foot">
      <button
        type="button"
        class="genui-clarify-submit"
        :disabled="disabled"
        @click="submitSelection"
      >
        <Icon name="sparkles" :size="14" />
        <span>按所选条件生成现货方案</span>
      </button>
    </div>
  </section>
</template>
