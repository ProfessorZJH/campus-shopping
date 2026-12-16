<script setup lang="ts">
import { computed } from 'vue';
import MerchantAttributesFields from './MerchantAttributesFields.vue';
import MerchantSkuSpecFields from './MerchantSkuSpecFields.vue';
import ProductImage from './ProductImage.vue';
import ProductImageListField from './ProductImageListField.vue';
import {
  formatProductAttributeChips,
  formatSkuSpecSummary,
  type ProductAttributesDraft,
  type ProductAttributesPayload,
  type SkuSpecAttributesDraft,
} from '../services/product-attributes';
import { money, skuOf } from '../services/store.js';

export interface MerchantSku {
  skuId: string;
  specKey: string;
  priceCent: number;
  status: string;
  available?: number;
  specAttributes?: Record<string, unknown> | null;
}

export interface MerchantProduct {
  productId: string;
  merchantId: string;
  title: string;
  description?: string;
  categoryCode: string;
  imageUrl?: string;
  images?: { url: string }[];
  status: string;
  version: number;
  attributes?: ProductAttributesPayload | null;
  skus: MerchantSku[];
}

export interface MerchantProductInfoDraft {
  title: string;
  description: string;
  categoryCode: string;
  imageUrl: string;
  imageUrls: string[];
  attributes?: ProductAttributesDraft;
}

export interface MerchantSkuModalDraft {
  specKey: string;
  price: string;
  specAttributes?: SkuSpecAttributesDraft;
}

export interface StockSnapshot {
  skuId: string;
  onHand?: number;
  reserved?: number;
  available?: number;
}

interface CategoryItem {
  code: string;
  name: string;
  active?: boolean;
}

const props = defineProps<{
  selected: MerchantProduct | null;
  selectedSkuId: string;
  drawerTab: string;
  adjustment: number;
  info: MerchantProductInfoDraft;
  categories: CategoryItem[];
  stocks: StockSnapshot[];
  merchantId: string;
  preview: boolean;
  owned: boolean;
  canReplenish: boolean;
  saving: boolean;
  editImageUploading: boolean;
  editImageInvalid: boolean;
  modal: string;
  skuForm: MerchantSkuModalDraft;
  activePriceSku: MerchantSku | null;
  newPrice: string;
}>();

const emit = defineEmits<{
  'update:selectedSkuId': [skuId: string];
  'update:drawerTab': [tab: string];
  'update:adjustment': [amount: number];
  'update:info': [info: MerchantProductInfoDraft];
  'update:editImageUploading': [busy: boolean];
  'update:editImageInvalid': [invalid: boolean];
  'update:skuForm': [draft: MerchantSkuModalDraft];
  'update:newPrice': [price: string];
  replenish: [];
  'save-info': [];
  publish: [product: MerchantProduct];
  'change-sku-status': [sku: MerchantSku];
  'open-price': [sku: MerchantSku];
  'open-add-sku': [];
  'add-sku': [];
  'save-price': [];
  'close-modal': [];
}>();

const selectedSku = computed<MerchantSku | Record<string, never>>(() => {
  if (!props.selected) return {};
  return (
    props.selected.skus?.find((s) => s.skuId === props.selectedSkuId) || skuOf(props.selected) || {}
  );
});

const stock = computed<StockSnapshot | null>(
  () => props.stocks.find((s) => s.skuId === selectedSku.value?.skuId) || null,
);

const inventoryPercent = computed(() =>
  Math.min(
    100,
    (Number(stock.value?.available || 0) / Math.max(1, Number(stock.value?.onHand || 0))) * 100,
  ),
);

const FALLBACK_CATEGORY_LABELS: Record<string, string> = {
  food: '零食食品',
  drink: '饮品茶水',
  fruit: '生鲜水果',
  daily: '日用百货',
  digital: '数码配件',
  stationery: '学习文具',
  book: '教材图书',
  beauty: '美妆个护',
  sports: '运动户外',
  snack: '休闲零食',
};

function tableCategory(product: MerchantProduct): string {
  const code = String(product.categoryCode || '').trim();
  const matched = props.categories.find((c) => c.code === code);
  if (matched?.name) return matched.name;
  return FALLBACK_CATEGORY_LABELS[code.toLowerCase()] || code || '—';
}

function activeSkuCount(product: MerchantProduct | null): number {
  return (product?.skus || []).filter((s) => s.status === 'ACTIVE').length;
}

function skuStatusReason(product: MerchantProduct | null, sku: MerchantSku): string {
  return product?.status === 'PUBLISHED' && sku.status === 'ACTIVE' && activeSkuCount(product) <= 1
    ? '已上架商品须保留至少一个有效规格'
    : '';
}

function publishReason(product: MerchantProduct | null): string {
  return product?.status !== 'PUBLISHED' && !activeSkuCount(product)
    ? '请先启用至少一个规格再上架'
    : '';
}

function updateInfoField(key: 'title' | 'description' | 'categoryCode', event: Event) {
  emit('update:info', {
    ...props.info,
    [key]: (event.target as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement).value,
  });
}

function updateInfoImages(imageUrls: string[]) {
  emit('update:info', { ...props.info, imageUrls });
}

function updateInfoAttributes(attributes: ProductAttributesDraft) {
  emit('update:info', { ...props.info, attributes });
}

const selectedAttributeChips = computed(() =>
  formatProductAttributeChips(props.selected?.attributes),
);

function stepAdjustment(delta: number) {
  const next = Math.min(1000000, Math.max(1, Number(props.adjustment || 1) + delta));
  emit('update:adjustment', next);
}

function onAdjustmentInput(event: Event) {
  const parsed = Number((event.target as HTMLInputElement).value);
  emit('update:adjustment', Number.isFinite(parsed) ? parsed : 1);
}

function updateSkuModalField(key: 'specKey' | 'price', event: Event) {
  emit('update:skuForm', {
    ...props.skuForm,
    [key]: (event.target as HTMLInputElement).value,
  });
}

function updateSkuModalSpec(specAttributes: SkuSpecAttributesDraft) {
  emit('update:skuForm', {
    ...props.skuForm,
    specAttributes,
  });
}
</script>

<template>
  <aside v-if="selected" class="product-inspector">
    <div class="inspector-head">
      <span class="inspector-title">商品详情</span>
      <div class="inspector-head-actions">
        <button
          v-if="owned"
          type="button"
          class="inspector-quick-publish"
          :class="selected.status === 'PUBLISHED' ? 'is-unpublish' : 'is-publish'"
          :disabled="preview || saving || !!publishReason(selected)"
          :title="
            publishReason(selected) || (selected.status === 'PUBLISHED' ? '下架商品' : '上架商品')
          "
          @click="$emit('publish', selected)"
        >
          {{ selected.status === 'PUBLISHED' ? '下架商品' : '上架商品' }}
        </button>
      </div>
    </div>

    <div class="inspector-product">
      <ProductImage :src="selected.imageUrl" :alt="selected.title" />
      <div>
        <strong>{{ selected.title }}</strong>
        <span>{{ tableCategory(selected) }} · {{ selected.skus.length }} 个规格</span>
        <span
          class="status-tag compact"
          :class="selected.status === 'PUBLISHED' ? 'published' : 'unpublished'"
        >
          <i></i>{{ selected.status === 'PUBLISHED' ? '在售' : '未上架' }}
        </span>
      </div>
    </div>
    <div v-if="selectedAttributeChips.length" class="inspector-attr-summary">
      <span v-for="chip in selectedAttributeChips" :key="chip.key" class="inspector-attr-chip">
        {{ chip.label }}
      </span>
    </div>

    <div class="inspector-tabs">
      <button
        type="button"
        :class="{ active: drawerTab === 'stock' }"
        @click="$emit('update:drawerTab', 'stock')"
      >
        库存
      </button>
      <button
        type="button"
        :class="{ active: drawerTab === 'info' }"
        @click="$emit('update:drawerTab', 'info')"
      >
        基本信息
      </button>
      <button
        type="button"
        :class="{ active: drawerTab === 'sku' }"
        @click="$emit('update:drawerTab', 'sku')"
      >
        规格售价
      </button>
    </div>

    <div v-if="drawerTab === 'stock'" class="inspector-body">
      <label class="field-label" for="merchant-field-1">选择规格</label>
      <select
        id="merchant-field-1"
        :value="selectedSkuId"
        class="inspector-select"
        @change="$emit('update:selectedSkuId', ($event.target as HTMLSelectElement).value)"
      >
        <option v-for="s in selected.skus" :key="s.skuId" :value="s.skuId">{{ s.specKey }}</option>
      </select>
      <div class="stock-metrics">
        <div>
          <small>实物库存</small>
          <strong>{{ stock?.onHand ?? '—' }}</strong>
        </div>
        <div>
          <small>已预占</small>
          <strong>{{ stock?.reserved ?? '—' }}</strong>
        </div>
        <div>
          <small>可售库存</small>
          <strong class="mint-text">{{ stock?.available ?? selectedSku?.available ?? '—' }}</strong>
        </div>
      </div>
      <div class="stock-progress">
        <div class="stock-progress-top">
          <span>可售占比</span>
          <strong>{{ Math.round(inventoryPercent) }}%</strong>
        </div>
        <div class="track">
          <svg
            class="progress-bar-svg"
            viewBox="0 0 100 6"
            preserveAspectRatio="none"
            aria-hidden="true"
          >
            <rect x="0" y="0" width="100" height="6" rx="3" class="progress-track-bg" />
            <rect
              x="0"
              y="0"
              :width="Math.round(inventoryPercent)"
              height="6"
              rx="3"
              class="progress-track-fill"
            />
          </svg>
        </div>
      </div>
      <div v-if="stock && (stock.available ?? 0) < 20" class="stock-warning">
        <Icon name="alert" :size="17" />库存偏低，建议及时补货
      </div>
      <div class="inspector-divider"></div>
      <h3 class="field-heading">库存补货</h3>
      <label class="field-label" for="restock-n">增加数量</label>
      <div class="number-input">
        <button type="button" aria-label="减少补货数量" @click="stepAdjustment(-1)">
          <Icon name="minus" :size="17" />
        </button>
        <input
          id="restock-n"
          :value="adjustment"
          type="number"
          min="1"
          max="1000000"
          @input="onAdjustmentInput"
        />
        <button type="button" aria-label="增加补货数量" @click="stepAdjustment(1)">
          <Icon name="plus" :size="17" />
        </button>
      </div>
      <button
        type="button"
        class="teal-button inspector-submit"
        :disabled="preview || saving || !canReplenish || !selectedSku?.skuId"
        @click="$emit('replenish')"
      >
        确认补货
      </button>
    </div>

    <div v-else-if="drawerTab === 'info'" class="inspector-body">
      <label class="field-label" for="merchant-field-2">商品名称</label>
      <input
        id="merchant-field-2"
        class="admin-input"
        :value="info.title"
        :disabled="!owned"
        @input="updateInfoField('title', $event)"
      />
      <label class="field-label" for="merchant-field-3">商品分类</label>
      <select
        id="merchant-field-3"
        class="admin-input"
        :value="info.categoryCode"
        :disabled="!owned"
        @change="updateInfoField('categoryCode', $event)"
      >
        <option v-for="c in categories" :key="c.code" :value="c.code">{{ c.name }}</option>
      </select>
      <label class="field-label" for="merchant-field-4">商品描述</label>
      <textarea
        id="merchant-field-4"
        class="admin-input"
        rows="4"
        :value="info.description"
        :disabled="!owned"
        @input="updateInfoField('description', $event)"
      ></textarea>
      <MerchantAttributesFields
        :model-value="info.attributes"
        :disabled="!owned || saving"
        id-prefix="edit-attr"
        @update:model-value="updateInfoAttributes"
      />
      <label class="field-label">商品主图</label>
      <ProductImageListField
        :model-value="info.imageUrls"
        :merchant-id="merchantId"
        :context-key="selected.productId"
        :invalid="editImageInvalid"
        :demo="preview"
        :disabled="!owned || saving"
        @update:model-value="updateInfoImages"
        @busy="$emit('update:editImageUploading', $event)"
        @invalid="$emit('update:editImageInvalid', $event)"
      />
      <button
        type="button"
        class="teal-button inspector-submit"
        :disabled="preview || saving || editImageUploading || editImageInvalid || !owned"
        @click="$emit('save-info')"
      >
        保存修改
      </button>
      <button
        type="button"
        class="inspector-link"
        :disabled="preview || saving || !owned || !!publishReason(selected)"
        :title="publishReason(selected)"
        @click="$emit('publish', selected)"
      >
        {{ selected.status === 'PUBLISHED' ? '下架商品' : '上架商品' }}
        <Icon name="chevronRight" :size="16" />
      </button>
      <p v-if="publishReason(selected)" class="mobile-hint">{{ publishReason(selected) }}</p>
    </div>

    <div v-else class="inspector-body">
      <div v-for="sku in selected.skus" :key="sku.skuId" class="sku-item">
        <div>
          <strong>{{ sku.specKey }}</strong>
          <small
            >{{ sku.status === 'ACTIVE' ? '销售中' : '已停用' }} · 可售
            {{ sku.available ?? '—' }}</small
          >
          <div v-if="formatSkuSpecSummary(sku.specAttributes).length" class="sku-spec-tags">
            <span
              v-for="sp in formatSkuSpecSummary(sku.specAttributes)"
              :key="sp.key"
              class="sku-spec-tag"
            >
              {{ sp.label }} {{ sp.value }}
            </span>
          </div>
        </div>
        <strong>{{ money(sku.priceCent) }}</strong>
        <button
          type="button"
          :disabled="!owned || preview || saving || !!skuStatusReason(selected, sku)"
          :title="skuStatusReason(selected, sku)"
          :aria-label="(sku.status === 'ACTIVE' ? '停用' : '启用') + sku.specKey"
          @click="$emit('change-sku-status', sku)"
        >
          {{ sku.status === 'ACTIVE' ? '停用' : '启用' }}
        </button>
        <button
          type="button"
          :disabled="!owned || preview || saving"
          title="修改售价"
          @click="$emit('open-price', sku)"
        >
          <Icon name="edit" :size="17" />
        </button>
      </div>
      <p v-if="selected.status === 'PUBLISHED'" class="mobile-hint">
        已上架商品须保留至少一个有效规格。
      </p>
      <button
        type="button"
        class="outline-button small"
        :disabled="!owned || preview || selected.skus.length >= 20"
        @click="$emit('open-add-sku')"
      >
        <Icon name="plus" :size="16" />新增规格
      </button>
    </div>
  </aside>
  <div v-else class="product-inspector empty-inspector">
    <Icon name="package" :size="28" />选择商品以查看详情
  </div>

  <div
    v-if="modal === 'addSku' || modal === 'price'"
    v-modal="() => $emit('close-modal')"
    class="ui-overlay"
    @click.self="$emit('close-modal')"
  >
    <form
      v-if="modal === 'addSku'"
      class="merchant-modal narrow"
      @submit.prevent="$emit('add-sku')"
    >
      <div class="merchant-modal-header">
        <h2>新增规格</h2>
        <button type="button" aria-label="关闭" @click="$emit('close-modal')">
          <Icon name="x" :size="18" />
        </button>
      </div>
      <label class="field-label" for="merchant-field-8">规格名称</label>
      <input
        id="merchant-field-8"
        class="admin-input"
        maxlength="100"
        :value="skuForm.specKey"
        required
        placeholder="例如：500ml"
        @input="updateSkuModalField('specKey', $event)"
      />
      <label class="field-label" for="merchant-field-9">售价（元）</label>
      <input
        id="merchant-field-9"
        class="admin-input"
        :value="skuForm.price"
        inputmode="decimal"
        required
        placeholder="0.00"
        @input="updateSkuModalField('price', $event)"
      />
      <MerchantSkuSpecFields
        :model-value="skuForm.specAttributes"
        :disabled="saving"
        id-prefix="add-sku-spec"
        @update:model-value="updateSkuModalSpec"
      />
      <div class="form-buttons">
        <button type="button" class="outline-button" @click="$emit('close-modal')">取消</button>
        <button type="submit" class="teal-button" :disabled="preview || saving">保存规格</button>
      </div>
    </form>

    <form v-else class="merchant-modal narrow" @submit.prevent="$emit('save-price')">
      <div class="merchant-modal-header">
        <div><h2>修改售价</h2></div>
        <button type="button" aria-label="关闭" @click="$emit('close-modal')">
          <Icon name="x" :size="20" />
        </button>
      </div>
      <div class="field-muted">{{ selected?.title }} · {{ activePriceSku?.specKey }}</div>
      <label class="field-label" for="merchant-field-10">售价（元）</label>
      <input
        id="merchant-field-10"
        class="admin-input"
        :value="newPrice"
        inputmode="decimal"
        required
        @input="$emit('update:newPrice', ($event.target as HTMLInputElement).value)"
      />
      <div class="form-buttons">
        <button type="button" class="outline-button" @click="$emit('close-modal')">取消</button>
        <button type="submit" class="teal-button" :disabled="preview || saving">保存售价</button>
      </div>
    </form>
  </div>
</template>
