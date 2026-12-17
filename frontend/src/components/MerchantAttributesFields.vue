<script setup lang="ts">
import { computed, ref } from 'vue';
import {
  CAFFEINE_OPTIONS,
  DIETARY_TAG_OPTIONS,
  FLAVOR_OPTIONS,
  normalizeProductAttributesDraft,
  normalizeProductTagsList,
  SCENARIO_OPTIONS,
  SUGAR_LEVEL_OPTIONS,
  TRAIT_OPTIONS,
  type ProductAttributesDraft,
} from '../services/product-attributes';

const props = withDefaults(
  defineProps<{
    modelValue?: Partial<ProductAttributesDraft> | null;
    disabled?: boolean;
    idPrefix?: string;
  }>(),
  {
    modelValue: null,
    disabled: false,
    idPrefix: 'prod-attr',
  },
);

const emit = defineEmits<{
  'update:modelValue': [value: ProductAttributesDraft];
}>();

const tagInput = ref('');

const current = computed<ProductAttributesDraft>(() =>
  normalizeProductAttributesDraft(props.modelValue),
);

function patch(partial: Partial<ProductAttributesDraft>) {
  emit('update:modelValue', {
    ...current.value,
    ...partial,
  });
}

function updateSelect(key: 'flavor' | 'sugarLevel' | 'caffeine', event: Event) {
  patch({ [key]: (event.target as HTMLSelectElement).value });
}

function updateBrand(event: Event) {
  patch({ brand: (event.target as HTMLInputElement).value.slice(0, 32) });
}

function toggleArrayValue(key: 'dietaryTags' | 'scenarios' | 'traits', code: string) {
  if (props.disabled) return;
  const existing = current.value[key];
  const next = existing.includes(code)
    ? existing.filter((item) => item !== code)
    : [...existing, code];
  patch({ [key]: next });
}

function commitTags() {
  if (props.disabled) return;
  const raw = tagInput.value.trim();
  if (!raw) return;
  const merged = normalizeProductTagsList([...current.value.tags, ...raw.split(/[,，、\s]+/)]);
  patch({ tags: merged });
  tagInput.value = '';
}

function removeTag(tag: string) {
  if (props.disabled) return;
  patch({ tags: current.value.tags.filter((t) => t !== tag) });
}
</script>

<template>
  <div class="attr-editor-section">
    <div class="attr-editor-head">
      <span class="field-label">商品结构化属性（选填）</span>
      <small class="attr-editor-hint">用于 AI 导购筛选与首页精准推荐</small>
    </div>

    <div class="attr-select-grid">
      <div class="attr-field">
        <label :for="idPrefix + '-brand'">品牌</label>
        <input
          :id="idPrefix + '-brand'"
          class="admin-input"
          maxlength="32"
          :value="current.brand"
          :disabled="disabled"
          placeholder="例如 三得利"
          @input="updateBrand"
        />
      </div>
      <div class="attr-field">
        <label :for="idPrefix + '-flavor'">口味风味</label>
        <select
          :id="idPrefix + '-flavor'"
          class="admin-input"
          :value="current.flavor"
          :disabled="disabled"
          @change="updateSelect('flavor', $event)"
        >
          <option value="">不限 / 未设置</option>
          <option v-for="opt in FLAVOR_OPTIONS" :key="opt.value" :value="opt.value">
            {{ opt.label }}
          </option>
        </select>
      </div>
      <div class="attr-field">
        <label :for="idPrefix + '-sugar'">含糖量</label>
        <select
          :id="idPrefix + '-sugar'"
          class="admin-input"
          :value="current.sugarLevel"
          :disabled="disabled"
          @change="updateSelect('sugarLevel', $event)"
        >
          <option value="">不限 / 未设置</option>
          <option v-for="opt in SUGAR_LEVEL_OPTIONS" :key="opt.value" :value="opt.value">
            {{ opt.label }}
          </option>
        </select>
      </div>
      <div class="attr-field">
        <label :for="idPrefix + '-caffeine'">咖啡因</label>
        <select
          :id="idPrefix + '-caffeine'"
          class="admin-input"
          :value="current.caffeine"
          :disabled="disabled"
          @change="updateSelect('caffeine', $event)"
        >
          <option value="">不限 / 未设置</option>
          <option v-for="opt in CAFFEINE_OPTIONS" :key="opt.value" :value="opt.value">
            {{ opt.label }}
          </option>
        </select>
      </div>
    </div>

    <div class="attr-chip-group">
      <span class="attr-group-title">饮食 / 忌口标签</span>
      <div class="attr-chip-list">
        <button
          v-for="opt in DIETARY_TAG_OPTIONS"
          :key="opt.value"
          type="button"
          class="attr-chip"
          :class="{ active: current.dietaryTags.includes(opt.value) }"
          :aria-pressed="current.dietaryTags.includes(opt.value)"
          :disabled="disabled"
          @click="toggleArrayValue('dietaryTags', opt.value)"
        >
          {{ opt.label }}
        </button>
      </div>
    </div>

    <div class="attr-chip-group">
      <span class="attr-group-title">适用校园场景</span>
      <div class="attr-chip-list">
        <button
          v-for="opt in SCENARIO_OPTIONS"
          :key="opt.value"
          type="button"
          class="attr-chip"
          :class="{ active: current.scenarios.includes(opt.value) }"
          :aria-pressed="current.scenarios.includes(opt.value)"
          :disabled="disabled"
          @click="toggleArrayValue('scenarios', opt.value)"
        >
          {{ opt.label }}
        </button>
      </div>
    </div>

    <div class="attr-chip-group">
      <span class="attr-group-title">商品卖点特点</span>
      <div class="attr-chip-list">
        <button
          v-for="opt in TRAIT_OPTIONS"
          :key="opt.value"
          type="button"
          class="attr-chip"
          :class="{ active: current.traits.includes(opt.value) }"
          :aria-pressed="current.traits.includes(opt.value)"
          :disabled="disabled"
          @click="toggleArrayValue('traits', opt.value)"
        >
          {{ opt.label }}
        </button>
      </div>
    </div>

    <div class="attr-chip-group">
      <label class="attr-group-title" :for="idPrefix + '-tags'">
        自定义短标签（最多 8 个，每个不超过 16 字）
      </label>
      <div class="attr-tag-input-row">
        <input
          :id="idPrefix + '-tags'"
          v-model="tagInput"
          class="admin-input"
          maxlength="32"
          :disabled="disabled || current.tags.length >= 8"
          placeholder="输入标签后回车或点添加，如 0糖乌龙"
          @keydown.enter.prevent="commitTags"
        />
        <button
          type="button"
          class="outline-button small"
          :disabled="disabled || !tagInput.trim() || current.tags.length >= 8"
          @click="commitTags"
        >
          添加标签
        </button>
      </div>
      <div v-if="current.tags.length" class="attr-chip-list">
        <button
          v-for="tag in current.tags"
          :key="tag"
          type="button"
          class="attr-chip is-custom-tag active"
          :disabled="disabled"
          :title="'移除标签 ' + tag"
          @click="removeTag(tag)"
        >
          <span>{{ tag }}</span>
          <span aria-hidden="true">×</span>
        </button>
      </div>
    </div>
  </div>
</template>
