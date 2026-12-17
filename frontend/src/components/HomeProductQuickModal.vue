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
  categoryCode?: string;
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

/** 商用商品卡片价格统一两位小数格式（小号 ¥ + 粗体整数 + 小号 .00/.80）。 */
export function formatCardPriceParts(cent: unknown): { int: string; dec: string } {
  const num = Number(cent);
  const safe = Number.isFinite(num) && num >= 0 ? num : 0;
  const fixed = (safe / 100).toFixed(2);
  const dot = fixed.indexOf('.');
  return { int: fixed.slice(0, dot), dec: fixed.slice(dot) };
}

/** 将校园自提门店全称精简为不截断的短地标标签（保留真实楼栋/食堂名）。 */
export function formatShortStoreLabel(rawName: unknown): string {
  const text = String(rawName || '').trim();
  if (!text) return '校内自提点';
  const shortened = text
    .replace(/生活自提站$/, '')
    .replace(/连廊自提窗$/, '')
    .replace(/东侧自提店$/, '东侧')
    .replace(/活动中心鲜果站$/, '鲜果站')
    .replace(/自提站$/, '')
    .replace(/自提店$/, '')
    .replace(/自提窗$/, '')
    .trim();
  return shortened || text;
}

/** 基于真实在售同分类商品计算价格锚点（仅当确实为本类最低有效价时返回标签，不虚构对比价）。 */
export function resolveCategoryPriceAdvantage(
  product: { productId?: string; categoryCode?: string; skus?: QuickModalSku[] } | null | undefined,
  catalog:
    Array<{ productId?: string; categoryCode?: string; skus?: QuickModalSku[] }> | null | undefined,
): string {
  if (!product?.categoryCode || !Array.isArray(catalog)) return '';
  const activeMin = (p: { skus?: QuickModalSku[] }) => {
    const prices = (p.skus || [])
      .filter((s) => s.status === 'ACTIVE' && Number(s.available) > 0 && Number(s.priceCent) > 0)
      .map((s) => Number(s.priceCent));
    return prices.length ? Math.min(...prices) : 0;
  };
  const selfMin = activeMin(product);
  if (selfMin <= 0) return '';
  const peers = catalog.filter((p) => p?.categoryCode === product.categoryCode && activeMin(p) > 0);
  if (peers.length < 2) return '';
  const categoryLowest = Math.min(...peers.map(activeMin));
  if (selfMin === categoryLowest) {
    return '本类最低';
  }
  return '';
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
import { formatErrorWithTrace, isUnauthenticatedError } from '../services/api-error.js';
import { modal } from '../services/modal.js';
import { pathId, positiveInt } from '../services/page-utils.js';
import { requestScope } from '../services/request-scope.js';
import { go, notify, previewGuard, skuOf, store } from '../services/store.js';
import { countGuestBagQty, upsertGuestBagItem } from '../services/guest-bag';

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
  added: [];
  'switch-product': [product: QuickModalProduct];
}>();

const scope = requestScope();
const altScope = requestScope();
const chosenSku = ref(resolveDefaultSkuId(props.product));
const count = ref(1);
const saving = ref(false);
const alternatives = ref<QuickModalProduct[]>([]);

const isAllSoldOut = computed(() => {
  const skus = Array.isArray(props.product?.skus) ? props.product.skus : [];
  return !skus.some((s) => s.status === 'ACTIVE' && Number(s.available) > 0);
});

async function loadSoldOutAlternatives(target: QuickModalProduct | null | undefined) {
  alternatives.value = [];
  if (!target?.productId || !isAllSoldOut.value || !target.categoryCode) return;
  if (props.preview) {
    alternatives.value = (store.products as QuickModalProduct[])
      .filter(
        (p) =>
          p.productId !== target.productId &&
          p.categoryCode === target.categoryCode &&
          (p.skus || []).some((s) => s.status === 'ACTIVE' && Number(s.available) > 0),
      )
      .slice(0, 3);
    return;
  }
  const req = altScope.begin();
  try {
    const res = (await api(
      '/products/page?category=' +
        encodeURIComponent(target.categoryCode) +
        '&sort=STOCK_DESC&page=1&size=6',
      { signal: req.signal },
    )) as { items?: QuickModalProduct[] } | null;
    if (!req.current()) return;
    alternatives.value = (res?.items || [])
      .filter(
        (p) =>
          p.productId !== target.productId &&
          (p.skus || []).some((s) => s.status === 'ACTIVE' && Number(s.available) > 0),
      )
      .slice(0, 3);
  } catch {
    // 替代推荐失败不影响主弹窗展示。
  }
}

watch(
  () => props.product,
  (nextProduct) => {
    chosenSku.value = resolveDefaultSkuId(nextProduct);
    count.value = 1;
    loadSoldOutAlternatives(nextProduct);
  },
  { immediate: true },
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
  go('/detail/' + pathId(targetId));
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
  const productId = props.product.productId;
  const skuId = chosen.value.skuId;
  const requested = Number(count.value);
  if (!store.user) {
    const res = upsertGuestBagItem(
      {
        skuId,
        productId,
        title: props.product.title,
        specKey: chosen.value.specKey || '标准装',
        imageUrl: props.product.imageUrl || '',
        merchantId: props.product.merchantId || 'unknown',
        merchantName: displayShopName.value,
        priceCent: Number(chosen.value.priceCent || 0),
        available: Number(chosen.value.available || 0),
      },
      requested,
    );
    store.cartCount = countGuestBagQty(res.items);
    emit('added');
    notify(res.capped ? '已暂存至购物车（已达库存上限）' : '已加入购物车（结算时登录同步）');
    emit('close');
    return;
  }
  const valid = scope.capture();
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
    emit('added');
    notify('已加入购物车');
    emit('close');
  } catch (err: unknown) {
    if (valid()) {
      notify(
        isUnauthenticatedError(err) ? '请先登录后再加购' : formatErrorWithTrace(err, '加购失败'),
      );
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
        {{ saving ? '加入中…' : isAllSoldOut ? '当前商品已售罄' : '加入购物车' }}
      </button>

      <section
        v-if="isAllSoldOut && alternatives.length"
        class="sheet-soldout-alt"
        aria-label="同类现货替代推荐"
      >
        <div class="sheet-soldout-alt-head">
          <strong>当前已售罄 · 校内同类现货替代</strong>
        </div>
        <div class="sheet-soldout-alt-list">
          <button
            v-for="alt in alternatives"
            :key="alt.productId"
            type="button"
            class="sheet-soldout-alt-item"
            @click="emit('switch-product', alt)"
          >
            <ProductImage :src="alt.imageUrl" :alt="alt.title" />
            <div class="sheet-soldout-alt-copy">
              <strong>{{ alt.title }}</strong>
              <small>{{ alt.merchantStoreName || alt.merchantName || '校内现货' }}</small>
            </div>
            <b>{{
              money(
                (alt.skus || []).find((s) => s.status === 'ACTIVE' && Number(s.available) > 0)
                  ?.priceCent || 0,
              )
            }}</b>
          </button>
        </div>
      </section>
    </div>
  </div>
</template>
