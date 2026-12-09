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
  if (activeSku.value.status !== 'ACTIVE') return '当前规格已下架';
  if (avail <= 0) return '当前规格暂时缺货';
  if (avail <= 10) return `库存紧张 · 当前规格仅剩 ${avail} 件`;
  return `现货充足 · 当前规格剩余 ${avail} 件`;
});

const aiRecommendTags = computed(() => {
  const tags: string[] = [];
  const cat = String(props.product?.categoryCode || '').toLowerCase();
  const storeShort =
    props.product?.merchantStoreName ||
    props.merchant?.storeName ||
    props.product?.merchantName ||
    props.merchant?.name ||
    '校内门店';
  if (cat === 'drink' || cat === 'beverage') {
    tags.push('早八提神优选', `${storeShort}现取`, '支持AI凑单搭配');
  } else if (cat === 'fruit') {
    tags.push('当日鲜果直供', `${storeShort}自提`, '课间VC补给');
  } else if (cat === 'food') {
    tags.push('宿舍夜宵常备', `${storeShort}现货`, '适合预算拼单');
  } else if (cat === 'stationery') {
    tags.push('考试备考必备', `${storeShort}现货`, '即买即取');
  } else if (cat === 'digital') {
    tags.push('自习数码好物', `${storeShort}直取`, '正品保障');
  } else {
    tags.push('校园高频日用', `${storeShort}现货`, '到店凭码即取');
  }
  if ((props.product?.skus || []).filter((s) => s.status === 'ACTIVE').length > 1) {
    tags.push('多规格可选');
  }
  return tags.slice(0, 3);
});

const photoBadgeText = computed(() => {
  if (totalAvailable.value <= 0) return '已售罄';
  if (totalAvailable.value <= 10) return `仅剩 ${totalAvailable.value} 件`;
  return '校内现货 · 自提';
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
      <!-- 左栏：主图画廊 + 悬停缩略图 + 收藏/分享 -->
      <div
        class="detail-gallery-col pdp-v2-gallery"
        role="region"
        aria-roledescription="carousel"
        :aria-label="product.title + ' 商品图片'"
        @keydown="onGalleryKeydown"
      >
        <div
          class="detail-art pdp-v2-main-art"
          @touchstart.passive="onTouchStart"
          @touchend.passive="onTouchEnd"
        >
          <span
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

        <div v-if="detailImages.length > 1" class="detail-image-thumbs pdp-v2-thumbs">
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

      <!-- 中栏：核心选购区（标题 + AI标签 + 淘宝橙渐变价条 + 自提信息 + SKU + 3按钮 + 服务保障） -->
      <div class="detail-buy-col detail-buy-box pdp-v2-buy-col">
        <div class="detail-info pdp-v2-title-box">
          <h1>{{ product.title }}</h1>
          <p v-if="product.description" class="muted-short detail-desc-text">
            {{ product.description }}
          </p>
        </div>

        <div class="pdp-v2-ai-tagbar" aria-label="AI 推荐标签">
          <Icon name="sparkles" :size="14" class="pdp-v2-ai-tag-icon" />
          <span class="pdp-v2-ai-tag-label">AI推荐标签：</span>
          <span class="pdp-v2-ai-tag-values">{{ aiRecommendTags.join(' | ') }}</span>
        </div>

        <div class="pdp-v2-price-banner">
          <div class="pdp-v2-price-top">
            <span class="pdp-v2-price-caption">校园自提价</span>
            <div class="detail-price rtl-price pdp-v2-price-num">
              <em class="yen">¥</em><b class="int">{{ priceParts.int }}</b
              ><i v-if="priceParts.dec" class="dec">{{ priceParts.dec }}</i>
            </div>
            <span v-if="hasHigherSkuOption" class="pdp-v2-price-range">
              至 {{ money(maxActiveSkuPriceCent) }}
            </span>
            <span class="pdp-v2-price-pill">校内自提特惠</span>
          </div>
          <div class="pdp-v2-price-sub">
            <span class="pdp-v2-sub-label">履约权益</span>
            <span class="pdp-v2-sub-copy">
              {{ categoryName ? categoryName + '现货直供 · ' : '' }}免配送费 · 凭 6 位取件码到店秒取
            </span>
          </div>
        </div>

        <div class="pdp-v2-pickup-rows">
          <div class="pdp-v2-meta-row">
            <span class="pdp-v2-meta-label">自提门店</span>
            <div class="pdp-v2-meta-val">
              <button type="button" class="pdp-v2-store-link" @click="$emit('visit-store')">
                {{
                  product.merchantStoreName ||
                  merchant.storeName ||
                  product.merchantName ||
                  merchant.name ||
                  '校内门店'
                }}
              </button>
              <span v-if="product.merchantLocation || merchant.location" class="pdp-v2-meta-muted">
                （{{ product.merchantLocation || merchant.location }}）
              </span>
            </div>
          </div>
          <div class="pdp-v2-meta-row">
            <span class="pdp-v2-meta-label">自提时间</span>
            <div class="pdp-v2-meta-val">
              <span>下单后凭自提码到店即取</span>
              <span class="pdp-v2-meta-muted">
                · 营业时间：{{ merchant.businessHours || '08:00 - 22:00' }}
              </span>
            </div>
          </div>
          <div class="pdp-v2-meta-row">
            <span class="pdp-v2-meta-label">库存状态</span>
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
            <span class="pdp-v2-meta-label">选择规格</span>
            <div class="sku-picker pdp-v2-sku-picker">
              <button
                v-for="s in product.skus"
                :key="s.skuId"
                type="button"
                :class="{ active: activeSku.skuId === s.skuId }"
                :aria-pressed="activeSku.skuId === s.skuId"
                :disabled="busy || s.status !== 'ACTIVE' || Number(s.available) <= 0"
                @click="onSelectSku(s.skuId)"
              >
                <span class="pdp-v2-sku-name">{{ s.specKey }}</span>
                <small v-if="s.status !== 'ACTIVE'" class="sku-state">已下架</small>
                <small v-else-if="Number(s.available) <= 0" class="sku-state">无货</small>
                <small v-else-if="(product.skus || []).length > 1" class="pdp-v2-sku-price">
                  {{ money(s.priceCent) }}
                </small>
              </button>
            </div>
          </div>

          <div class="pdp-v2-sku-row pdp-v2-qty-row">
            <span class="pdp-v2-meta-label">数量</span>
            <div class="quantity-picker pdp-v2-qty-picker">
              <div class="pdp-v2-stepper">
                <button type="button" aria-label="减少" :disabled="busy" @click="onDecreaseQty">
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
              <span class="stock-live-text">库存 {{ activeSku.available || 0 }} 件</span>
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
          <span><Icon name="check" :size="13" />未取可退</span>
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
