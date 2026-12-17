<script setup lang="ts">
import { computed } from 'vue';
import { normalizeSkuSpecDraft, type SkuSpecAttributesDraft } from '../services/product-attributes';

const props = withDefaults(
  defineProps<{
    modelValue?: Partial<SkuSpecAttributesDraft> | null;
    disabled?: boolean;
    idPrefix?: string;
  }>(),
  {
    modelValue: null,
    disabled: false,
    idPrefix: 'sku-spec',
  },
);

const emit = defineEmits<{
  'update:modelValue': [value: SkuSpecAttributesDraft];
}>();

const current = computed<SkuSpecAttributesDraft>(() => normalizeSkuSpecDraft(props.modelValue));

function updateField(
  key: 'netVolumeMl' | 'netWeightG' | 'packCount' | 'color' | 'size',
  event: Event,
) {
  emit('update:modelValue', {
    ...current.value,
    [key]: (event.target as HTMLInputElement).value,
  });
}
</script>

<template>
  <div class="sku-spec-attrs-grid" aria-label="SKU 结构化规格参数">
    <div class="sku-spec-field">
      <label :for="idPrefix + '-vol'">净含量(ml)</label>
      <input
        :id="idPrefix + '-vol'"
        class="admin-input"
        type="number"
        min="1"
        max="1000000"
        step="1"
        inputmode="numeric"
        :value="current.netVolumeMl"
        :disabled="disabled"
        placeholder="如 500"
        @input="updateField('netVolumeMl', $event)"
      />
    </div>
    <div class="sku-spec-field">
      <label :for="idPrefix + '-wt'">净重(g)</label>
      <input
        :id="idPrefix + '-wt'"
        class="admin-input"
        type="number"
        min="1"
        max="1000000"
        step="1"
        inputmode="numeric"
        :value="current.netWeightG"
        :disabled="disabled"
        placeholder="如 109"
        @input="updateField('netWeightG', $event)"
      />
    </div>
    <div class="sku-spec-field">
      <label :for="idPrefix + '-pack'">件数</label>
      <input
        :id="idPrefix + '-pack'"
        class="admin-input"
        type="number"
        min="1"
        max="1000000"
        step="1"
        inputmode="numeric"
        :value="current.packCount"
        :disabled="disabled"
        placeholder="如 6"
        @input="updateField('packCount', $event)"
      />
    </div>
    <div class="sku-spec-field">
      <label :for="idPrefix + '-color'">颜色</label>
      <input
        :id="idPrefix + '-color'"
        class="admin-input"
        maxlength="32"
        :value="current.color"
        :disabled="disabled"
        placeholder="如 象牙白"
        @input="updateField('color', $event)"
      />
    </div>
    <div class="sku-spec-field">
      <label :for="idPrefix + '-size'">尺码/型号</label>
      <input
        :id="idPrefix + '-size'"
        class="admin-input"
        maxlength="32"
        :value="current.size"
        :disabled="disabled"
        placeholder="如 标准版"
        @input="updateField('size', $event)"
      />
    </div>
  </div>
</template>
