<script>
import { requestScope } from '../services/request-scope.js';
import ConsumerShell from '../components/ConsumerShell.vue';
import ProductGalleryAndSpecs, {
  resolveDefaultDetailSku,
  splitDetailPrice,
} from '../components/ProductGalleryAndSpecs.vue';
import ProductImage from '../components/ProductImage.vue';
import StatusPanel from '../components/StatusPanel.vue';
import { api } from '../services/api.js';
import {
  store,
  go,
  preview,
  notify,
  skuOf,
  setFavoriteIds,
  updateFavoriteId,
} from '../services/store.js';
import { pathId, safeDecodeId, dateTime, priceSku } from '../services/page-utils.js';
import { ref, computed, onMounted } from 'vue';

const STORE_PHOTOS = [
  './images/store-campus-hub.jpg',
  './images/store-library-cafe.jpg',
  './images/store-dorm-mart.jpg',
  './images/store-fruit-bar.jpg',
];

export default {
  name: 'ProductDetail',
  components: { ConsumerShell, ProductGalleryAndSpecs, ProductImage, StatusPanel },
  setup() {
    const scope = requestScope();
    const product = ref(null),
      shop = ref(null),
      chosen = ref(''),
      count = ref(1),
      busy = ref(false),
      loading = ref(true),
      error = ref(''),
      errorCode = ref(''),
      favorited = ref(false),
      favBusy = ref(false),
      activeSection = ref('detail'),
      detailSectionEl = ref(null),
      reviewsSectionEl = ref(null),
      recoSectionEl = ref(null),
      reviewSummary = ref(null),
      recommendations = ref({ boughtTogether: [], sameStoreHot: [] }),
      soldOutAlternatives = ref([]);
    let favMutationEpoch = 0;

    const id = computed(() => safeDecodeId(store.route.split('?')[0].split('/')[2] || ''));
    const sku = computed(
      () =>
        product.value?.skus?.find((s) => s.skuId === chosen.value) ||
        resolveDefaultDetailSku(product.value),
    );
    const merchant = computed(
      () =>
        store.merchants.find((m) => m.merchantId === product.value?.merchantId) || shop.value || {},
    );
    const merchantPhoto = computed(() => {
      const explicit = merchant.value?.imageUrl || merchant.value?.image;
      if (explicit) return explicit;
      const raw = String(product.value?.merchantId || '');
      let hash = 0;
      for (let i = 0; i < raw.length; i += 1) {
        hash = (hash + raw.charCodeAt(i)) % STORE_PHOTOS.length;
      }
      return STORE_PHOTOS[hash];
    });
    const categoryName = computed(
      () =>
        store.categories.find((c) => c.code === product.value?.categoryCode)?.name || '商品分类',
    );
    const relatedProducts = computed(() => {
      const seen = new Set([product.value?.productId]);
      const combined = [];
      for (const list of [
        recommendations.value?.boughtTogether || [],
        recommendations.value?.sameStoreHot || [],
      ]) {
        for (const item of list) {
          if (!item?.productId || seen.has(item.productId)) continue;
          seen.add(item.productId);
          combined.push(item);
          if (combined.length >= 4) return combined;
        }
      }
      return combined;
    });

    const isSoldOut = computed(() => {
      const skus = product.value?.skus || [];
      return (
        Boolean(product.value) &&
        !skus.some((s) => s.status === 'ACTIVE' && Number(s.available) > 0)
      );
    });

    /** 下架/不存在/网络失败是不同事实，不能都显示成同一条加载错误。 */
    const errorText = computed(() => {
      if (errorCode.value === 'C0001') return '该商品已下架或暂不可售';
      if (errorCode.value === 'G0001') return '商品不存在或已删除';
      if (!errorCode.value || ['NETWORK', 'TIMEOUT', 'RESPONSE'].includes(errorCode.value))
        return '商品加载失败，请检查网络后重试';
      return error.value || '商品加载失败，请重试';
    });

    function jumpSection(sectionKey) {
      activeSection.value = sectionKey;
      const map = {
        detail: detailSectionEl.value,
        reviews: reviewsSectionEl.value,
        reco: recoSectionEl.value,
      };
      map[sectionKey]?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
    }

    async function load() {
      const request = scope.begin();
      const target = id.value;
      product.value = null;
      shop.value = null;
      reviewSummary.value = null;
      recommendations.value = { boughtTogether: [], sameStoreHot: [] };
      soldOutAlternatives.value = [];
      favorited.value = false;
      activeSection.value = 'detail';
      error.value = '';
      errorCode.value = '';
      loading.value = true;
      try {
        if (preview) {
          product.value = store.products.find((p) => p.productId === target) || null;
          if (product.value) {
            recommendations.value = {
              boughtTogether: store.products.filter((p) => p.productId !== target).slice(0, 4),
              sameStoreHot: [],
            };
            const soldOut = !(product.value.skus || []).some(
              (s) => s.status === 'ACTIVE' && Number(s.available) > 0,
            );
            if (soldOut && product.value.categoryCode) {
              soldOutAlternatives.value = store.products
                .filter(
                  (item) =>
                    item.productId !== target &&
                    item.categoryCode === product.value.categoryCode &&
                    (item.skus || []).some((s) => s.status === 'ACTIVE' && Number(s.available) > 0),
                )
                .slice(0, 4);
            }
          }
        } else {
          if (!target) throw Error('无效商品地址');
          const p = await api('/products/' + pathId(target), { signal: request.signal });
          if (request.current()) {
            product.value = p;
            if (p?.merchantId && !store.merchants.some((m) => m.merchantId === p.merchantId)) {
              api('/merchants/public/' + pathId(p.merchantId), { signal: request.signal })
                .then((m) => {
                  if (request.current() && m) shop.value = m;
                })
                .catch(() => {});
            }
            const hasCachedFavs = Boolean(store.user && Array.isArray(store.favoriteIds));
            if (hasCachedFavs) {
              favorited.value = store.favoriteIds.includes(target);
            }
            const favEpoch = favMutationEpoch;
            Promise.all([
              api('/products/' + pathId(target) + '/reviews', { signal: request.signal }).catch(
                () => null,
              ),
              api('/products/' + pathId(target) + '/recommendations', {
                signal: request.signal,
              }).catch(() => null),
              // 登录状态下始终发起单品收藏点查以服务端权威状态为准，避免缓存截断（>100 条）或跨页取消收藏后状态陈旧；
              // 若未覆盖新路径返回 404 则平滑回退（无缓存时回退 /favorites，已有缓存或非 200 保持乐观值）。
              store.user
                ? api('/products/' + encodeURIComponent(target) + '/favorite', {
                    signal: request.signal,
                  })
                    .then((res) => ({ kind: 'status', data: res }))
                    .catch((err) => {
                      if (!hasCachedFavs && err?.status === 404) {
                        return api('/favorites', { signal: request.signal })
                          .then((list) => ({ kind: 'list', data: list }))
                          .catch(() => null);
                      }
                      return null;
                    })
                : Promise.resolve(null),
            ]).then(([rev, rec, favResult]) => {
              if (!request.current()) return;
              if (rev) reviewSummary.value = rev;
              if (rec) recommendations.value = rec;
              if (favEpoch !== favMutationEpoch) return;
              if (favResult?.kind === 'status' && typeof favResult.data?.favorited === 'boolean') {
                favorited.value = favResult.data.favorited;
                updateFavoriteId(target, favResult.data.favorited);
              } else if (favResult?.kind === 'list' && Array.isArray(favResult.data)) {
                const ids = favResult.data.map((item) => item?.productId).filter(Boolean);
                setFavoriteIds(ids);
                favorited.value = ids.includes(target);
              }
            });
            const soldOutNow = !(p?.skus || []).some(
              (s) => s.status === 'ACTIVE' && Number(s.available) > 0,
            );
            if (soldOutNow && p?.categoryCode) {
              api(
                '/products/page?category=' +
                  encodeURIComponent(p.categoryCode) +
                  '&sort=STOCK_DESC&page=1&size=8',
                { signal: request.signal },
              )
                .then((res) => {
                  if (!request.current()) return;
                  soldOutAlternatives.value = (res?.items || [])
                    .filter(
                      (item) =>
                        item.productId !== target &&
                        (item.skus || []).some(
                          (s) => s.status === 'ACTIVE' && Number(s.available) > 0,
                        ),
                    )
                    .slice(0, 4);
                })
                .catch(() => {});
            }
          }
        }
      } catch (e) {
        if (request.current()) {
          error.value = e.message;
          errorCode.value = e.code || '';
        }
      } finally {
        if (request.current()) loading.value = false;
      }
      if (!request.current()) return;
      chosen.value = resolveDefaultDetailSku(product.value).skuId || '';
      count.value = 1;
    }

    onMounted(load);

    async function add(goCart = false) {
      if (preview || busy.value || !sku.value?.skuId) return;
      const current = scope.capture(),
        productId = product.value.productId,
        skuId = sku.value.skuId,
        requested = Number(count.value);
      busy.value = true;
      try {
        const actual = await api('/products/' + pathId(productId));
        const real = actual.skus.find((s) => s.skuId === skuId);
        if (
          actual.status !== 'PUBLISHED' ||
          !real ||
          real.status !== 'ACTIVE' ||
          Number(real.available) < requested
        )
          throw Error('商品库存或状态已变化');
        if (!current()) return;
        await api('/cart', { method: 'POST', body: { skuId: real.skuId, quantity: requested } });
        if (current()) {
          store.cartCount = Number(store.cartCount || 0) + requested;
          notify(goCart ? '已加入购物车，正在前往结算' : '已加入购物车');
          if (goCart) go('/cart');
        }
      } catch (e) {
        if (current()) notify(e.message);
      } finally {
        if (current()) busy.value = false;
      }
    }

    async function toggleFavorite() {
      if (preview || favBusy.value || !product.value?.productId) return;
      if (!store.user) {
        notify('请先登录后再收藏商品');
        return;
      }
      const current = scope.capture();
      const was = favorited.value;
      ++favMutationEpoch;
      favBusy.value = true;
      try {
        const res = await api('/products/' + pathId(product.value.productId) + '/favorite', {
          method: was ? 'DELETE' : 'POST',
        });
        if (!current()) return;
        favorited.value = res?.favorited ?? !was;
        updateFavoriteId(product.value.productId, favorited.value);
        notify(favorited.value ? '已收藏' : '已取消收藏');
      } catch (e) {
        if (current()) notify(e.message);
      } finally {
        if (current()) favBusy.value = false;
      }
    }

    function splitTags(raw) {
      return String(raw || '')
        .split(/[,，]/)
        .map((s) => s.trim())
        .filter(Boolean);
    }

    return {
      product,
      sku,
      chosen,
      count,
      busy,
      loading,
      error,
      errorText,
      preview,
      go,
      splitDetailPrice,
      skuOf,
      priceSku,
      dateTime,
      merchant,
      merchantPhoto,
      categoryName,
      add,
      load,
      pathId,
      favorited,
      favBusy,
      toggleFavorite,
      activeSection,
      detailSectionEl,
      reviewsSectionEl,
      recoSectionEl,
      jumpSection,
      reviewSummary,
      relatedProducts,
      isSoldOut,
      soldOutAlternatives,
      splitTags,
    };
  },
};
</script>

<template>
  <ConsumerShell active="home">
    <div class="mobile-page-top">
      <button aria-label="返回首页" @click="go('/')"><Icon name="arrowLeft" /></button>
      <b>商品详情</b>
      <span></span>
    </div>

    <StatusPanel v-if="loading" state="loading" message="正在加载商品…" />
    <StatusPanel
      v-else-if="error"
      state="error"
      :message="errorText"
      action-label="重新加载"
      :busy="loading"
      @retry="load"
    />

    <template v-else-if="product">
      <nav class="mall-breadcrumb" aria-label="面包屑导航">
        <button type="button" @click="go('/')">首页</button>
        <span>/</span>
        <span>{{ categoryName }}</span>
        <span>/</span>
        <button type="button" @click="go('/shops/' + pathId(product.merchantId))">
          {{ product.merchantName || merchant.name || '校内门店' }}
        </button>
        <span>/</span>
        <strong>{{ product.title }}</strong>
      </nav>

      <section class="pdp-store-minibar" aria-label="门店信息条">
        <div class="pdp-store-left">
          <span class="merchant-logo pdp-store-logo">
            <ProductImage :src="merchantPhoto" :alt="merchant.name || '门店'" />
          </span>
          <div class="pdp-store-copy">
            <div class="pdp-store-title-row">
              <strong>{{ product.merchantName || merchant.name || '校内门店' }}</strong>
              <span class="pdp-store-cert">校内自提认证</span>
            </div>
            <div class="pdp-store-facts">
              <span
                ><Icon name="pin" :size="12" />{{
                  product.merchantStoreName || merchant.storeName || '门店'
                }}
                · {{ product.merchantLocation || merchant.location || '校园自提点' }}</span
              >
              <span class="pdp-fact-sep">·</span>
              <span
                ><Icon name="clock" :size="12" />{{
                  merchant.businessHours || '正常营业 · 到店即取'
                }}</span
              >
            </div>
          </div>
        </div>
        <button
          type="button"
          class="pdp-enter-store-btn"
          @click="go('/shops/' + pathId(product.merchantId))"
        >
          <Icon name="store" :size="14" />
          <span>进店逛逛</span>
          <Icon name="chevronRight" :size="13" />
        </button>
      </section>

      <ProductGalleryAndSpecs
        v-model:chosen-sku-id="chosen"
        v-model:quantity="count"
        :product="product"
        :merchant="merchant"
        :favorited="favorited"
        :fav-busy="favBusy"
        :busy="busy"
        :preview="preview"
        @toggle-favorite="toggleFavorite"
        @submit-cart="add"
      />

      <section
        v-if="isSoldOut && soldOutAlternatives.length"
        class="detail-card pdp-soldout-alt-card"
        aria-label="售罄同类现货替代推荐"
      >
        <div class="detail-section-head">
          <h2>当前商品暂时售罄 · 为你推荐校内同类现货</h2>
          <span class="pdp-alt-badge">实时在售有货</span>
        </div>
        <div class="detail-reco-grid">
          <button
            v-for="alt in soldOutAlternatives"
            :key="alt.productId"
            type="button"
            class="detail-reco-item"
            @click="go('/product/' + pathId(alt.productId))"
          >
            <div class="detail-reco-photo">
              <ProductImage :src="alt.imageUrl" :alt="alt.title" />
            </div>
            <strong>{{ alt.title }}</strong>
            <small class="pdp-alt-store">{{
              alt.merchantStoreName || alt.merchantName || '校内门店'
            }}</small>
            <b class="rtl-price"
              ><em class="yen">¥</em
              ><b class="int">{{
                splitDetailPrice((priceSku(alt) || skuOf(alt))?.priceCent).int
              }}</b
              ><i
                v-if="splitDetailPrice((priceSku(alt) || skuOf(alt))?.priceCent).dec"
                class="dec"
                >{{ splitDetailPrice((priceSku(alt) || skuOf(alt))?.priceCent).dec }}</i
              ></b
            >
          </button>
        </div>
      </section>

      <div class="pdp-section-tabs" role="tablist" aria-label="详情内容导航">
        <button
          type="button"
          :class="{ active: activeSection === 'detail' }"
          @click="jumpSection('detail')"
        >
          商品详情
        </button>
        <button
          type="button"
          :class="{ active: activeSection === 'reviews' }"
          @click="jumpSection('reviews')"
        >
          商品评价 <span>({{ reviewSummary?.totalCount || 0 }})</span>
        </button>
        <button
          v-if="relatedProducts.length"
          type="button"
          :class="{ active: activeSection === 'reco' }"
          @click="jumpSection('reco')"
        >
          店内热销
        </button>
      </div>

      <div class="detail-sections">
        <section ref="detailSectionEl" class="detail-card pdp-spec-card">
          <div class="detail-section-head"><h2>商品详情</h2></div>
          <div class="pdp-spec-grid">
            <div>
              <span>商品名称</span><strong>{{ product.title }}</strong>
            </div>
            <div>
              <span>所属分类</span><strong>{{ categoryName }}</strong>
            </div>
            <div>
              <span>当前规格</span><strong>{{ sku.specKey || '标准装' }}</strong>
            </div>
            <div><span>取货方式</span><strong>校内门店凭码自提</strong></div>
          </div>
          <p class="pdp-rich-desc">
            {{
              product.description ||
              '校内合作门店正品直供，下单支付后凭 6 位取件码或二维码到店即取。'
            }}
          </p>
        </section>

        <section ref="reviewsSectionEl" class="detail-card detail-reviews-card">
          <div class="detail-section-head">
            <h2>商品评价 ({{ reviewSummary?.totalCount || 0 }})</h2>
            <div v-if="reviewSummary?.totalCount" class="review-summary-pill">
              <b>{{ reviewSummary.averageRating.toFixed(1) }} ★</b>
            </div>
          </div>
          <div v-if="reviewSummary?.items?.length" class="review-list">
            <article v-for="r in reviewSummary.items" :key="r.id" class="review-item">
              <div class="review-item-head">
                <span class="review-buyer"
                  ><span class="buyer-mini-avatar">{{
                    (r.buyerDisplayName || '同').slice(0, 1)
                  }}</span
                  >{{ r.buyerDisplayName || '同学' }}</span
                >
                <span class="review-stars-static">{{
                  '★'.repeat(Math.max(1, Math.min(5, r.rating || 5)))
                }}</span>
                <small>{{ dateTime(r.createdAt) }}</small>
              </div>
              <div v-if="r.tags" class="review-tag-row">
                <span v-for="t in splitTags(r.tags)" :key="t" class="review-tag-chip">{{ t }}</span>
              </div>
              <p class="review-body">{{ r.content }}</p>
            </article>
          </div>
          <p v-else class="muted-short">暂无评价，取货完成后可在订单页写评价</p>
        </section>

        <section
          v-if="relatedProducts.length"
          ref="recoSectionEl"
          class="detail-card detail-reco-card"
        >
          <div class="detail-section-head"><h2>店内热销</h2></div>
          <div class="detail-reco-grid">
            <button
              v-for="rp in relatedProducts"
              :key="rp.productId"
              type="button"
              class="detail-reco-item"
              @click="go('/product/' + pathId(rp.productId))"
            >
              <div class="detail-reco-photo">
                <ProductImage :src="rp.imageUrl" :alt="rp.title" />
              </div>
              <strong>{{ rp.title }}</strong>
              <b class="rtl-price"
                ><em class="yen">¥</em
                ><b class="int">{{
                  splitDetailPrice((priceSku(rp) || skuOf(rp))?.priceCent).int
                }}</b
                ><i
                  v-if="splitDetailPrice((priceSku(rp) || skuOf(rp))?.priceCent).dec"
                  class="dec"
                  >{{ splitDetailPrice((priceSku(rp) || skuOf(rp))?.priceCent).dec }}</i
                ></b
              >
            </button>
          </div>
        </section>
      </div>
    </template>
  </ConsumerShell>
</template>
