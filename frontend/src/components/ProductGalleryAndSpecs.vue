<script lang="ts">
import { priceSku } from '../services/page-utils.js';
import {
  formatProductAttributeChips,
  formatSkuSpecSummary,
  type ProductAttributesPayload,
} from '../services/product-attributes';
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
  specAttributes?: Record<string, unknown> | null;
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
  attributes?: ProductAttributesPayload | null;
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

export function splitFixedDetailPrice(cent: unknown): { int: string; dec: string } {
  const num = Number(cent);
  if (Number.isFinite(num) && num >= 0) {
    const fixed = (num / 100).toFixed(2);
    const dot = fixed.indexOf('.');
    return { int: fixed.slice(0, dot), dec: fixed.slice(dot) };
  }
  return splitDetailPrice(cent);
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

export function reconcileDetailStateAfterStockRejection({
  product,
  chosenSkuId,
  quantity,
}: {
  product?: DetailProduct | null;
  chosenSkuId?: string | null;
  quantity: number;
}): { reloadRequired: boolean; chosenSkuId: string; quantity: number } {
  if (!product || product.status !== 'PUBLISHED') {
    return {
      reloadRequired: true,
      chosenSkuId: String(chosenSkuId || ''),
      quantity: Math.max(1, Math.trunc(Number(quantity) || 1)),
    };
  }
  const skus = Array.isArray(product.skus) ? product.skus : [];
  const requestedSkuId = String(chosenSkuId || '');
  const matched = skus.find((s) => s.skuId === requestedSkuId) || resolveDefaultDetailSku(product);
  const nextSkuId = matched?.skuId || requestedSkuId;
  const avail = Number(matched?.available || 0);
  const nextQty =
    matched && matched.status === 'ACTIVE' && avail > 0 ? clampDetailQuantity(quantity, avail) : 1;
  return {
    reloadRequired: false,
    chosenSkuId: nextSkuId,
    quantity: nextQty,
  };
}

export interface MagnifierState {
  lensX: number;
  lensY: number;
  lensW: number;
  lensH: number;
  txPercent: number;
  tyPercent: number;
  scalePercent: number;
}

/**
 * 电商主图局部放大镜坐标映射（淘宝 PC 同款原理）：
 * 取景框尺寸 = 原图尺寸 / zoom，使右侧放大视口与取景框呈严格 1:1 对应，边缘零溢出。
 */
export function computeMagnifierState(
  pointerX: number,
  pointerY: number,
  boxWidth: number,
  boxHeight: number,
  zoom = 2.4,
): MagnifierState {
  const safeW = Math.max(1, Number(boxWidth) || 1);
  const safeH = Math.max(1, Number(boxHeight) || 1);
  const safeZoom = Math.max(1.2, Math.min(5, Number(zoom) || 2.4));
  const lensW = safeW / safeZoom;
  const lensH = safeH / safeZoom;
  const maxX = Math.max(0, safeW - lensW);
  const maxY = Math.max(0, safeH - lensH);
  const lensX = Math.max(0, Math.min(maxX, (Number(pointerX) || 0) - lensW / 2));
  const lensY = Math.max(0, Math.min(maxY, (Number(pointerY) || 0) - lensH / 2));
  return {
    lensX,
    lensY,
    lensW,
    lensH,
    txPercent: lensX === 0 ? 0 : -(lensX / safeW) * 100,
    tyPercent: lensY === 0 ? 0 : -(lensY / safeH) * 100,
    scalePercent: safeZoom * 100,
  };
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
    categoryName?: string;
    chosenSkuId: string;
    quantity: number;
    favorited?: boolean;
    favBusy?: boolean;
    busy?: boolean;
    preview?: boolean;
  }>(),
  {
    merchant: () => ({}),
    categoryName: '',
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
  'ask-ai': [prompt?: string];
  'share-product': [];
  'visit-store': [];
}>();

const imageIndex = ref(0);
const touchStartX = ref<number | null>(null);
const lightboxOpen = ref(false);
const mainArtEl = ref<HTMLElement | null>(null);
const zoomActive = ref(false);
const zoomState = ref<MagnifierState>(computeMagnifierState(0, 0, 400, 400, 2.4));

const mainImageBroken = ref(false);
const ZOOM_FACTOR = 2.4;

function onMainImageError() {
  mainImageBroken.value = true;
  zoomActive.value = false;
}

function canUseDesktopMagnifier(): boolean {
  if (typeof window === 'undefined') return false;
  if (window.innerWidth < 1024) return false;
  if (typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches) {
    return false;
  }
  if (!hasRealCurrentImage.value) return false;
  const img = mainArtEl.value?.querySelector('img');
  if (img?.classList.contains('is-placeholder')) return false;
  return true;
}

function updateZoomFromPointer(event: MouseEvent) {
  if (!canUseDesktopMagnifier()) {
    zoomActive.value = false;
    return;
  }
  const el = mainArtEl.value;
  if (!el) return;
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return;
  zoomState.value = computeMagnifierState(
    event.clientX - rect.left,
    event.clientY - rect.top,
    rect.width,
    rect.height,
    ZOOM_FACTOR,
  );
  zoomActive.value = true;
}

function closeZoom() {
  zoomActive.value = false;
}

const lensStyle = computed(() => ({
  width: `${zoomState.value.lensW.toFixed(1)}px`,
  height: `${zoomState.value.lensH.toFixed(1)}px`,
  transform: `translate3d(${zoomState.value.lensX.toFixed(1)}px, ${zoomState.value.lensY.toFixed(1)}px, 0)`,
}));

const zoomedImgStyle = computed(() => ({
  width: `${zoomState.value.scalePercent}%`,
  height: `${zoomState.value.scalePercent}%`,
  transform: `translate3d(${zoomState.value.txPercent.toFixed(3)}%, ${zoomState.value.tyPercent.toFixed(3)}%, 0)`,
}));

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

const hasRealCurrentImage = computed(
  () => Boolean(currentImage.value?.url?.trim()) && !mainImageBroken.value,
);

watch(
  () => currentImage.value?.url,
  () => {
    mainImageBroken.value = false;
    zoomActive.value = false;
  },
);

const activeSku = computed<DetailSku>(() => {
  const matched = props.product?.skus?.find((s) => s.skuId === props.chosenSkuId);
  return matched || resolveDefaultDetailSku(props.product);
});

const priceParts = computed(() => splitFixedDetailPrice(activeSku.value.priceCent));

const maxActiveSkuPriceCent = computed(() => {
  const activePrices = (props.product?.skus || [])
    .filter((s) => s.status === 'ACTIVE' && Number(s.priceCent) > 0)
    .map((s) => Number(s.priceCent));
  return activePrices.length > 1 ? Math.max(...activePrices) : 0;
});

const hasHigherSkuOption = computed(
  () => maxActiveSkuPriceCent.value > Number(activeSku.value.priceCent || 0),
);

const totalAvailable = computed(() =>
  (props.product?.skus || []).reduce(
    (sum, s) => sum + (s.status === 'ACTIVE' ? Math.max(0, Number(s.available || 0)) : 0),
    0,
  ),
);

const stockStateText = computed(() => {
  const avail = Number(activeSku.value.available || 0);
  if (activeSku.value.status !== 'ACTIVE') return '已下架';
  if (avail <= 0) return '暂时缺货';
  if (avail <= 10) return `仅剩 ${avail} 件`;
  return `现货 ${avail} 件`;
});

const shortPills = computed(() => {
  const cat = String(props.product?.categoryCode || '').toLowerCase();
  if (cat === 'fruit') return ['当日鲜切', '课间VC'];
  if (cat === 'drink' || cat === 'beverage') return ['早八提神', '校内现取'];
  if (cat === 'food') return ['宿舍夜宵', '现货速取'];
  if (cat === 'stationery') return ['考试常备', '即买即取'];
  if (cat === 'digital') return ['自习好物', '正品现货'];
  return ['宿舍常备', '校内现货'];
});

const attributeChips = computed(() => formatProductAttributeChips(props.product?.attributes));
const activeSkuSpecs = computed(() => formatSkuSpecSummary(activeSku.value?.specAttributes));

const storeLabelShort = computed(
  () =>
    props.product?.merchantStoreName ||
    props.merchant?.storeName ||
    props.product?.merchantName ||
    props.merchant?.name ||
    '校内门店',
);

const businessHoursShort = computed(() => String(props.merchant?.businessHours || '').trim());

const photoBadgeText = computed(() => {
  if (totalAvailable.value <= 0) return '已售罄';
  if (totalAvailable.value <= 10) return `仅剩 ${totalAvailable.value} 件`;
  return '';
});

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
  <div class="detail-cabin-card pdp-v2-hero-card">
    <div class="detail-layout pdp-v2-tri-grid">
      <!-- 左栏：淘宝同款左侧竖排缩略图轨 + 主图画廊（悬停局部放大镜）+ 收藏/分享 -->
      <div
        class="detail-gallery-col pdp-v2-gallery"
        role="region"
        aria-roledescription="carousel"
        :aria-label="product.title + ' 商品图片'"
        @keydown="onGalleryKeydown"
      >
        <div class="pdp-v2-gallery-stage" :class="{ 'has-thumb-rail': detailImages.length > 1 }">
          <div v-if="detailImages.length > 1" class="detail-image-thumbs pdp-v2-thumbs-rail">
            <button
              v-for="(img, i) in detailImages"
              :key="(img.imageId || img.url) + ':' + i"
              type="button"
              :class="{ active: i === imageIndex }"
              :aria-label="'查看第 ' + (i + 1) + ' 张商品图'"
              :aria-pressed="i === imageIndex"
              @mouseenter="imageIndex = i"
              @click="imageIndex = i"
            >
              <ProductImage :src="img.url" :alt="product.title" />
            </button>
          </div>

          <div class="pdp-v2-main-wrap">
            <div
              ref="mainArtEl"
              class="detail-art pdp-v2-main-art"
              :class="{ 'is-zooming': zoomActive }"
              @mouseenter="updateZoomFromPointer"
              @mousemove="updateZoomFromPointer"
              @mouseleave="closeZoom"
              @touchstart.passive="onTouchStart"
              @touchend.passive="onTouchEnd"
            >
              <span
                v-if="photoBadgeText"
                class="pdp-v2-photo-badge"
                :class="{
                  'is-soldout': totalAvailable <= 0,
                  'is-scarce': totalAvailable > 0 && totalAvailable <= 10,
                }"
              >
                {{ photoBadgeText }}
              </span>
              <button
                type="button"
                class="detail-art-trigger"
                aria-label="查看大图"
                @error.capture="onMainImageError"
                @click="
                  closeZoom();
                  lightboxOpen = true;
                "
              >
                <ProductImage :src="currentImage.url" :alt="product.title" loading="eager" />
              </button>
              <div
                v-if="zoomActive"
                class="pdp-v2-zoom-lens"
                :style="lensStyle"
                aria-hidden="true"
              ></div>
              <span
                v-if="!zoomActive && hasRealCurrentImage"
                class="pdp-v2-zoom-hint"
                aria-hidden="true"
              >
                <Icon name="search" :size="11" />
                <span>悬停局部放大</span>
              </span>
              <button
                v-if="detailImages.length > 1"
                type="button"
                class="detail-image-prev"
                aria-label="上一张"
                @mouseenter.stop="closeZoom"
                @click.stop="prevImage"
              >
                ‹
              </button>
              <button
                v-if="detailImages.length > 1"
                type="button"
                class="detail-image-next"
                aria-label="下一张"
                @mouseenter.stop="closeZoom"
                @click.stop="nextImage"
              >
                ›
              </button>
            </div>

            <!-- 淘宝同款右侧悬浮高倍局部放大视口 -->
            <div v-if="zoomActive" class="pdp-v2-zoom-pane" aria-hidden="true">
              <div class="pdp-v2-zoom-pane-inner">
                <ProductImage
                  :src="currentImage.url"
                  :alt="product.title + ' 局部放大'"
                  class="pdp-v2-zoom-pane-img"
                  :style="zoomedImgStyle"
                />
              </div>
              <span class="pdp-v2-zoom-badge">2.4× 细节放大</span>
            </div>
          </div>
        </div>

        <div class="pdp-v2-social-bar">
          <button
            type="button"
            class="pdp-v2-social-btn"
            :class="{ active: favorited }"
            :disabled="preview || favBusy"
            :aria-pressed="favorited"
            @click="$emit('toggle-favorite')"
          >
            <Icon name="star" :size="15" />
            <span>{{ favorited ? '已收藏宝贝' : '收藏宝贝' }}</span>
          </button>
          <button type="button" class="pdp-v2-social-btn" @click="$emit('share-product')">
            <Icon name="send" :size="14" />
            <span>分享到校园群</span>
          </button>
          <button type="button" class="pdp-v2-social-btn" @click="$emit('visit-store')">
            <Icon name="store" :size="14" />
            <span>进店逛逛</span>
          </button>
        </div>
      </div>

      <!-- 中栏：极简高转化选购区（标题 + 3短标签 + 极简橙价条 + 2行自提/库存 + SKU + 3按钮 + 4短保障） -->
      <div class="detail-buy-col detail-buy-box pdp-v2-buy-col">
        <div class="pdp-v2-title-box">
          <h1>{{ product.title }}</h1>
          <div class="pdp-v2-short-tags" aria-label="商品卖点标签">
            <template v-if="attributeChips.length">
              <span
                v-for="chip in attributeChips.slice(0, 6)"
                :key="chip.key"
                class="pdp-v2-short-pill is-attr"
                :title="chip.group"
              >
                {{ chip.label }}
              </span>
            </template>
            <template v-else>
              <span v-for="tag in shortPills" :key="tag" class="pdp-v2-short-pill">{{ tag }}</span>
            </template>
            <button type="button" class="pdp-v2-short-pill is-ai" @click="$emit('ask-ai')">
              <Icon name="sparkles" :size="11" />
              <span>AI推荐</span>
            </button>
          </div>
        </div>

        <div class="pdp-v2-price-banner is-compact">
          <div class="pdp-v2-price-main">
            <div class="pdp-v2-price-top">
              <span class="pdp-v2-price-caption">校园自提价</span>
              <div class="detail-price rtl-price pdp-v2-price-num">
                <em class="yen">¥</em><b class="int">{{ priceParts.int }}</b
                ><i v-if="priceParts.dec" class="dec">{{ priceParts.dec }}</i>
              </div>
              <span v-if="hasHigherSkuOption" class="pdp-v2-price-range">
                至 ¥{{ (maxActiveSkuPriceCent / 100).toFixed(2) }}
              </span>
            </div>
            <div class="pdp-v2-price-badges">
              <span class="pdp-v2-price-pill">校内自提</span>
              <span class="pdp-v2-price-pill">到店免运费</span>
            </div>
          </div>
          <div class="pdp-v2-price-sla" aria-hidden="true">
            <strong>实时库存复核</strong>
            <small>下单生成自提码 · 未取可申请退款</small>
          </div>
        </div>

        <div class="pdp-v2-pickup-rows is-compact">
          <div class="pdp-v2-meta-row">
            <span class="pdp-v2-meta-label">自提</span>
            <div class="pdp-v2-meta-val">
              <button type="button" class="pdp-v2-store-link" @click="$emit('visit-store')">
                {{ storeLabelShort }}
              </button>
              <span v-if="businessHoursShort" class="pdp-v2-meta-muted"
                >（{{ businessHoursShort }}）</span
              >
            </div>
          </div>
          <div class="pdp-v2-meta-row">
            <span class="pdp-v2-meta-label">库存</span>
            <div class="pdp-v2-meta-val">
              <span
                class="pdp-v2-stock-text"
                :class="{
                  'is-low':
                    Number(activeSku.available || 0) > 0 && Number(activeSku.available) <= 10,
                  'is-out': activeSku.status !== 'ACTIVE' || Number(activeSku.available || 0) <= 0,
                }"
              >
                {{ stockStateText }}
              </span>
            </div>
          </div>
        </div>

        <div class="pdp-v2-sku-panel">
          <div class="pdp-v2-sku-row">
            <span class="pdp-v2-meta-label">规格</span>
            <div class="sku-picker pdp-v2-sku-picker">
              <button
                v-for="s in product.skus"
                :key="s.skuId"
                type="button"
                :class="{ active: activeSku.skuId === s.skuId }"
                :aria-label="
                  s.status !== 'ACTIVE'
                    ? s.specKey + ' 已下架'
                    : Number(s.available) <= 0
                      ? s.specKey + ' 无货'
                      : s.specKey
                "
                :aria-pressed="activeSku.skuId === s.skuId"
                :disabled="busy || s.status !== 'ACTIVE' || Number(s.available) <= 0"
                @click="onSelectSku(s.skuId)"
              >
                <span class="pdp-v2-sku-name">{{ s.specKey }}</span>
                <small v-if="s.status !== 'ACTIVE'" class="sku-state">已下架</small>
                <small v-else-if="Number(s.available) <= 0" class="sku-state">无货</small>
                <small v-else-if="(product.skus || []).length > 1" class="pdp-v2-sku-price">
                  ¥{{ (Number(s.priceCent || 0) / 100).toFixed(2) }}
                </small>
              </button>
            </div>
          </div>

          <div v-if="activeSkuSpecs.length" class="pdp-v2-sku-row pdp-v2-sku-specs-row">
            <span class="pdp-v2-meta-label">参数</span>
            <div class="pdp-v2-sku-spec-chips" aria-label="当前规格参数">
              <span v-for="sp in activeSkuSpecs" :key="sp.key" class="pdp-v2-sku-spec-chip">
                {{ sp.label }}：{{ sp.value }}
              </span>
            </div>
          </div>

          <div class="pdp-v2-sku-row pdp-v2-qty-row">
            <span class="pdp-v2-meta-label">数量</span>
            <div class="quantity-picker pdp-v2-qty-picker">
              <div class="pdp-v2-stepper">
                <button
                  type="button"
                  aria-label="减少"
                  :disabled="busy || quantity <= 1"
                  @click="onDecreaseQty"
                >
                  <Icon name="minus" :size="14" />
                </button>
                <b>{{ quantity }}</b>
                <button
                  type="button"
                  aria-label="增加"
                  :disabled="busy || quantity >= Math.min(99, Number(activeSku.available || 0))"
                  @click="onIncreaseQty"
                >
                  <Icon name="plus" :size="14" />
                </button>
              </div>
            </div>
          </div>
        </div>

        <div class="detail-fixed pdp-v2-action-bar">
          <button
            type="button"
            class="pdp-v2-btn-cart"
            :disabled="!canPurchase"
            @click="$emit('submit-cart', false)"
          >
            {{ busy ? '加入中…' : '加入购物车' }}
          </button>
          <button
            type="button"
            class="pdp-v2-btn-buy"
            :disabled="!canPurchase"
            @click="$emit('submit-cart', true)"
          >
            立即购买（生成自提码）
          </button>
          <button type="button" class="pdp-v2-btn-ai" @click="$emit('ask-ai')">
            <Icon name="sparkles" :size="15" />
            <span>问AI搭配建议</span>
          </button>
        </div>

        <div class="pdp-v2-assurance-row" aria-label="服务保障">
          <span><Icon name="check" :size="13" />校内现货</span>
          <span><Icon name="check" :size="13" />凭码秒取</span>
          <span><Icon name="check" :size="13" />实时库存</span>
          <span><Icon name="check" :size="13" />到店可取</span>
        </div>
      </div>

      <!-- 右栏插槽：所属门店卡片 + 校园热销排行 Top 3 -->
      <aside v-if="$slots.sidebar" class="pdp-v2-hero-sidebar" aria-label="门店与校园热销排行">
        <slot name="sidebar" />
      </aside>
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
