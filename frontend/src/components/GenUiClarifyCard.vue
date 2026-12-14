<script setup lang="ts">
import { computed, reactive } from 'vue';
import {
  buildClarifiedPrompt,
  CLARIFY_PREFERENCE_GROUPS,
  isClarifyOptionSelected,
  normalizeClarifyValueList,
  toggleClarifySelection,
  type ClarifyGroup,
  type ClarifySelectionMap,
} from '../services/guide-helpers';

defineProps<{
  disabled?: boolean;
}>();

const emit = defineEmits<{
  prompt: [query: string];
}>();

const selected = reactive<ClarifySelectionMap>({});

const selectedCount = computed(() =>
  CLARIFY_PREFERENCE_GROUPS.reduce(
    (sum, g) => sum + normalizeClarifyValueList(selected[g.key]).length,
    0,
  ),
);

function isOptionSelected(key: ClarifyGroup['key'], value: string): boolean {
  return isClarifyOptionSelected(selected[key], value);
}

function toggleOption(key: ClarifyGroup['key'], value: string) {
  const next = toggleClarifySelection(selected, key, value, key !== 'budget');
  selected[key] = next[key];
}

function submitSelection() {
  if (selectedCount.value === 0) return;
  const query = buildClarifiedPrompt(
    selected as Partial<Record<ClarifyGroup['key'], string | string[]>>,
  );
  if (query) {
    emit('prompt', query);
  }
}
</script>

<template>
  <section class="genui-clarify-widget" aria-label="偏好快速选择器">
    <header class="genui-widget-head">
      <div class="genui-widget-title">
        <span class="genui-widget-badge">快速筛选偏好</span>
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
            :class="{ 'is-selected': isOptionSelected(group.key, opt.value) }"
            :aria-pressed="isOptionSelected(group.key, opt.value)"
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
        :disabled="disabled || selectedCount === 0"
        :title="selectedCount === 0 ? '请先至少选择一项偏好' : '按所选偏好生成校内现货方案'"
        @click="submitSelection"
      >
        <Icon name="sparkles" :size="13" />
        <span>直接按此推荐</span>
      </button>
    </div>
  </section>
</template>
