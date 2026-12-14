<script lang="ts">
import {
  CLARIFY_PREFERENCE_GROUPS,
  normalizeClarifyValueList,
  type ClarifySelectionMap,
} from '../../services/guide-helpers';

export interface NormalizedClarifyGroup {
  key: string;
  label: string;
  multiple?: boolean;
  options: Array<{ label: string; value: string }>;
}

export function normalizeClarifyGroups(rawGroups?: unknown): NormalizedClarifyGroup[] {
  if (Array.isArray(rawGroups)) {
    return rawGroups
      .filter((g) => g && typeof g === 'object' && Array.isArray((g as any).options))
      .map((g: any, idx: number) => ({
        key: String(g.key || `group-${idx}`),
        label: String(g.label || '偏好'),
        multiple: typeof g.multiple === 'boolean' ? g.multiple : undefined,
        options: g.options
          .map((o: any) => ({
            label: String(o?.label || o || '').trim(),
            value: String(o?.value || o?.label || o || '').trim(),
          }))
          .filter((o: { label: string; value: string }) => Boolean(o.label && o.value)),
      }))
      .filter((g) => g.options.length > 0);
  }
  return CLARIFY_PREFERENCE_GROUPS;
}

export function countSelectedClarifyOptions(
  groups: NormalizedClarifyGroup[],
  selected: ClarifySelectionMap,
): number {
  return groups.reduce((sum, g) => sum + normalizeClarifyValueList(selected[g.key]).length, 0);
}
</script>

<script setup lang="ts">
import { computed, reactive } from 'vue';
import {
  buildClarifiedPrompt,
  isClarifyOptionSelected,
  toggleClarifySelection,
  type ClarifyGroup,
} from '../../services/guide-helpers';
import type { GenUiBlock } from './types';

const props = defineProps<{
  block: GenUiBlock;
  disabled?: boolean;
}>();

const emit = defineEmits<{
  prompt: [query: string];
}>();

const blockProps = computed(() => props.block.props || {});
const hasExplicitGroups = computed(() => Array.isArray(blockProps.value.groups));
const groups = computed(() => normalizeClarifyGroups(blockProps.value.groups));

const selected = reactive<ClarifySelectionMap>({});

const selectedCount = computed(() => countSelectedClarifyOptions(groups.value, selected));
const isSingleGroup = computed(() => groups.value.length === 1);

function isGroupMulti(group: NormalizedClarifyGroup): boolean {
  if (isSingleGroup.value) return false;
  if (typeof group.multiple === 'boolean') return group.multiple;
  return group.key !== 'budget';
}

function isOptionSelected(key: string, value: string): boolean {
  return isClarifyOptionSelected(selected[key], value);
}

function toggleOption(group: NormalizedClarifyGroup, value: string) {
  if (props.disabled) return;
  const next = toggleClarifySelection(selected, group.key, value, isGroupMulti(group));
  selected[group.key] = next[group.key];
  if (isSingleGroup.value && selected[group.key]) {
    submitSelection();
  }
}

function submitSelection() {
  if (selectedCount.value === 0) return;
  if (!hasExplicitGroups.value) {
    const query = buildClarifiedPrompt(
      selected as Partial<Record<ClarifyGroup['key'], string | string[]>>,
    );
    if (query) emit('prompt', query);
    return;
  }
  const picked = groups.value.flatMap((g) => normalizeClarifyValueList(selected[g.key]));
  if (picked.length > 0) {
    emit('prompt', `帮我按以下条件推荐校内现货：${picked.join('，')}`);
  }
}
</script>

<template>
  <section v-if="groups.length > 0" class="genui-clarify-widget" aria-label="偏好快速选择器">
    <header class="genui-widget-head">
      <div class="genui-widget-title">
        <span class="genui-widget-badge">快速偏好</span>
        <strong>{{
          blockProps.title || (isSingleGroup ? '点选即刻推荐' : '勾选偏好，生成校内现货方案')
        }}</strong>
      </div>
    </header>

    <div class="genui-clarify-groups">
      <div v-for="group in groups" :key="group.key" class="genui-clarify-row">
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
            @click="toggleOption(group, opt.value)"
          >
            {{ opt.label }}
          </button>
        </div>
      </div>
    </div>

    <div v-if="!isSingleGroup" class="genui-clarify-foot">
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
