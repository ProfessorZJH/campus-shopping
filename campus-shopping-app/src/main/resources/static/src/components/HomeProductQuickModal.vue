<script lang="ts">
import { money } from '../services/store.js';

export interface QuickModalSku {
  skuId: string;
  specKey: string;
  priceCent: number;
  status: string;
  available: number;
  quoteVersion?: number;
}

export interface QuickModalProduct {
  productId: string;
  merchantId?: string;
  merchantName?: string;
  merchantStoreName?: string;
  title: string;
  imageUrl?: string;
  skus?: QuickModalSku[];
}

export function splitPriceParts(cent: unknown): { int: string; dec: string } {
  const formatted = String(money(cent)).replace(/^¥/, '');
  const dot = formatted.indexOf('.');
  if (dot < 0) return { int: formatted, dec: '' };
  return { int: formatted.slice(0, dot), dec: formatted.slice(dot) };
}

export function resolveDefaultSkuId(product?: { skus?: QuickModalSku[] } | null): string {
  const skus = Array.isArray(product?.skus) ? product.skus : [];
  return skus.find((s) => s.status === 'ACTIVE' && Number(s.available) > 0)?.skuId || '';
}

export function clampSkuQuantity(next: number, available: unknown): number {
  const maxStock = Math.max(0, Math.trunc(Number(available) || 0));
  const raw = Math.trunc(Number(next) || 1);
  if (maxStock <= 0) return 1;
  return Math.max(1, Math.min(99, maxStock, raw));
}
</script>

<script setup lang="ts">
import { computed, ref, watch, type Directive } from 'vue';
import ProductImage from './ProductImage.vue';
import { api } from '../services/api.js';
import { modal } from '../services/modal.js';
import { pathId, positiveInt } from '../services/page-utils.js';
import { requestScope } from '../services/request-scope.js';
import { go, notify, previewGuard, skuOf, store } from '../services/store.js';

const vModal: Directive<HTMLElement, () => void> = modal;

const props = withDefaults(
  defineProps<{
    product: QuickModalProduct;
    shopTitle?: string;
    preview?: boolean;
  }>(),
  {
    shopTitle: '',
    preview: false,
  },
);

const emit = defineEmits<{
  close: [];
}>();

const scope = requestScope();
const chosenSku = ref(resolveDefaultSkuId(props.product));
const count = ref(1);
const saving = ref(false);

watch(
  () => props.product,
  (nextProduct) => {
    chosenSku.value = resolveDefaultSkuId(nextProduct);
    count.value = 1;
  },
);

const chosen = computed<QuickModalSku>(() => {
  const matched = props.product?.skus?.find((s) => s.skuId === chosenSku.value);
  return (matched || skuOf(props.product)) as QuickModalSku;
});

const priceParts = computed(() => splitPriceParts(chosen.value?.priceCent));

const displayShopName = computed(
  () => props.shopTitle || props.product?.merchantName || '校内门店',
);

const canAdd = computed(
  () =>
    chosen.value?.status === 'ACTIVE' &&
    positiveInt(count.value, 99) &&
    Number(count.value) <= Number(chosen.value.available),
);

function closeModal() {
  emit('close');
}

function openProductDetail() {
  const targetId = props.product.productId;
  emit('close');
  go('/product/' + pathId(targetId));
}

function selectSku(skuId: string) {
  chosenSku.value = skuId;
  count.value = 1;
}

function decreaseCount() {
  count.value = Math.max(1, count.value - 1);
}

function increaseCount() {
  count.value = clampSkuQuantity(count.value + 1, chosen.value?.available);
}

async function addCart() {
  if (!props.product || saving.value || previewGuard()) return;
  if (!chosen.value?.skuId || !canAdd.value) {
    notify('请选择有效规格及库存范围内的数量');
    return;
  }
  const valid = scope.capture();
  const productId = props.product.productId;
  const skuId = chosen.value.skuId;
  const requested = Number(count.value);
  saving.value = true;
  try {
    const current = (await api('/products/' + pathId(productId))) as {
      skus?: QuickModalSku[];
    };
    const real = current.skus?.find((s) => s.skuId === skuId);
    if (!real || real.status !== 'ACTIVE' || Number(real.available) < requested) {
      throw new Error('库存不足或商品不可售');
    }
    if (!valid()) return;
    await api('/cart', { method: 'POST', body: { skuId: real.skuId, quantity: requested } });
    if (!valid()) return;
    store.cartCount = Number(store.cartCount || 0) + requested;
    notify('已加入购物车');
    emit('close');
  } catch (err: unknown) {
    const e = err as { status?: number; message?: string };
    if (valid()) {
      notify(e?.status === 401 ? '请先登录后再加购' : e?.message || '加购失败');
    }
  } finally {
    if (valid()) saving.value = false;
  }
}
</script>

<template>
  <div v-modal="closeModal" class="ui-overlay" @click.self="closeModal">
    <div class="product-sheet" role="dialog" aria-modal="true" :aria-label="product.title">
      <button type="button" class="sheet-close" aria-label="关闭" @click="closeModal">
        <Icon name="x" :size="18" />
      </button>
      <div class="sheet-product-line">
        <ProductImage :src="product.imageUrl" :alt="product.title" />
        <div>
          <h3>{{ product.title }}</h3>
          <div class="sheet-price rtl-price">
            <em class="yen">¥</em><b class="int">{{ priceParts.int }}</b
            ><i v-if="priceParts.dec" class="dec">{{ priceParts.dec }}</i>
          </div>
          <span class="sheet-muted">
            <Icon name="store" :size="12" />
            {{ displayShopName }}
          </span>
        </div>
      </div>
      <button type="button" class="more-product-detail" @click="openProductDetail">
        查看商品详情 <Icon name="chevronRight" :size="15" />
      </button>
      <label class="sheet-field-label">规格</label>
      <div class="sku-picker">
        <button
          v-for="sku in product.skus"
          :key="sku.skuId"
          type="button"
          :class="{ active: chosenSku === sku.skuId }"
          :aria-pressed="chosenSku === sku.skuId"
          :disabled="saving || sku.status !== 'ACTIVE' || Number(sku.available) <= 0"
          @click="selectSku(sku.skuId)"
        >
          {{ sku.specKey }}
        </button>
      </div>
      <div class="quantity-picker">
        <span>
          数量 <small class="sheet-stock-hint">库存 {{ chosen.available || 0 }} 件</small>
        </span>
        <div>
          <button type="button" aria-label="减少数量" :disabled="saving" @click="decreaseCount">
            <Icon name="minus" :size="16" />
          </button>
          <b>{{ count }}</b>
          <button
            type="button"
            aria-label="增加数量"
            :disabled="saving || count >= Number(chosen.available || 0)"
            @click="increaseCount"
          >
            <Icon name="plus" :size="16" />
          </button>
        </div>
      </div>
      <button
        type="button"
        class="primary-wide"
        :disabled="!canAdd || saving || preview"
        @click="addCart"
      >
        {{ saving ? '加入中…' : '加入购物车' }}
      </button>
    </div>
  </div>
</template>
