<script lang="ts">
import { money } from '../services/store.js';

export type CampusDaypartCode = 'MORNING' | 'NOON' | 'AFTERNOON' | 'NIGHT';

export interface CampusDaypartScene {
  code: CampusDaypartCode;
  label: string;
  headline: string;
  suggestedKeyword: string;
  categoryCode: string;
}

export interface HeroBannerScene {
  tag: string;
  title: string;
  sub: string;
  cta: string;
  categoryCode?: string;
  keyword?: string;
  img: string;
}

export interface DiscoverySkuItem {
  skuId?: string;
  status?: string;
  available?: number;
  priceCent?: number;
}

export interface DiscoveryProductItem {
  productId: string;
  title: string;
  imageUrl?: string;
  merchantId?: string;
  skus?: DiscoverySkuItem[];
}

export interface DiscoveryHomePayload {
  hotKeywords?: string[];
  recommendedProducts?: DiscoveryProductItem[];
  hotProducts?: DiscoveryProductItem[];
  recentProducts?: DiscoveryProductItem[];
  favoriteProductIds?: string[];
}

export interface CategoryNavItem {
  code: string;
  name: string;
  image?: string;
  active?: boolean;
}

export interface StoreNavItem {
  merchantId: string;
  name: string;
  storeName?: string;
  location?: string;
  imageUrl?: string;
  image?: string;
  status?: string;
}

export const STATIC_CATEGORY_ART: Record<string, string> = {
  food: './images/category-snacks.webp',
  drink: './images/category-drinks.webp',
  beverage: './images/category-drinks.webp',
  fruit: './images/category-fruit.webp',
  stationery: './images/category-stationery.webp',
  daily: './images/category-daily.webp',
  dormitory: './images/category-daily.webp',
  digital: './images/category-digital.webp',
};

export const CATEGORY_SUB_KEYWORDS: Record<string, string> = {
  drink: '冰拿铁 · 乌龙茶',
  beverage: '冰拿铁 · 乌龙茶',
  fruit: '草莓杯 · 脐橙',
  food: '豚骨面 · 坚果',
  stationery: '中性笔 · 活页本',
  daily: '抽纸 · 护眼灯',
  dormitory: '抽纸 · 护眼灯',
  digital: '降噪耳机 · 快充',
};

export const STORE_PHOTOS = [
  './images/store-campus-hub.jpg',
  './images/store-library-cafe.jpg',
  './images/store-dorm-mart.jpg',
  './images/store-fruit-bar.jpg',
];

export interface CampusSceneCard {
  code: string;
  title: string;
  subtitle: string;
  categoryCode: string;
  tone: 'amber' | 'lavender' | 'sky' | 'peach';
  img: string;
  aiPrompt: string;
}

export const CAMPUS_SCENE_CARDS: CampusSceneCard[] = [
  {
    code: 'morning-coffee',
    title: '早八咖啡提神',
    subtitle: '冰拿铁与低糖茶饮现货',
    categoryCode: 'drink',
    tone: 'amber',
    img: './images/prod-iced-latte.jpg',
    aiPrompt: '预算20元以内，帮我搭一份早课提神饮品，要校内有货的',
  },
  {
    code: 'night-snack',
    title: '深夜食堂夜宵',
    subtitle: '熬夜充能 · 泡面速食自提',
    categoryCode: 'food',
    tone: 'lavender',
    img: './images/prod-instant-noodles.jpg',
    aiPrompt: '预算25元以内，帮我搭配一份宿舍夜宵，要泡面和无糖乌龙茶',
  },
  {
    code: 'exam-kit',
    title: '考试急救文具',
    subtitle: '考场必备 · 中性笔活页本',
    categoryCode: 'stationery',
    tone: 'sky',
    img: './images/prod-gel-pens.jpg',
    aiPrompt: '预算35元以内，帮我配齐考试要用的中性笔和活页笔记本',
  },
  {
    code: 'fresh-fruit',
    title: '鲜切水果VC',
    subtitle: '当日现切 · 课间鲜果杯',
    categoryCode: 'fruit',
    tone: 'peach',
    img: './images/prod-fruit-cup.jpg',
    aiPrompt: '推荐一份校内当日现切鲜果杯，预算20元以内',
  },
];

export function resolveSceneMinPriceCent(
  products: Array<{ categoryCode?: string; skus?: DiscoverySkuItem[] }> | null | undefined,
  categoryCode: string,
): number {
  if (!Array.isArray(products) || !categoryCode) return 0;
  let min = 0;
  for (const p of products) {
    if (p?.categoryCode !== categoryCode) continue;
    const skus = Array.isArray(p?.skus) ? p.skus : [];
    for (const s of skus) {
      if (s?.status !== 'ACTIVE' || Number(s?.available) <= 0) continue;
      const price = Number(s?.priceCent);
      if (Number.isFinite(price) && price > 0 && (min === 0 || price < min)) {
        min = price;
      }
    }
  }
  return min;
}

export function resolveSceneInStockCount(
  products: Array<{ categoryCode?: string; skus?: DiscoverySkuItem[] }> | null | undefined,
  categoryCode: string,
): number {
  if (!Array.isArray(products) || !categoryCode) return 0;
  return products.filter(
    (p) =>
      p?.categoryCode === categoryCode &&
      Array.isArray(p?.skus) &&
      p.skus.some((s) => s?.status === 'ACTIVE' && Number(s?.available) > 0),
  ).length;
}

export const CAMPUS_AI_QUICK_PROMPTS: Array<{ label: string; prompt: string }> = [
  {
    label: '25元夜宵组合',
    prompt: '预算25元以内，帮我搭配一份夜宵，要泡面和无糖乌龙茶',
  },
  {
    label: '35元考试文具',
    prompt: '预算35元以内，帮我配齐考试要用的中性笔和活页笔记本',
  },
  {
    label: '100元内降噪耳机',
    prompt: '100元以内推荐一款自习室用的蓝牙耳机，要最划算有货的',
  },
  {
    label: '自提与未取退款',
    prompt: '到店自提怎么取货？如果临时去不了怎么退款？',
  },
];

export const HERO_BANNERS: HeroBannerScene[] = [
  {
    tag: '校园鲜饮节',
    title: '冰萃拿铁与鲜切果杯',
    sub: '下课顺路 5 分钟即取 · 校内门店现做现货',
    cta: '立即选购',
    categoryCode: 'drink',
    img: './images/hero-campus-fresh.jpg',
  },
  {
    tag: '自习装备季',
    title: '护眼台灯与降噪耳机',
    sub: '图书馆与宿舍专享 · 校内自提免运费',
    cta: '去看看',
    categoryCode: 'stationery',
    img: './images/hero-campus-study.jpg',
  },
];

export function resolveCampusDaypart(hourOrDate?: number | Date): CampusDaypartScene {
  let hour: number;
  if (hourOrDate instanceof Date) {
    hour = hourOrDate.getHours();
  } else if (typeof hourOrDate === 'number' && Number.isFinite(hourOrDate)) {
    hour = ((Math.floor(hourOrDate) % 24) + 24) % 24;
  } else {
    hour = new Date().getHours();
  }

  if (hour >= 5 && hour < 11) {
    return {
      code: 'MORNING',
      label: '早课补给时段',
      headline: '热饮鲜奶与早餐烘焙现已备齐，课前顺路免排队自提',
      suggestedKeyword: '纯牛奶',
      categoryCode: 'drink',
    };
  }
  if (hour >= 11 && hour < 14) {
    return {
      code: 'NOON',
      label: '午间鲜食时段',
      headline: '冰镇乌龙茶与现切鲜果杯热销中，支持下课即取',
      suggestedKeyword: '果切',
      categoryCode: 'fruit',
    };
  }
  if (hour >= 14 && hour < 19) {
    return {
      code: 'AFTERNOON',
      label: '自习下午茶时段',
      headline: '图书馆自习文具与低糖茶饮充足在售，随时补给',
      suggestedKeyword: '乌龙茶',
      categoryCode: 'stationery',
    };
  }
  return {
    code: 'NIGHT',
    label: '宿舍夜间补给',
    headline: '夜宵速食与宿舍日用现货锁库，晚归凭码快速核销',
    suggestedKeyword: '泡面',
    categoryCode: 'food',
  };
}

export function categorySubKeywords(category?: { code?: string } | null): string {
  const code = category?.code || '';
  return CATEGORY_SUB_KEYWORDS[code] || '现货 · 极速自提';
}

export function resolveCategoryArt(category?: { code?: string; image?: string } | null): string {
  if (category?.image) return category.image;
  const code = category?.code || '';
  return STATIC_CATEGORY_ART[code] || './images/category-snacks.webp';
}

export function resolveStorePhoto(
  merchant?: { imageUrl?: string; image?: string } | null,
  index = 0,
): string {
  if (merchant?.imageUrl) return merchant.imageUrl;
  if (merchant?.image) return merchant.image;
  const safeIdx = Math.abs(Math.trunc(Number(index) || 0)) % STORE_PHOTOS.length;
  return STORE_PHOTOS[safeIdx];
}

export function discoveryMinPriceCent(product?: { skus?: DiscoverySkuItem[] } | null): number {
  const skus = Array.isArray(product?.skus) ? product.skus : [];
  const inStockActive = skus
    .filter(
      (s) =>
        s?.status === 'ACTIVE' && Number(s?.available) > 0 && Number.isFinite(Number(s?.priceCent)),
    )
    .map((s) => Number(s.priceCent));
  if (inStockActive.length > 0) return Math.min(...inStockActive);

  const anyActive = skus
    .filter((s) => s?.status === 'ACTIVE' && Number.isFinite(Number(s?.priceCent)))
    .map((s) => Number(s.priceCent));
  if (anyActive.length > 0) return Math.min(...anyActive);

  const anySku = skus
    .filter((s) => Number.isFinite(Number(s?.priceCent)))
    .map((s) => Number(s.priceCent));
  return anySku.length > 0 ? Math.min(...anySku) : 0;
}

export function normalizeDiscoveryFloors(
  discovery: unknown,
): Array<{ title: string; items: DiscoveryProductItem[] }> {
  if (!discovery || typeof discovery !== 'object') return [];
  const payload = discovery as Record<string, unknown>;
  const sanitizeList = (raw: unknown): DiscoveryProductItem[] => {
    if (!Array.isArray(raw)) return [];
    return raw.filter(
      (item): item is DiscoveryProductItem =>
        Boolean(item) &&
        typeof item === 'object' &&
        typeof (item as { productId?: unknown }).productId === 'string' &&
        Boolean((item as { productId: string }).productId.trim()),
    );
  };

  const candidates = [
    { title: '猜你喜欢', items: sanitizeList(payload.recommendedProducts) },
    { title: '校园热销榜', items: sanitizeList(payload.hotProducts) },
  ];
  return candidates.filter((floor) => floor.items.length > 0);
}
</script>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import ProductImage from './ProductImage.vue';
import { pathId } from '../services/page-utils.js';
import { go } from '../services/store.js';
import { designTheme } from '../services/design-theme.js';
import { AUTH_PROMPTS, openAuthModal } from '../services/auth-prompt';

const props = withDefaults(
  defineProps<{
    consumerMode: string;
    categories: CategoryNavItem[];
    shops: StoreNavItem[];
    products?: Array<DiscoveryProductItem & { categoryCode?: string }>;
    seckillProducts: DiscoveryProductItem[];
    category: string;
    merchant: string;
    discovery: DiscoveryHomePayload | null;
    showDiscoveryFloors: boolean;
    renderDiscoveryFloorsInline?: boolean;
    preview: boolean;
    user: { userId?: string; username?: string; displayName?: string } | null;
    cartCount?: number;
    cardPriceCent: (product: DiscoveryProductItem) => number | undefined;
  }>(),
  {
    products: () => [],
    cartCount: 0,
    renderDiscoveryFloorsInline: false,
  },
);

function navigateProtected(path: string, reason: string) {
  if (props.preview || props.user) {
    go(path);
    return;
  }
  openAuthModal({
    reason,
    onSuccess: () => {
      go(path);
    },
  });
}

const emit = defineEmits<{
  'select-category': [code: string];
  'toggle-merchant': [merchantId: string];
  'clear-merchant': [];
  'reset-channel': [];
  'trigger-banner': [banner: { categoryCode?: string; keyword?: string }];
  'trigger-seckill-sort': [];
  'open-quick-detail': [product: DiscoveryProductItem];
  'open-login': [];
}>();

const banners = HERO_BANNERS;
const bannerIdx = ref(0);
const aiDraft = ref('');
const quickPrompts = CAMPUS_AI_QUICK_PROMPTS;
let bannerTimer: ReturnType<typeof setInterval> | null = null;

const sceneCards = CAMPUS_SCENE_CARDS;
const daypart = computed(() => resolveCampusDaypart());

const daypartAiPrompt = computed(() => {
  const code = daypart.value.code;
  if (code === 'MORNING') return '预算20元以内，帮我搭一份早课提神咖啡和鲜奶早餐';
  if (code === 'NOON') return '预算25元以内，帮我搭一份午间冰饮和鲜切水果';
  if (code === 'AFTERNOON') return '预算35元以内，帮我配齐图书馆自习文具和无糖茶饮';
  return '预算25元以内，帮我搭配一份宿舍夜宵，要泡面和无糖乌龙茶';
});

const discoveryCatalogPool = computed(() => {
  const seen = new Set<string>();
  const list: Array<DiscoveryProductItem & { categoryCode?: string }> = [];
  const pushAll = (source?: Array<DiscoveryProductItem & { categoryCode?: string }>) => {
    for (const p of Array.isArray(source) ? source : []) {
      if (!p?.productId || seen.has(p.productId)) continue;
      seen.add(p.productId);
      list.push(p);
    }
  };
  pushAll(props.products);
  pushAll(props.discovery?.hotProducts as Array<DiscoveryProductItem & { categoryCode?: string }>);
  pushAll(
    props.discovery?.recommendedProducts as Array<DiscoveryProductItem & { categoryCode?: string }>,
  );
  pushAll(
    props.discovery?.recentProducts as Array<DiscoveryProductItem & { categoryCode?: string }>,
  );
  return list;
});

function scenePriceText(categoryCode: string): string {
  const cent = resolveSceneMinPriceCent(discoveryCatalogPool.value, categoryCode);
  return cent > 0 ? '¥' + (cent / 100).toFixed(2) + '起' : '现货自提';
}

function sceneCountText(categoryCode: string): string {
  const cnt = resolveSceneInStockCount(discoveryCatalogPool.value, categoryCode);
  return cnt > 0 ? cnt + '款现货' : '';
}

const topValueProducts = computed(() => {
  const list = discoveryCatalogPool.value
    .filter(
      (p) =>
        Array.isArray(p?.skus) &&
        p.skus.some((s) => s?.status === 'ACTIVE' && Number(s?.available) > 0),
    )
    .map((p) => {
      const minCent = Math.min(
        ...(p.skus || [])
          .filter(
            (s) => s?.status === 'ACTIVE' && Number(s?.available) > 0 && Number(s?.priceCent) > 0,
          )
          .map((s) => Number(s.priceCent)),
      );
      return { product: p, minCent };
    })
    .filter((entry) => Number.isFinite(entry.minCent) && entry.minCent > 0)
    .sort((a, b) => a.minCent - b.minCent);
  return list.slice(0, 4);
});

const greetingTitle = computed(() => {
  const code = daypart.value.code;
  if (code === 'MORNING') return '上午好';
  if (code === 'NOON') return '中午好';
  if (code === 'AFTERNOON') return '下午好';
  return '晚上好';
});

const userGreeting = computed(() => props.user?.displayName || props.user?.username || '同学你好');

const userInitial = computed(() =>
  (props.user?.displayName || props.user?.username || 'Hi').slice(0, 1).toUpperCase(),
);

const discoveryFloors = computed(() =>
  props.renderDiscoveryFloorsInline && props.showDiscoveryFloors
    ? normalizeDiscoveryFloors(props.discovery)
    : [],
);

function launchAiGuide(promptText?: string) {
  const clean = String(promptText ?? aiDraft.value ?? '').trim();
  if (clean) {
    designTheme.aiPromptDraft = clean;
    designTheme.aiAutoSubmit = true;
    aiDraft.value = '';
  }
  go('/ai');
}

function prevBanner() {
  bannerIdx.value = (bannerIdx.value + banners.length - 1) % banners.length;
}

function nextBanner() {
  bannerIdx.value = (bannerIdx.value + 1) % banners.length;
}

onMounted(() => {
  if (!props.preview && typeof window !== 'undefined' && !window.__contractApi) {
    bannerTimer = setInterval(() => {
      bannerIdx.value = (bannerIdx.value + 1) % banners.length;
    }, 5600);
  }
});

onUnmounted(() => {
  if (bannerTimer) {
    clearInterval(bannerTimer);
    bannerTimer = null;
  }
});
</script>

<template>
  <!-- ==================== 默认淘宝 2025 PC 通透 Bento 首屏（左分类 + 中AI焦点&实惠4图&4场景 + 右问候卡片） ==================== -->
  <section
    v-if="consumerMode === 'taobao'"
    class="tb25-bento-stage campus-command-bar"
    aria-label="校园即时零售导览"
  >
    <!-- 左栏：无边框浅灰校园分类导航（对齐 taobao.com 左侧栏） -->
    <aside class="tb25-cat-rail" aria-label="校内快捷分类">
      <button type="button" class="tb25-cat-promo" @click="emit('reset-channel')">
        <Icon name="flame" :size="14" />
        <span>全部分类</span>
      </button>
      <div class="tb25-cat-list">
        <button
          v-for="c in categories"
          :key="'rail-cat-' + c.code"
          type="button"
          class="tb25-cat-row"
          :class="{ active: category === c.code }"
          @click="emit('select-category', c.code)"
        >
          <span class="tb25-cat-name">{{ c.name }}</span>
        </button>
      </div>
      <div v-if="shops.length" class="tb25-rail-stores" aria-label="校内自提门店">
        <div class="tb25-rail-stores-head">
          <span>校内自提门店</span>
          <button
            v-if="merchant"
            type="button"
            class="tb25-rail-clear"
            @click="emit('clear-merchant')"
          >
            全部
          </button>
        </div>
        <div class="tb25-rail-store-list">
          <button
            v-for="m in shops"
            :key="'rail-m-' + m.merchantId"
            type="button"
            class="tb25-rail-store-btn merchant-card"
            :class="{ active: merchant === m.merchantId }"
            @click="emit('toggle-merchant', m.merchantId)"
          >
            <Icon name="pin" :size="12" />
            <span>{{ m.name }}</span>
          </button>
        </div>
      </div>
    </aside>

    <!-- 中栏：上行（AI 导购焦点卡 + 4 图实惠现货卡）+ 下行（4 张校园场景卡） -->
    <div class="tb25-center-bento">
      <div class="tb25-center-top">
        <div class="tb25-ai-hero hero-shopping">
          <div class="tb25-ai-hero-top">
            <span class="tb25-ai-hero-tag hero-title">AI 导购</span>
            <span class="tb25-ai-hero-daypart">{{ daypart.label }}</span>
          </div>
          <h2>说出预算，AI 帮你挑齐校内现货</h2>
          <form class="tb25-ai-hero-form" @submit.prevent="launchAiGuide()">
            <input
              v-model="aiDraft"
              type="text"
              placeholder="试试：25元搭夜宵 / 35元考试文具"
              aria-label="向 AI 导购描述预算和需求"
            />
            <button type="submit">问 AI</button>
          </form>
        </div>

        <div class="tb25-value-card">
          <div class="tb25-value-head">
            <strong>校内实惠</strong>
            <span class="tb25-value-pill">低价精选</span>
          </div>
          <div class="tb25-value-grid">
            <button
              v-for="entry in topValueProducts"
              :key="'val-' + entry.product.productId"
              type="button"
              class="tb25-value-item"
              @click="emit('open-quick-detail', entry.product)"
            >
              <div class="tb25-value-thumb">
                <ProductImage :src="entry.product.imageUrl" :alt="entry.product.title" />
              </div>
              <span class="tb25-price-pill">¥{{ (entry.minCent / 100).toFixed(2) }}</span>
            </button>
          </div>
        </div>
      </div>

      <div class="tb25-center-bottom" aria-label="校园场景推荐">
        <article
          v-for="scene in sceneCards"
          :key="scene.code"
          class="tb25-scene-tile"
          :class="{ active: category === scene.categoryCode }"
          @click="emit('select-category', scene.categoryCode)"
        >
          <div class="tb25-scene-head">
            <strong>{{ scene.title }}</strong>
            <span v-if="sceneCountText(scene.categoryCode)" class="tb25-scene-tag">{{
              sceneCountText(scene.categoryCode)
            }}</span>
          </div>
          <div class="tb25-scene-thumb">
            <ProductImage :src="scene.img" :alt="scene.title" />
          </div>
          <span class="tb25-price-pill">{{ scenePriceText(scene.categoryCode) }}</span>
        </article>
      </div>
    </div>

    <!-- 右栏：淘宝 2025 经典「上午好 / 登录 / 快捷入口」无边框浅灰卡片 -->
    <aside class="tb25-user-card" aria-label="快捷入口">
      <div class="tb25-user-top">
        <span class="tb25-user-avatar">{{ userInitial }}</span>
        <div class="tb25-user-copy">
          <strong>{{ greetingTitle }}</strong>
          <small>{{ user ? userGreeting : '登录享更多精彩' }}</small>
        </div>
      </div>
      <button
        v-if="!user && !preview"
        type="button"
        class="tb25-user-cta"
        @click="emit('open-login')"
      >
        立即登录
      </button>
      <button
        v-else
        type="button"
        class="tb25-user-cta"
        @click="navigateProtected('/orders', AUTH_PROMPTS.navOrders)"
      >
        <Icon name="qrCode" :size="14" />
        <span>查看我的自提码</span>
      </button>

      <div class="tb25-user-shortcuts">
        <button type="button" @click="navigateProtected('/orders', AUTH_PROMPTS.navOrders)">
          <Icon name="order" :size="18" />
          <span>订单</span>
        </button>
        <button type="button" @click="navigateProtected('/cart', AUTH_PROMPTS.navCart)">
          <Icon name="cart" :size="18" />
          <span>购物车</span>
        </button>
        <button type="button" @click="navigateProtected('/account', AUTH_PROMPTS.navAccount)">
          <Icon name="heart" :size="18" />
          <span>收藏</span>
        </button>
        <button type="button" @click="go('/ai')">
          <Icon name="sparkles" :size="18" />
          <span>AI 导购</span>
        </button>
      </div>

      <div class="tb25-user-tip-box is-assurance">
        <div class="tb25-user-tip-copy">
          <strong>校内极速自提保障</strong>
          <small>5 分钟备好 · 未取随时退</small>
        </div>
        <button type="button" class="tb25-user-tip-btn" @click="emit('reset-channel')">
          逛现货
        </button>
      </div>
    </aside>
  </section>

  <!-- ==================== REPLICA 2：京东 PC 版 ==================== -->
  <template v-else-if="consumerMode === 'jd'">
    <section class="jd-hero-stage" aria-label="京东风格精选首屏">
      <aside class="jd-cat-sidebar" aria-label="商品分类">
        <button
          v-for="c in categories"
          :key="'jd-' + c.code"
          type="button"
          class="jd-cat-row category-item"
          :class="{ categoryActive: category === c.code }"
          @click="emit('select-category', c.code)"
        >
          <strong>{{ c.name }}</strong>
          <span class="jd-cat-slash" aria-hidden="true">/</span>
          <small>{{ categorySubKeywords(c) }}</small>
        </button>
      </aside>

      <div class="home-scene-banner jd-carousel">
        <img
          class="hero-banner-photo"
          :src="banners[bannerIdx].img"
          :alt="banners[bannerIdx].title"
          @click="emit('trigger-banner', banners[bannerIdx])"
        />
        <button
          type="button"
          class="jd-half-arrow is-prev"
          aria-label="上一张横幅"
          @click="prevBanner"
        >
          ‹
        </button>
        <button
          type="button"
          class="jd-half-arrow is-next"
          aria-label="下一张横幅"
          @click="nextBanner"
        >
          ›
        </button>
        <div class="scene-banner-copy">
          <span class="carousel-scene-tag">{{ banners[bannerIdx].tag }}</span>
          <h2>{{ banners[bannerIdx].title }}</h2>
          <p>{{ banners[bannerIdx].sub }}</p>
          <div class="carousel-actions">
            <button
              type="button"
              class="carousel-cta-btn"
              @click="emit('trigger-banner', banners[bannerIdx])"
            >
              {{ banners[bannerIdx].cta }} <Icon name="chevronRight" :size="13" />
            </button>
            <div class="carousel-dots" role="tablist" aria-label="场景切换">
              <button
                v-for="(b, bi) in banners"
                :key="b.title"
                type="button"
                class="carousel-dot"
                :class="{ active: bi === bannerIdx }"
                :aria-label="'场景' + (bi + 1)"
                @click="bannerIdx = bi"
              ></button>
            </div>
          </div>
        </div>
      </div>

      <div class="jd-right-panel">
        <div class="jd-user-box">
          <div class="jd-user-top">
            <span class="jd-user-avatar">{{ userInitial }}</span>
            <div>
              <strong>Hi~ {{ userGreeting }}</strong>
              <small>欢迎来到青柠校园自营</small>
            </div>
          </div>
          <div class="jd-user-btns">
            <button
              v-if="!user && !preview"
              type="button"
              class="jd-pill-red"
              @click="emit('open-login')"
            >
              新人登录
            </button>
            <a v-else href="#/orders" class="jd-pill-red" @click.prevent="go('/orders')"
              >查自提单</a
            >
            <a href="#/apply" class="jd-pill-gold" @click.prevent="go('/apply')">商户入驻</a>
          </div>
        </div>

        <div class="jd-news-block">
          <div class="jd-news-head">
            <strong>校园快报</strong>
            <a href="#/orders" @click.prevent="go('/orders')">更多 ›</a>
          </div>
          <ul class="jd-news-list">
            <li><em>热议</em><span>冰萃拿铁与果切杯下课顺路 5 分钟即取</span></li>
            <li><em>保障</em><span>校内自营现货锁库 · 未核销支持随时退</span></li>
          </ul>
        </div>

        <div class="jd-service-grid">
          <button type="button" class="jd-service-tile hero-shopping" @click="go('/ai')">
            <Icon name="sparkles" :size="18" />
            <span class="hero-title">AI 导购</span>
          </button>
          <a href="#/orders" class="jd-service-tile" @click.prevent="go('/orders')">
            <Icon name="qrCode" :size="18" />
            <span>凭码自提</span>
          </a>
          <a href="#/apply" class="jd-service-tile" @click.prevent="go('/apply')">
            <Icon name="store" :size="18" />
            <span>门店直供</span>
          </a>
          <a href="#/orders" class="jd-service-tile" @click.prevent="go('/orders')">
            <Icon name="shield" :size="18" />
            <span>极速售后</span>
          </a>
        </div>
      </div>
    </section>

    <section v-if="seckillProducts.length" class="jd-seckill-row" aria-label="校内秒杀">
      <div class="jd-seckill-crimson" @click="emit('trigger-seckill-sort')">
        <strong>校内秒杀</strong>
        <small>CAMPUS FLASH</small>
        <span class="jd-seckill-bolt"><Icon name="zap" :size="24" /></span>
        <p>校内特惠 · 现货直提</p>
        <div class="jd-clock-boxes" aria-label="极速自提时效">
          <span>15</span><i>:</i><span>00</span><i>:</i><span>即取</span>
        </div>
      </div>
      <div class="jd-seckill-track">
        <div
          v-for="fp in seckillProducts"
          :key="'sk-' + fp.productId"
          class="jd-seckill-tile"
          @click="emit('open-quick-detail', fp)"
        >
          <div class="jd-seckill-photo">
            <ProductImage :src="fp.imageUrl" :alt="fp.title" />
          </div>
          <span class="jd-seckill-title">{{ fp.title }}</span>
          <b class="jd-seckill-price">{{ money(cardPriceCent(fp)) }}</b>
        </div>
      </div>
    </section>

    <section v-if="shops.length" class="jd-store-bar" aria-label="校内自营门店">
      <span class="jd-store-label"><Icon name="store" :size="14" />校内自营好店</span>
      <button
        type="button"
        class="store-pill-chip"
        :class="{ active: !merchant }"
        @click="emit('clear-merchant')"
      >
        全部门店
      </button>
      <button
        v-for="(m, idx) in shops"
        :key="m.merchantId"
        type="button"
        class="store-pill-chip merchant-card"
        :class="{ active: merchant === m.merchantId }"
        @click="emit('toggle-merchant', m.merchantId)"
      >
        <ProductImage class="store-pill-avatar" :src="resolveStorePhoto(m, idx)" alt="" />
        <span>{{ m.name }}</span>
      </button>
      <button
        v-if="merchant"
        type="button"
        class="store-enter-inline"
        @click="go('/shops/' + pathId(merchant))"
      >
        进店主页 <Icon name="chevronRight" :size="12" />
      </button>
    </section>
  </template>

  <!-- ==================== REPLICA 3：小米有品 PC 版 ==================== -->
  <template v-else-if="consumerMode === 'youpin'">
    <section class="yp-hero-stage" aria-label="有品严选首屏">
      <div class="yp-banner-canvas">
        <img
          class="hero-banner-photo"
          :src="banners[bannerIdx].img"
          :alt="banners[bannerIdx].title"
          @click="emit('trigger-banner', banners[bannerIdx])"
        />
        <aside class="yp-cat-overlay" aria-label="有品分类导航">
          <button
            v-for="c in categories"
            :key="'yp-' + c.code"
            type="button"
            class="yp-cat-row category-item"
            :class="{ categoryActive: category === c.code }"
            @click="emit('select-category', c.code)"
          >
            <strong>{{ c.name }}</strong>
            <span class="yp-cat-sub">{{ categorySubKeywords(c) }}</span>
            <Icon name="chevronRight" :size="13" class="yp-cat-arrow" />
          </button>
        </aside>

        <div class="yp-banner-copy">
          <span class="yp-banner-tag">{{ banners[bannerIdx].tag }}</span>
          <h2>{{ banners[bannerIdx].title }}</h2>
          <p>{{ banners[bannerIdx].sub }}</p>
          <div class="carousel-actions">
            <button
              type="button"
              class="yp-banner-cta"
              @click="emit('trigger-banner', banners[bannerIdx])"
            >
              {{ banners[bannerIdx].cta }}
            </button>
            <div class="carousel-dots" role="tablist" aria-label="场景切换">
              <button
                v-for="(b, bi) in banners"
                :key="b.title"
                type="button"
                class="carousel-dot"
                :class="{ active: bi === bannerIdx }"
                :aria-label="'场景' + (bi + 1)"
                @click="bannerIdx = bi"
              ></button>
            </div>
          </div>
        </div>
      </div>
    </section>

    <section class="yp-kingkong-strip" aria-label="有品快捷频道与严选门店">
      <button type="button" class="yp-kingkong-item is-ai hero-shopping" @click="go('/ai')">
        <span class="yp-kingkong-circle yp-ai-medallion"><Icon name="sparkles" :size="22" /></span>
        <strong class="hero-title">AI 导购</strong>
        <small>智能严选配单</small>
      </button>

      <button
        v-for="(m, idx) in shops"
        :key="m.merchantId"
        type="button"
        class="yp-kingkong-item merchant-card"
        :class="{ active: merchant === m.merchantId }"
        @click="emit('toggle-merchant', m.merchantId)"
      >
        <span class="yp-kingkong-circle">
          <ProductImage :src="resolveStorePhoto(m, idx)" :alt="m.name" />
        </span>
        <strong>{{ m.name }}</strong>
        <small>{{ m.storeName || m.location || '校内自提' }}</small>
      </button>

      <button
        v-if="merchant"
        type="button"
        class="yp-kingkong-enter"
        @click="go('/shops/' + pathId(merchant))"
      >
        <span>进入门店主页</span>
        <Icon name="chevronRight" :size="14" />
      </button>
    </section>
  </template>

  <!-- ==================== REPLICA 4：小红书 Web 版 ==================== -->
  <section v-else class="xhs-channel-deck" aria-label="发现频道与筛选">
    <div class="xhs-channel-row">
      <button
        type="button"
        class="xhs-channel-pill"
        :class="{ active: !category && !merchant }"
        @click="emit('reset-channel')"
      >
        推荐
      </button>
      <button
        v-for="c in categories"
        :key="'xhs-' + c.code"
        type="button"
        class="xhs-channel-pill category-item"
        :class="{ categoryActive: category === c.code }"
        @click="emit('select-category', c.code)"
      >
        {{ c.name }}
      </button>
      <button type="button" class="xhs-ai-pill hero-shopping" @click="go('/ai')">
        <Icon name="sparkles" :size="14" />
        <span class="hero-title">AI 导购</span>
      </button>
    </div>

    <div v-if="shops.length" class="xhs-store-row" aria-label="校内门店">
      <button
        type="button"
        class="xhs-store-chip"
        :class="{ active: !merchant }"
        @click="emit('clear-merchant')"
      >
        全部门店
      </button>
      <button
        v-for="(m, idx) in shops"
        :key="m.merchantId"
        type="button"
        class="xhs-store-chip merchant-card"
        :class="{ active: merchant === m.merchantId }"
        @click="emit('toggle-merchant', m.merchantId)"
      >
        <ProductImage class="store-pill-avatar" :src="resolveStorePhoto(m, idx)" alt="" />
        <span>{{ m.name }}</span>
      </button>
      <button
        v-if="merchant"
        type="button"
        class="store-enter-inline"
        @click="go('/shops/' + pathId(merchant))"
      >
        进店主页 <Icon name="chevronRight" :size="12" />
      </button>
    </div>
  </section>

  <!-- 校园分时段导览条（仅非默认模式保留，默认校园模式已内置于首屏 AI 导购条中，避免双层堆叠） -->
  <div
    v-if="showDiscoveryFloors && consumerMode !== 'taobao'"
    class="campus-daypart-strip"
    aria-label="校园时段导览"
  >
    <div class="campus-daypart-main">
      <span class="campus-daypart-badge">
        <Icon name="clock" :size="13" />{{ daypart.label }}
      </span>
      <span class="campus-daypart-copy">{{ daypart.headline }}</span>
    </div>
    <button
      type="button"
      class="campus-daypart-cta"
      @click="emit('trigger-banner', { keyword: daypart.suggestedKeyword })"
    >
      热搜「{{ daypart.suggestedKeyword }}」<Icon name="chevronRight" :size="12" />
    </button>
  </div>

  <!-- 个性化推荐与校园热销榜楼层 -->
  <template v-if="discoveryFloors.length">
    <section
      v-for="floor in discoveryFloors"
      :key="floor.title"
      :aria-label="floor.title"
      class="reco-section"
    >
      <h2>{{ floor.title }}</h2>
      <div :class="['home-product-grid', 'grid-' + consumerMode]">
        <button
          v-for="p in floor.items"
          :key="p.productId"
          type="button"
          class="discovery-product"
          @click="go('/product/' + pathId(p.productId))"
        >
          <div class="home-product-photo"><ProductImage :src="p.imageUrl" alt="" /></div>
          <div class="home-product-info">
            <span>{{ p.title }}</span>
            <b>{{ money(discoveryMinPriceCent(p)) }}</b>
          </div>
        </button>
      </div>
    </section>
  </template>
</template>
