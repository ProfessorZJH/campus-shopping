<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import type {
  AiCapability,
  AiProviderModelResponseDTO,
  AiProviderPresetResponseDTO,
  AiProviderResponseDTO,
} from '../services/ai-provider-api';
import {
  formatCapabilityShortLabel,
  formatModelCapabilityTag,
  getSuggestedModelsForCapability,
  inferModelCapabilitiesFromSlug,
  modelMatchesCapabilitySlot,
  resolvePrimaryCapabilityForModel,
} from '../services/ai-provider-helpers';

export interface ComboboxModelSelectPayload {
  modelId: string;
  capabilities: string[];
  suggestedDimensions: number | null;
  probeCapability: AiCapability;
}

interface ComboboxOptionItem {
  modelId: string;
  capabilities: string[];
  suggestedDimensions: number | null;
  group: 'matched' | 'other' | 'preset';
}

const props = withDefaults(
  defineProps<{
    modelValue: string;
    capability?: AiCapability;
    provider?: AiProviderResponseDTO | null;
    draftModels?: readonly AiProviderModelResponseDTO[];
    preset?: AiProviderPresetResponseDTO | null;
    placeholder?: string;
    disabled?: boolean;
    compact?: boolean;
    discovering?: boolean;
    showDiscoverAction?: boolean;
    ariaLabel?: string;
  }>(),
  {
    capability: 'CHAT_MAIN',
    provider: null,
    draftModels: () => [],
    preset: null,
    placeholder: '搜索或输入模型名称…',
    disabled: false,
    compact: false,
    discovering: false,
    showDiscoverAction: true,
    ariaLabel: '选择或输入模型名称',
  },
);

const emit = defineEmits<{
  (e: 'update:modelValue', value: string): void;
  (e: 'select-model', payload: ComboboxModelSelectPayload): void;
  (e: 'discover-click'): void;
  (e: 'enter-submit'): void;
}>();

const rootEl = ref<HTMLElement | null>(null);
const isOpen = ref(false);
const filterText = ref('');

const catalogSource = computed<AiProviderModelResponseDTO[]>(() => {
  const fromDraft = Array.isArray(props.draftModels) ? props.draftModels : [];
  if (fromDraft.length > 0) {
    return fromDraft.filter((m) => m.enabled !== false && Boolean(m.modelId));
  }
  const fromProvider = Array.isArray(props.provider?.models) ? props.provider.models : [];
  return fromProvider.filter((m) => m.enabled !== false && Boolean(m.modelId));
});

const normalizedQuery = computed(() => filterText.value.trim().toLowerCase());

function matchesQuery(modelId: string, displayName = ''): boolean {
  const q = normalizedQuery.value;
  if (!q) return true;
  return modelId.toLowerCase().includes(q) || displayName.toLowerCase().includes(q);
}

const matchedGroup = computed<ComboboxOptionItem[]>(() => {
  const out: ComboboxOptionItem[] = [];
  for (const m of catalogSource.value) {
    if (!modelMatchesCapabilitySlot(m, props.capability)) continue;
    if (!matchesQuery(m.modelId, m.displayName)) continue;
    const inf = inferModelCapabilitiesFromSlug(m.modelId);
    out.push({
      modelId: m.modelId,
      capabilities: m.capabilities?.length ? m.capabilities : inf.capabilities,
      suggestedDimensions: m.suggestedDimensions ?? inf.suggestedDimensions,
      group: 'matched',
    });
  }
  if (props.capability === 'CHAT_FAST') {
    out.sort((a, b) => {
      const aFast = a.capabilities.includes('CHAT_FAST') ? 0 : 1;
      const bFast = b.capabilities.includes('CHAT_FAST') ? 0 : 1;
      return aFast - bFast;
    });
  }
  return out;
});

const otherEnabledGroup = computed<ComboboxOptionItem[]>(() => {
  const matchedIds = new Set(matchedGroup.value.map((m) => m.modelId));
  const out: ComboboxOptionItem[] = [];
  for (const m of catalogSource.value) {
    if (matchedIds.has(m.modelId)) continue;
    if (modelMatchesCapabilitySlot(m, props.capability)) continue;
    if (!matchesQuery(m.modelId, m.displayName)) continue;
    const inf = inferModelCapabilitiesFromSlug(m.modelId);
    out.push({
      modelId: m.modelId,
      capabilities: m.capabilities?.length ? m.capabilities : inf.capabilities,
      suggestedDimensions: m.suggestedDimensions ?? inf.suggestedDimensions,
      group: 'other',
    });
  }
  return out;
});

const presetGroup = computed<ComboboxOptionItem[]>(() => {
  if (catalogSource.value.length > 0 || !props.preset) return [];
  const primary = getSuggestedModelsForCapability(props.preset, props.capability);
  const allFallback = [
    ...primary,
    ...(props.preset.suggestedChatModels || []),
    ...(props.preset.suggestedEmbeddingModels || []),
    ...(props.preset.suggestedVisionModels || []),
    ...(props.preset.suggestedRerankerModels || []),
  ];
  const unique = [...new Set(allFallback.map((s) => String(s || '').trim()).filter(Boolean))];
  return unique
    .filter((slug) => matchesQuery(slug))
    .map((slug) => {
      const inf = inferModelCapabilitiesFromSlug(slug);
      return {
        modelId: slug,
        capabilities: inf.capabilities,
        suggestedDimensions: inf.suggestedDimensions,
        group: 'preset' as const,
      };
    });
});

const exactMatchExists = computed(() => {
  const current = String(props.modelValue || '')
    .trim()
    .toLowerCase();
  if (!current) return true;
  const all = [...matchedGroup.value, ...otherEnabledGroup.value, ...presetGroup.value];
  return all.some((item) => item.modelId.toLowerCase() === current);
});

const customFreeTextValue = computed(() => {
  const trimmed = String(props.modelValue || '').trim();
  if (!trimmed || exactMatchExists.value) return '';
  return trimmed;
});

function openDropdown() {
  if (props.disabled) return;
  filterText.value = '';
  isOpen.value = true;
}

function onInput(event: Event) {
  const val = (event.target as HTMLInputElement).value;
  filterText.value = val;
  isOpen.value = true;
  emit('update:modelValue', val);
}

function selectOption(item: {
  modelId: string;
  capabilities?: string[];
  suggestedDimensions?: number | null;
}) {
  const cleanId = String(item.modelId || '').trim();
  if (!cleanId) return;
  const inf = inferModelCapabilitiesFromSlug(cleanId);
  const capabilities =
    Array.isArray(item.capabilities) && item.capabilities.length
      ? [...item.capabilities]
      : [...inf.capabilities];
  const suggestedDimensions =
    item.suggestedDimensions !== undefined ? item.suggestedDimensions : inf.suggestedDimensions;
  const probeCapability = resolvePrimaryCapabilityForModel({
    modelId: cleanId,
    capabilities,
  });

  emit('update:modelValue', cleanId);
  emit('select-model', {
    modelId: cleanId,
    capabilities,
    suggestedDimensions: suggestedDimensions ?? null,
    probeCapability,
  });
  filterText.value = '';
  isOpen.value = false;
}

function selectFreeText() {
  if (!customFreeTextValue.value) return;
  selectOption({ modelId: customFreeTextValue.value });
}

function onKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape') {
    isOpen.value = false;
    return;
  }
  if (event.key === 'Enter') {
    if (isOpen.value) {
      if (customFreeTextValue.value) {
        event.preventDefault();
        selectFreeText();
        return;
      }
      const first =
        matchedGroup.value[0] || presetGroup.value[0] || otherEnabledGroup.value[0] || null;
      if (first && filterText.value.trim()) {
        event.preventDefault();
        selectOption(first);
        return;
      }
      isOpen.value = false;
    }
    emit('enter-submit');
  }
}

function onDiscoverMouseDown() {
  emit('discover-click');
}

function handleDocumentPointerDown(event: MouseEvent) {
  if (!isOpen.value) return;
  const el = rootEl.value;
  if (el && !el.contains(event.target as Node)) {
    isOpen.value = false;
  }
}

onMounted(() => {
  if (typeof document !== 'undefined') {
    document.addEventListener('mousedown', handleDocumentPointerDown);
  }
});

onBeforeUnmount(() => {
  if (typeof document !== 'undefined') {
    document.removeEventListener('mousedown', handleDocumentPointerDown);
  }
});
</script>

<template>
  <div
    ref="rootEl"
    class="ai-model-combobox"
    :class="{ 'is-compact': compact, 'is-open': isOpen, 'is-disabled': disabled }"
  >
    <div class="ai-model-combobox-input-wrap">
      <input
        :value="modelValue"
        type="text"
        class="admin-input ai-provider-mono-input ai-model-combobox-input"
        maxlength="128"
        :placeholder="placeholder"
        :disabled="disabled"
        :aria-label="ariaLabel"
        :aria-expanded="isOpen"
        autocomplete="off"
        spellcheck="false"
        @focus="openDropdown"
        @click="openDropdown"
        @input="onInput"
        @keydown="onKeydown"
      />
      <button
        type="button"
        class="ai-model-combobox-toggle"
        tabindex="-1"
        aria-label="展开模型候选列表"
        :disabled="disabled"
        @mousedown.prevent="isOpen ? (isOpen = false) : openDropdown()"
      >
        <Icon :name="isOpen ? 'chevronUp' : 'chevronDown'" :size="13" />
      </button>
    </div>

    <div v-if="isOpen" class="ai-model-combobox-popover" role="listbox">
      <div class="ai-model-combobox-scroll">
        <!-- 自由输入直达项 -->
        <button
          v-if="customFreeTextValue"
          type="button"
          role="option"
          class="ai-model-combobox-option is-custom-entry"
          @mousedown.prevent="selectFreeText"
        >
          <span class="ai-combobox-custom-prefix">直接使用</span>
          <code>"{{ customFreeTextValue }}"</code>
        </button>

        <!-- Group 1: 该供应商已启用且匹配当前能力槽位的模型 -->
        <div v-if="matchedGroup.length" class="ai-model-combobox-group">
          <div class="ai-model-combobox-group-title">
            <span>匹配「{{ formatCapabilityShortLabel(capability) }}」· 已启用</span>
            <em>{{ matchedGroup.length }}</em>
          </div>
          <button
            v-for="item in matchedGroup"
            :key="'m-' + item.modelId"
            type="button"
            role="option"
            class="ai-model-combobox-option"
            :class="{ active: modelValue === item.modelId }"
            :aria-selected="modelValue === item.modelId"
            @mousedown.prevent="selectOption(item)"
          >
            <code class="ai-combobox-model-id">{{ item.modelId }}</code>
            <span class="ai-combobox-tags">
              <span
                v-for="cap in item.capabilities.slice(0, 2)"
                :key="cap"
                class="ai-model-cap-pill is-xs"
                :class="formatModelCapabilityTag(cap).toneClass"
              >
                {{ formatModelCapabilityTag(cap).label }}
              </span>
              <span v-if="item.suggestedDimensions" class="ai-model-dim-pill is-xs">
                {{ item.suggestedDimensions }}维
              </span>
            </span>
          </button>
        </div>

        <!-- Group 2: 该供应商其他已启用模型 -->
        <div v-if="otherEnabledGroup.length" class="ai-model-combobox-group">
          <div class="ai-model-combobox-group-title is-secondary">
            <span>其他已启用模型</span>
            <em>{{ otherEnabledGroup.length }}</em>
          </div>
          <button
            v-for="item in otherEnabledGroup"
            :key="'o-' + item.modelId"
            type="button"
            role="option"
            class="ai-model-combobox-option is-secondary"
            :class="{ active: modelValue === item.modelId }"
            :aria-selected="modelValue === item.modelId"
            @mousedown.prevent="selectOption(item)"
          >
            <code class="ai-combobox-model-id">{{ item.modelId }}</code>
            <span class="ai-combobox-tags">
              <span
                v-for="cap in item.capabilities.slice(0, 2)"
                :key="cap"
                class="ai-model-cap-pill is-xs"
                :class="formatModelCapabilityTag(cap).toneClass"
              >
                {{ formatModelCapabilityTag(cap).label }}
              </span>
            </span>
          </button>
        </div>

        <!-- Group 3: 预设推荐模型（尚未拉取目录时） -->
        <div v-if="presetGroup.length" class="ai-model-combobox-group">
          <div class="ai-model-combobox-group-title">
            <span>预设推荐模型（拉取目录可看完整列表）</span>
          </div>
          <button
            v-for="item in presetGroup"
            :key="'p-' + item.modelId"
            type="button"
            role="option"
            class="ai-model-combobox-option"
            :class="{ active: modelValue === item.modelId }"
            :aria-selected="modelValue === item.modelId"
            @mousedown.prevent="selectOption(item)"
          >
            <code class="ai-combobox-model-id">{{ item.modelId }}</code>
            <span class="ai-combobox-tags">
              <span
                v-for="cap in item.capabilities.slice(0, 2)"
                :key="cap"
                class="ai-model-cap-pill is-xs"
                :class="formatModelCapabilityTag(cap).toneClass"
              >
                {{ formatModelCapabilityTag(cap).label }}
              </span>
              <span v-if="item.suggestedDimensions" class="ai-model-dim-pill is-xs">
                {{ item.suggestedDimensions }}维
              </span>
            </span>
          </button>
        </div>

        <div
          v-if="
            !customFreeTextValue &&
            !matchedGroup.length &&
            !otherEnabledGroup.length &&
            !presetGroup.length
          "
          class="ai-model-combobox-empty"
        >
          直接输入模型名称或点击下方拉取目录
        </div>
      </div>

      <div v-if="showDiscoverAction" class="ai-model-combobox-footer">
        <button
          type="button"
          class="ai-combobox-discover-btn"
          :disabled="discovering"
          @mousedown.prevent="onDiscoverMouseDown"
        >
          <Icon name="refresh" :size="12" />
          <span>{{ discovering ? '正在拉取上游模型…' : '拉取该供应商模型目录' }}</span>
        </button>
      </div>
    </div>
  </div>
</template>
