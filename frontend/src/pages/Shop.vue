<script>
import UiPagination from '../components/UiPagination.vue';
import StatusPanel from '../components/StatusPanel.vue';
import { safeDecodeId, priceSku } from '../services/page-utils.js';
import ConsumerShell from '../components/ConsumerShell.vue';
import ProductImage from '../components/ProductImage.vue';
import { api, query } from '../services/api.js';
import { designTheme } from '../services/design-theme.js';
import { store, go, money, skuOf, preview } from '../services/store.js';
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
      hasNext = ref(false);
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

    const productCards = computed(() =>
      products.value.map((p) => {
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
      <span>/</span>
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
      <section class="shop-hero meituan-shop-banner">
        <ProductImage
          v-if="merchant.imageUrl"
          class="shop-hero-image"
          :src="merchant.imageUrl"
          :alt="merchant.name + '门店图片'"
        />
        <span v-else class="merchant-logo shop-hero-fallback"
          ><Icon name="store" :size="28"
        /></span>
        <div class="meituan-shop-main">
          <span class="shop-verified-pill"><Icon name="shield" :size="12" />校内自提门店</span>
          <h1>{{ merchant.name }}</h1>
          <p><Icon name="pin" :size="14" /> {{ merchant.storeName }} · {{ merchant.location }}</p>
        </div>
      </section>

      <section class="detail-card shop-intro">
        <div>
          <h2>门店介绍</h2>
          <p v-if="merchant.description">{{ merchant.description }}</p>
          <p v-else class="muted-short">未填写</p>
        </div>
        <div>
          <h2>营业时间</h2>
          <p v-if="merchant.businessHours">{{ merchant.businessHours }}</p>
          <p v-else class="muted-short">未填写</p>
        </div>
      </section>

      <div class="detail-section-head">
        <h2>店内商品 ({{ products.length }})</h2>
      </div>

      <StatusPanel v-if="loading" state="loading" message="正在加载商品…" />

      <div :class="['shop-product-grid', 'grid-' + consumerMode]">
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
          <small>{{ card.spec }}</small>
          <div class="shop-card-bottom">
            <span class="rtl-price">
              <em class="yen">¥</em><b class="int">{{ card.price.int }}</b
              ><i v-if="card.price.dec" class="dec">{{ card.price.dec }}</i>
            </span>
            <em class="shop-card-plus">选购</em>
          </div>
        </button>
      </div>

      <StatusPanel
        v-if="!products.length && !loading && !error"
        state="empty"
        message="暂无在售商品"
      />
      <UiPagination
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
