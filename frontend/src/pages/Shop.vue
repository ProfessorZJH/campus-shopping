<script>
import UiPagination from '../components/UiPagination.vue';
import StatusPanel from '../components/StatusPanel.vue';
import { safeDecodeId, priceSku } from '../services/page-utils.js';
import ConsumerShell from '../components/ConsumerShell.vue';
import ProductImage from '../components/ProductImage.vue';
import { api, query } from '../services/api.js';
import { designTheme } from '../services/design-theme.js';
import { store, go, money, skuOf, available, preview } from '../services/store.js';
import { ref, computed, onMounted, onUnmounted, watch } from 'vue';

function splitPrice(cent) {
  const formatted = money(cent).replace(/^¥/, '');
  const dot = formatted.indexOf('.');
  if (dot < 0) return { int: formatted, dec: '' };
  return { int: formatted.slice(0, dot), dec: formatted.slice(dot) };
}

export default {
  name: 'Shop',
  components: { ConsumerShell, ProductImage, UiPagination, StatusPanel },
  setup() {
    const merchant = ref(null),
      products = ref([]),
      error = ref(''),
      loading = ref(false),
      page = ref(1),
      hasNext = ref(false),
      activeCategory = ref('');
    const consumerMode = computed(() => designTheme.consumer || 'taobao');
    const id = computed(() =>
      safeDecodeId(store.route.split('?')[0].slice('/shops/'.length).split('/')[0] || ''),
    );
    let loadVersion = 0;

    async function load() {
      const stamp = ++loadVersion,
        current = id.value,
        currentPage = page.value;
      const valid = () =>
        stamp === loadVersion && current === id.value && currentPage === page.value;
      error.value = '';
      loading.value = true;
      if (merchant.value?.merchantId !== current) merchant.value = null;
      products.value = [];
      hasNext.value = false;
      try {
        if (preview) {
          merchant.value = store.merchants.find((m) => m.merchantId === current) || null;
          const all = store.products.filter(
            (p) => p.merchantId === current && p.status === 'PUBLISHED',
          );
          products.value = all.slice((currentPage - 1) * 12, currentPage * 12);
          hasNext.value = all.length > currentPage * 12;
        } else {
          const [m, p] = await Promise.all([
            merchant.value
              ? Promise.resolve(merchant.value)
              : api('/merchants/public/' + encodeURIComponent(current)),
            api('/products/page' + query({ merchantId: current, page: currentPage, size: 12 })),
          ]);
          if (!valid()) return;
          merchant.value = m;
          products.value = p?.items || [];
          hasNext.value = !!p?.hasNext;
        }
      } catch (e) {
        if (valid()) error.value = e.message;
      } finally {
        if (valid()) loading.value = false;
      }
    }

    onMounted(load);
    onUnmounted(() => ++loadVersion);
    watch(page, load);

    const shopCategories = computed(() => {
      const seen = new Map();
      for (const p of products.value) {
        const code = String(p?.categoryCode || '').trim();
        if (!code || seen.has(code)) continue;
        const name = store.categories.find((c) => c.code === code)?.name || code;
        seen.set(code, name);
      }
      return [...seen.entries()].map(([code, name]) => ({ code, name }));
    });

    const filteredProducts = computed(() => {
      if (!activeCategory.value) return products.value;
      return products.value.filter((p) => p.categoryCode === activeCategory.value);
    });

    const shopAddressLine = computed(() => {
      const m = merchant.value;
      if (!m) return '';
      const sn = String(m.storeName || '').trim();
      const loc = String(m.location || '').trim();
      const snCore = sn.replace(/店$/, '');
      if (snCore && loc && loc.includes(snCore)) return loc;
      return [sn, loc].filter(Boolean).join(' · ');
    });

    const productCards = computed(() =>
      filteredProducts.value.map((p) => {
        const chosenSku = priceSku(p) || skuOf(p);
        return {
          product: p,
          spec: chosenSku?.specKey || '标准装',
          price: splitPrice(chosenSku?.priceCent),
        };
      }),
    );

    return {
      merchant,
      products,
      filteredProducts,
      shopCategories,
      activeCategory,
      shopAddressLine,
      productCards,
      error,
      loading,
      page,
      hasNext,
      consumerMode,
      go,
      money,
      splitPrice,
      skuOf,
      available,
      priceSku,
      load,
    };
  },
};
</script>

<template>
  <ConsumerShell active="home">
    <div class="mobile-page-top">
      <button aria-label="返回" @click="go('/')"><Icon name="arrowLeft" /></button>
      <b>{{ merchant?.name || '门店主页' }}</b>
      <span></span>
    </div>

    <nav class="mall-breadcrumb">
      <button type="button" @click="go('/')">首页</button>
      <span class="crumb-sep">&gt;</span>
      <strong>{{ merchant?.name || '门店主页' }}</strong>
    </nav>

    <div v-if="error" class="detail-error-state">
      <StatusPanel
        state="error"
        :message="error"
        action-label="重新加载"
        :busy="loading"
        @retry="load"
      />
      <div class="detail-error-actions">
        <button type="button" class="outline-button" @click="go('/')">返回首页</button>
      </div>
    </div>

    <template v-if="merchant">
      <section class="shop-hero meituan-shop-banner is-unified">
        <ProductImage
          v-if="merchant.imageUrl"
          class="shop-hero-image"
          :src="merchant.imageUrl"
          :alt="merchant.name + '门店图片'"
        />
        <span v-else class="merchant-logo shop-hero-fallback"
          ><Icon name="store" :size="28"
        /></span>
        <div class="meituan-shop-main shop-intro">
          <div class="shop-hero-badges">
            <span class="shop-verified-pill"><Icon name="shield" :size="12" />校内自提门店</span>
            <span class="shop-sla-pill"
              ><Icon name="clock" :size="12" />{{
                merchant.businessHours || '营业时间未填写'
              }}</span
            >
            <span class="shop-sla-pill is-green">5 分钟即取</span>
          </div>
          <h1>{{ merchant.name }}</h1>
          <p v-if="shopAddressLine" class="shop-hero-loc">
            <Icon name="pin" :size="14" /> {{ shopAddressLine }}
          </p>
          <p class="shop-hero-desc" :class="{ 'muted-short': !merchant.description }">
            {{ merchant.description || '门店介绍未填写' }}
          </p>
        </div>
        <div class="shop-hero-stats" aria-label="门店概况">
          <div class="shop-hero-stat">
            <strong>{{ products.length }}</strong>
            <span>在售现货</span>
          </div>
          <div class="shop-hero-stat">
            <strong>0元</strong>
            <span>自提运费</span>
          </div>
        </div>
      </section>

      <div class="detail-section-head shop-shelf-head">
        <h2>店内商品 ({{ filteredProducts.length }})</h2>
        <div
          v-if="shopCategories.length > 1"
          class="shop-cat-pills"
          role="tablist"
          aria-label="店内分类"
        >
          <button
            type="button"
            class="shop-cat-pill"
            :class="{ active: !activeCategory }"
            @click="activeCategory = ''"
          >
            全部
          </button>
          <button
            v-for="cat in shopCategories"
            :key="cat.code"
            type="button"
            class="shop-cat-pill"
            :class="{ active: activeCategory === cat.code }"
            @click="activeCategory = cat.code"
          >
            {{ cat.name }}
          </button>
        </div>
      </div>

      <div v-if="loading" class="ui-skeleton-grid" role="status" aria-label="正在加载商品">
        <div v-for="n in 8" :key="'shop-sk-' + n" class="ui-skeleton-card">
          <span class="ui-skeleton ui-skeleton-media"></span>
          <span class="ui-skeleton ui-skeleton-line"></span>
          <span class="ui-skeleton ui-skeleton-price"></span>
        </div>
      </div>

      <div
        :class="[
          'shop-product-grid',
          'grid-' + consumerMode,
          { 'is-four-col': productCards.length <= 4 },
        ]"
      >
        <button
          v-for="card in productCards"
          :key="card.product.productId"
          :class="['shop-product-card', 'card-' + consumerMode]"
          @click="go('/product/' + encodeURIComponent(card.product.productId))"
        >
          <div class="shop-card-photo">
            <ProductImage :src="card.product.imageUrl" :alt="card.product.title" />
          </div>
          <strong>{{ card.product.title }}</strong>
          <div class="shop-card-meta-row">
            <small>{{ card.spec }}</small>
            <span v-if="available(card.product) > 0" class="shop-card-stock">
              余{{ available(card.product) }}件
            </span>
          </div>
          <div class="shop-card-bottom">
            <span class="rtl-price">
              <em class="yen">¥</em><b class="int">{{ card.price.int }}</b
              ><i v-if="card.price.dec" class="dec">{{ card.price.dec }}</i>
            </span>
            <em class="shop-card-plus">+ 选购</em>
          </div>
        </button>
      </div>

      <StatusPanel
        v-if="!filteredProducts.length && !loading && !error"
        state="empty"
        message="暂无在售商品"
      />
      <UiPagination
        v-if="page > 1 || hasNext"
        class="shop-pagination"
        :page="page"
        :has-next="hasNext"
        :busy="loading"
        @previous="page--"
        @next="page++"
      />
    </template>
    <StatusPanel v-else-if="loading" state="loading" message="正在加载商户…" />
  </ConsumerShell>
</template>
