<script lang="ts">
import { priceSku } from '../services/page-utils.js';
import { money, skuOf } from '../services/store.js';

export interface DetailGalleryImage {
  imageId?: string;
  provider?: string;
  url: string;
  sortOrder?: number;
}

export interface DetailSku {
  skuId: string;
  specKey: string;
  priceCent: number;
  status: string;
  quoteVersion?: number;
  available: number;
}

export interface DetailProduct {
  productId: string;
  merchantId: string;
  merchantName?: string;
  merchantStoreName?: string;
  merchantLocation?: string;
  title: string;
  description?: string;
  categoryCode?: string;
  imageUrl?: string;
  images?: DetailGalleryImage[];
  status: string;
  skus?: DetailSku[];
}

export interface DetailMerchant {
  merchantId?: string;
  name?: string;
  storeName?: string;
  location?: string;
  businessHours?: string;
  imageUrl?: string;
  image?: string;
}

export function splitDetailPrice(cent: unknown): { int: string; dec: string } {
  const formatted = String(money(cent)).replace(/^¥/, '');
  const dot = formatted.indexOf('.');
  if (dot < 0) return { int: formatted, dec: '' };
  return { int: formatted.slice(0, dot), dec: formatted.slice(dot) };
}

export function resolveDefaultDetailSku(product?: DetailProduct | null): DetailSku {
  const skus = Array.isArray(product?.skus) ? product.skus : [];
  const sellable = skus.find((s) => s.status === 'ACTIVE' && Number(s.available || 0) > 0);
  if (sellable) return sellable;
  const fallback = skuOf(product) as Partial<DetailSku> | undefined;
  return {
    skuId: fallback?.skuId || '',
    specKey: fallback?.specKey || '',
    priceCent: Number(fallback?.priceCent || 0),
    status: fallback?.status || 'INACTIVE',
    quoteVersion: fallback?.quoteVersion,
    available: Number(fallback?.available || 0),
  };
}

export function resolveMinPriceSku(product?: DetailProduct | null): DetailSku | null {
  return (priceSku(product) as DetailSku | null) || null;
}

export function formatMinPriceLabel(product?: DetailProduct | null): string {
  const minSku = resolveMinPriceSku(product);
  return minSku ? `${money(minSku.priceCent)} 起` : '暂无有效规格';
}

export function normalizeGalleryImages(product?: DetailProduct | null): DetailGalleryImage[] {
  if (Array.isArray(product?.images) && product.images.length > 0) {
    return product.images;
  }
  return [{ url: product?.imageUrl || '' }];
}

export function stepGalleryIndex(currentIndex: number, total: number, delta: number): number {
  const count = Math.trunc(Number(total) || 0);
  if (count <= 1) return 0;
  const base = Math.trunc(Number(currentIndex) || 0);
  const step = Math.trunc(Number(delta) || 0);
  return (((base + step) % count) + count) % count;
}

export function resolveGallerySwipeStep(
  startX: number | null | undefined,
  endX: number | null | undefined,
  total: number,
  threshold = 36,
): -1 | 0 | 1 {
  if (startX == null || endX == null || !Number.isFinite(startX) || !Number.isFinite(endX)) {
    return 0;
  }
  if (Math.trunc(Number(total) || 0) < 2) return 0;
  const delta = endX - startX;
  if (Math.abs(delta) < threshold) return 0;
  return delta < 0 ? 1 : -1;
}

export function resolveGalleryKeyStep(
  key: string,
  currentIndex: number,
  total: number,
): number | null {
  const count = Math.trunc(Number(total) || 0);
  if (count <= 1) return null;
  if (key === 'ArrowLeft') return stepGalleryIndex(currentIndex, count, -1);
  if (key === 'ArrowRight') return stepGalleryIndex(currentIndex, count, 1);
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  return null;
}

export function selectSkuWithQuantityReset(skuId: string): { chosenSkuId: string; quantity: 1 } {
  return {
    chosenSkuId: String(skuId || ''),
    quantity: 1,
  };
}

export function clampDetailQuantity(next: number, available: unknown): number {
  const maxStock = Math.max(0, Math.trunc(Number(available) || 0));
  const raw = Math.trunc(Number(next) || 1);
  if (maxStock <= 0) return 1;
  return Math.max(1, Math.min(99, maxStock, raw));
}
</script>

<script setup lang="ts">
import { computed, ref, watch, type Directive } from 'vue';
import ProductImage from './ProductImage.vue';
import { modal } from '../services/modal.js';

const vModal: Directive<HTMLElement, () => void> = modal;

const props = withDefaults(
  defineProps<{
    product: DetailProduct;
    merchant?: DetailMerchant;
    chosenSkuId: string;
    quantity: number;
    favorited?: boolean;
    favBusy?: boolean;
    busy?: boolean;
    preview?: boolean;
  }>(),
  {
    merchant: () => ({}),
    favorited: false,
    favBusy: false,
    busy: false,
    preview: false,
  },
);

const emit = defineEmits<{
  'update:chosenSkuId': [skuId: string];
  'update:quantity': [quantity: number];
  'toggle-favorite': [];
  'submit-cart': [goCart: boolean];
}>();

const imageIndex = ref(0);
const touchStartX = ref<number | null>(null);
const lightboxOpen = ref(false);

watch(
  () => props.product?.productId,
  () => {
    imageIndex.value = 0;
    touchStartX.value = null;
    lightboxOpen.value = false;
  },
);

const detailImages = computed(() => normalizeGalleryImages(props.product));

watch(
  () => detailImages.value.length,
  (len) => {
    if (len <= 0) imageIndex.value = 0;
    else if (imageIndex.value >= len) imageIndex.value = len - 1;
  },
);

const currentImage = computed(
  () => detailImages.value[imageIndex.value] || detailImages.value[0] || { url: '' },
);

const activeSku = computed<DetailSku>(() => {
  const matched = props.product?.skus?.find((s) => s.skuId === props.chosenSkuId);
  return matched || resolveDefaultDetailSku(props.product);
});

const priceParts = computed(() => splitDetailPrice(activeSku.value.priceCent));

const canPurchase = computed(
  () =>
    !props.preview &&
    !props.busy &&
    activeSku.value.status === 'ACTIVE' &&
    Number(activeSku.value.available || 0) > 0 &&
    props.product.status === 'PUBLISHED',
);

function prevImage() {
  imageIndex.value = stepGalleryIndex(imageIndex.value, detailImages.value.length, -1);
}

function nextImage() {
  imageIndex.value = stepGalleryIndex(imageIndex.value, detailImages.value.length, 1);
}

function onGalleryKeydown(event: KeyboardEvent) {
  const next = resolveGalleryKeyStep(event.key, imageIndex.value, detailImages.value.length);
  if (next === null) return;
  event.preventDefault();
  imageIndex.value = next;
}

function onTouchStart(event: TouchEvent) {
  touchStartX.value = event.touches?.[0]?.clientX ?? null;
}

function onTouchEnd(event: TouchEvent) {
  const step = resolveGallerySwipeStep(
    touchStartX.value,
    event.changedTouches?.[0]?.clientX,
    detailImages.value.length,
  );
  touchStartX.value = null;
  if (step === 1) nextImage();
  else if (step === -1) prevImage();
}

function onSelectSku(skuId: string) {
  const next = selectSkuWithQuantityReset(skuId);
  emit('update:chosenSkuId', next.chosenSkuId);
  emit('update:quantity', next.quantity);
}

function onDecreaseQty() {
  emit('update:quantity', Math.max(1, props.quantity - 1));
}

function onIncreaseQty() {
  emit('update:quantity', clampDetailQuantity(props.quantity + 1, activeSku.value.available));
}

function closeLightbox() {
  lightboxOpen.value = false;
}
</script>

<template>
  <div class="detail-cabin-card">
    <div class="detail-layout">
      <div
        class="detail-gallery-col"
        role="region"
        aria-roledescription="carousel"
        :aria-label="product.title + ' 商品图片'"
        @keydown="onGalleryKeydown"
      >
        <div class="detail-art" @touchstart.passive="onTouchStart" @touchend.passive="onTouchEnd">
          <button
            type="button"
            class="detail-art-trigger"
            aria-label="查看大图"
            @click="lightboxOpen = true"
          >
            <ProductImage :src="currentImage.url" :alt="product.title" loading="eager" />
          </button>
          <button
            v-if="detailImages.length > 1"
            type="button"
            class="detail-image-prev"
            aria-label="上一张"
            @click="prevImage"
          >
            ‹
          </button>
          <button
            v-if="detailImages.length > 1"
            type="button"
            class="detail-image-next"
            aria-label="下一张"
            @click="nextImage"
          >
            ›
          </button>
        </div>
        <div v-if="detailImages.length > 1" class="detail-image-thumbs">
          <button
            v-for="(img, i) in detailImages"
            :key="(img.imageId || img.url) + ':' + i"
            type="button"
            :class="{ active: i === imageIndex }"
            :aria-label="'查看第 ' + (i + 1) + ' 张商品图'"
            :aria-pressed="i === imageIndex"
            @click="imageIndex = i"
          >
            <ProductImage :src="img.url" :alt="product.title" />
          </button>
        </div>
      </div>

      <div class="detail-buy-col detail-buy-box">
        <div class="detail-info">
          <h1>{{ product.title }}</h1>
          <p v-if="product.description" class="muted-short detail-desc-text">
            {{ product.description }}
          </p>
        </div>

        <div class="tmall-price-banner">
          <div class="tmall-price-main-row">
            <div class="detail-price rtl-price">
              <em class="yen">¥</em><b class="int">{{ priceParts.int }}</b
              ><i v-if="priceParts.dec" class="dec">{{ priceParts.dec }}</i>
            </div>
            <button
              type="button"
              class="fav-toggle-btn"
              :class="{ active: favorited }"
              :disabled="preview || favBusy"
              :aria-pressed="favorited"
              @click="$emit('toggle-favorite')"
            >
              <Icon name="heart" :size="15" /><span>{{ favorited ? '已收藏' : '收藏' }}</span>
            </button>
          </div>
          <div class="detail-assurance-strip" aria-label="履约保障">
            <span><Icon name="clock" :size="13" />极速备货</span>
            <span><Icon name="store" :size="13" />校内自提免运费</span>
            <span><Icon name="shield" :size="13" />未取随时退</span>
          </div>
        </div>

        <div class="tmall-meta-rows">
          <div class="tmall-meta-row">
            <span class="meta-label">自提门店</span>
            <div class="meta-val">
              <strong>
                {{
                  product.merchantStoreName ||
                  merchant.storeName ||
                  product.merchantName ||
                  merchant.name ||
                  '校内门店'
                }}
              </strong>
              <span>· {{ product.merchantLocation || merchant.location || '校园自提点' }}</span>
              <em class="meta-eta">约8分钟备好</em>
            </div>
          </div>
          <div class="tmall-meta-row">
            <span class="meta-label">服务保障</span>
            <div class="meta-val">
              <span>{{ merchant.businessHours || '正常营业' }} · 免打包费 · 未核销全额退</span>
            </div>
          </div>
        </div>

        <div class="tmall-sku-panel">
          <div class="tmall-sku-row">
            <span class="meta-label">规格</span>
            <div class="sku-picker tmall-sku-picker">
              <button
                v-for="s in product.skus"
                :key="s.skuId"
                type="button"
                :class="{ active: activeSku.skuId === s.skuId }"
                :aria-pressed="activeSku.skuId === s.skuId"
                :disabled="busy || s.status !== 'ACTIVE' || Number(s.available) <= 0"
                @click="onSelectSku(s.skuId)"
              >
                <span>{{ s.specKey }}</span>
                <small v-if="s.status !== 'ACTIVE'" class="sku-state">已下架</small>
                <small v-else-if="Number(s.available) <= 0" class="sku-state">无货</small>
              </button>
            </div>
          </div>

          <div class="tmall-sku-row qty-row">
            <span class="meta-label">数量</span>
            <div class="quantity-picker tmall-qty-picker">
              <div>
                <button type="button" aria-label="减少" :disabled="busy" @click="onDecreaseQty">
                  <Icon name="minus" :size="16" />
                </button>
                <b>{{ quantity }}</b>
                <button
                  type="button"
                  aria-label="增加"
                  :disabled="busy || quantity >= Math.min(99, Number(activeSku.available || 0))"
                  @click="onIncreaseQty"
                >
                  <Icon name="plus" :size="16" />
                </button>
              </div>
              <span class="stock-live-text">库存 {{ activeSku.available || 0 }} 件</span>
            </div>
          </div>
        </div>

        <div class="detail-fixed tmall-action-bar">
          <button
            type="button"
            class="teal-button"
            :disabled="!canPurchase"
            @click="$emit('submit-cart', false)"
          >
            {{ busy ? '加入中…' : '加入购物车' }}
          </button>
          <button
            type="button"
            class="buy-now-button"
            :disabled="!canPurchase"
            @click="$emit('submit-cart', true)"
          >
            立即购买
          </button>
        </div>
      </div>
    </div>
  </div>

  <div
    v-if="lightboxOpen"
    v-modal="closeLightbox"
    class="ui-overlay lightbox-overlay"
    @click.self="closeLightbox"
  >
    <div
      class="lightbox-dialog"
      role="dialog"
      aria-modal="true"
      :aria-label="product.title + '大图预览'"
      @keydown="onGalleryKeydown"
    >
      <button
        type="button"
        class="sheet-close lightbox-close"
        aria-label="关闭大图"
        @click="closeLightbox"
      >
        <Icon name="x" :size="20" />
      </button>
      <ProductImage :src="currentImage.url" :alt="product.title" />
      <div v-if="detailImages.length > 1" class="lightbox-controls">
        <button type="button" class="outline-button small" @click="prevImage">上一张</button>
        <span>{{ imageIndex + 1 }} / {{ detailImages.length }}</span>
        <button type="button" class="outline-button small" @click="nextImage">下一张</button>
      </div>
    </div>
  </div>
</template>
