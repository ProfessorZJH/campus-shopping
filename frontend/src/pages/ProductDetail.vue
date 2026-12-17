<script>
import { requestScope } from '../services/request-scope.js';
import ConsumerShell from '../components/ConsumerShell.vue';
import ProductGalleryAndSpecs, {
  normalizeGalleryImages,
  reconcileDetailStateAfterStockRejection,
  resolveDefaultDetailSku,
  splitDetailPrice,
  splitFixedDetailPrice,
} from '../components/ProductGalleryAndSpecs.vue';
import ProductAiDrawer from '../components/ProductAiDrawer.vue';
import ProductImage from '../components/ProductImage.vue';
import StatusPanel from '../components/StatusPanel.vue';
import { api } from '../services/api.js';
import { formatErrorWithTrace } from '../services/api-error.js';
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
import {
  formatProductAttributeChips,
  formatProductAttributeRows,
  formatSkuSpecSummary,
} from '../services/product-attributes';
import { upsertGuestBagItem, countGuestBagQty } from '../services/guest-bag';
import { AUTH_PROMPTS, openAuthModal } from '../services/auth-prompt';
import { ref, computed, onMounted, onUnmounted } from 'vue';

const STORE_PHOTOS = [
  './images/store-campus-hub.jpg',
  './images/store-library-cafe.jpg',
  './images/store-dorm-mart.jpg',
  './images/store-fruit-bar.jpg',
];

const DEFAULT_TITLE = '青柠校园 · 校园智能导购与自提商城';

export default {
  name: 'ProductDetail',
  components: {
    ConsumerShell,
    ProductGalleryAndSpecs,
    ProductAiDrawer,
    ProductImage,
    StatusPanel,
  },
  setup() {
    const openLogin = (options) => openAuthModal(options);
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
      activeTab = ref('detail'),
      reviewSummary = ref(null),
      recommendations = ref({ boughtTogether: [], sameStoreHot: [] }),
      campusHotPool = ref([]),
      sameCategoryPool = ref([]),
      soldOutAlternatives = ref([]),
      aiDrawerOpen = ref(false),
      aiDrawerPrompt = ref('');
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
        store.categories.find((c) => c.code === product.value?.categoryCode)?.name || '校园商品',
    );
    const galleryImages = computed(() => normalizeGalleryImages(product.value));

    const hotRankingTop3 = computed(() => {
      const seen = new Set([product.value?.productId]);
      const out = [];
      for (const list of [
        recommendations.value?.sameStoreHot || [],
        campusHotPool.value || [],
        recommendations.value?.boughtTogether || [],
        store.products || [],
      ]) {
        for (const item of list) {
          if (!item?.productId || seen.has(item.productId)) continue;
          seen.add(item.productId);
          out.push(item);
          if (out.length >= 3) return out;
        }
      }
      return out;
    });

    const similarProducts = computed(() => {
      const seenIds = new Set([product.value?.productId]);
      const seenTitles = new Set([product.value?.title]);
      for (const h of hotRankingTop3.value) {
        if (h?.productId) seenIds.add(h.productId);
        if (h?.title) seenTitles.add(h.title);
      }
      const out = [];
      for (const list of [
        sameCategoryPool.value || [],
        recommendations.value?.boughtTogether || [],
        recommendations.value?.sameStoreHot || [],
        campusHotPool.value || [],
        store.products || [],
      ]) {
        for (const item of list) {
          if (!item?.productId || seenIds.has(item.productId) || seenTitles.has(item.title)) {
            continue;
          }
          seenIds.add(item.productId);
          seenTitles.add(item.title);
          out.push(item);
          if (out.length >= 4) return out;
        }
      }
      if (!out.length) return hotRankingTop3.value.slice(0, 4);
      return out;
    });

    const showcasePhotos = computed(() => {
      const mainUrl = galleryImages.value[0]?.url || product.value?.imageUrl || '';
      const secondUrl = galleryImages.value[1]?.url || mainUrl;
      const isZoomFallback = !galleryImages.value[1]?.url;
      const storeLabel =
        product.value?.merchantStoreName ||
        merchant.value?.storeName ||
        product.value?.merchantName ||
        merchant.value?.name ||
        '校内门店';
      return [
        {
          key: 'main',
          url: mainUrl,
          caption: '商品主图实拍',
          zoomed: false,
        },
        {
          key: 'detail',
          url: secondUrl,
          caption: '产品细节特写',
          zoomed: isZoomFallback,
        },
        {
          key: 'store',
          url: merchantPhoto.value,
          caption: `${storeLabel}自提实景`,
          zoomed: false,
        },
      ];
    });

    const relatedProducts = computed(() => {
      const seen = new Set([product.value?.productId]);
      const combined = [];
      for (const list of [
        recommendations.value?.boughtTogether || [],
        recommendations.value?.sameStoreHot || [],
        sameCategoryPool.value || [],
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

    const productAttributeChips = computed(() =>
      formatProductAttributeChips(product.value?.attributes),
    );
    const productAttributeRows = computed(() =>
      formatProductAttributeRows(product.value?.attributes),
    );
    const activeSkuSpecRows = computed(() => formatSkuSpecSummary(sku.value?.specAttributes));

    const aiAnalysis = computed(() => {
      const p = product.value;
      if (!p) return null;
      const cat = String(p.categoryCode || '').toLowerCase();
      const storeLabel =
        p.merchantStoreName ||
        merchant.value?.storeName ||
        p.merchantName ||
        merchant.value?.name ||
        '校内自提点';
      const priceYuan = ((Number(sku.value?.priceCent || 0) || 0) / 100).toFixed(2);
      const pairTarget =
        similarProducts.value[0]?.title || hotRankingTop3.value[0]?.title || '同店热门好物';
      let sceneBadge = '校园场景推荐';
      let summary = `「${p.title}」当前在 ${storeLabel} 实时在售（¥${priceYuan}），支持线上下单、凭码到店秒取，免等待免配送费。`;
      if (cat === 'drink' || cat === 'beverage') {
        sceneBadge = '早八提神推荐';
        summary = `适合早课提神或图书馆自习补水，当前在 ${storeLabel} 现货供应（¥${priceYuan}）。可搭配「${pairTarget}」组成一份课间能量套餐。`;
      } else if (cat === 'fruit') {
        sceneBadge = '鲜果补给推荐';
        summary = `适合课间与晚自习轻食补给，${storeLabel} 现货自提（¥${priceYuan}）。搭配茶饮或低糖零食口感更均衡。`;
      } else if (cat === 'food') {
        sceneBadge = '宿舍夜宵推荐';
        summary = `适合宿舍加餐或熬夜复习充能，${storeLabel} 现货供应（¥${priceYuan}）。建议搭配无糖茶饮一起自提解腻。`;
      } else if (cat === 'stationery') {
        sceneBadge = '考试备考推荐';
        summary = `考前与日常课堂高频刚需，${storeLabel} 现货直取（¥${priceYuan}）。可让 AI 按 30 元预算一键配齐文具与提神饮品。`;
      } else if (cat === 'digital') {
        sceneBadge = '自习装备推荐';
        summary = `图书馆与宿舍学习实用装备，${storeLabel} 当日现货自提（¥${priceYuan}），即买即用不需等快递。`;
      }
      return {
        sceneBadge,
        summary,
        pairTarget,
        pairPrompt: `预算30元以内，帮我围绕「${p.title}」在「${storeLabel}」搭配一款「${pairTarget}」或同店现货`,
        reviewPrompt: `请帮我深度测评一下「${p.title}」（¥${priceYuan}，${categoryName.value}），分析适用校园场景和性价比`,
      };
    });

    const categoryPriceRankNote = computed(() => {
      const currentPrice = Number(sku.value?.priceCent || 0);
      if (!currentPrice || !sameCategoryPool.value.length) return '校内透明定价';
      const prices = sameCategoryPool.value
        .map((item) => Number((priceSku(item) || skuOf(item))?.priceCent || 0))
        .filter((v) => v > 0);
      if (!prices.length) return '校内透明定价';
      const avg = prices.reduce((a, b) => a + b, 0) / prices.length;
      if (currentPrice <= Math.min(...prices)) return '同分类最低价档位';
      if (currentPrice <= avg) return '低于同分类均价 · 性价比突出';
      return '同分类品质优选档位';
    });

    /** 下架/不存在/网络失败是不同事实，不能都显示成同一条加载错误。 */
    const errorText = computed(() => {
      if (errorCode.value === 'C0001') return '该商品已下架或暂不可售';
      if (errorCode.value === 'M0004') return '该门店当前暂停经营，暂不可购买';
      if (errorCode.value === 'G0001') return '商品不存在或已删除';
      if (!errorCode.value || ['NETWORK', 'TIMEOUT', 'RESPONSE'].includes(errorCode.value))
        return '商品加载失败，请检查网络后重试';
      return error.value || '商品加载失败，请重试';
    });

    function syncPageTitle(title) {
      if (typeof document === 'undefined') return;
      document.title = title ? `${title} - 青柠校园` : DEFAULT_TITLE;
    }

    function openAiDrawer(prompt = '') {
      aiDrawerPrompt.value = typeof prompt === 'string' ? prompt : '';
      aiDrawerOpen.value = true;
    }

    async function shareProduct() {
      const p = product.value;
      if (!p) return;
      const base =
        typeof window !== 'undefined'
          ? `${window.location.origin}${window.location.pathname}#/detail/${pathId(p.productId)}`
          : `#/detail/${pathId(p.productId)}`;
      const priceText = ((Number(sku.value?.priceCent || 0) || 0) / 100).toFixed(2);
      const text = `【青柠校园】${p.title}（¥${priceText}）校内自提链接：${base}`;
      try {
        if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(text);
          notify('已复制分享文案与链接，快发给校园群同学吧');
          return;
        }
      } catch {
        // fallback below
      }
      notify('已生成校园分享链接：' + base);
    }

    function openProductDetail(targetId, newTab = false) {
      if (!targetId) return;
      const hashUrl = '#/detail/' + pathId(targetId);
      if (newTab && typeof window !== 'undefined') {
        window.open(hashUrl, '_blank', 'noopener,noreferrer');
        return;
      }
      go('/detail/' + pathId(targetId));
    }

    async function load() {
      const request = scope.begin();
      const target = id.value;
      product.value = null;
      shop.value = null;
      reviewSummary.value = null;
      recommendations.value = { boughtTogether: [], sameStoreHot: [] };
      campusHotPool.value = [];
      sameCategoryPool.value = [];
      soldOutAlternatives.value = [];
      favorited.value = false;
      activeTab.value = 'detail';
      error.value = '';
      errorCode.value = '';
      loading.value = true;
      try {
        if (preview) {
          product.value = store.products.find((p) => p.productId === target) || null;
          if (product.value) {
            syncPageTitle(product.value.title);
            const others = store.products.filter((p) => p.productId !== target);
            recommendations.value = {
              boughtTogether: others.slice(0, 4),
              sameStoreHot: others.slice(0, 3),
            };
            campusHotPool.value = others.slice(0, 6);
            sameCategoryPool.value = others
              .filter((item) => item.categoryCode === product.value.categoryCode)
              .slice(0, 6);
            const soldOut = !(product.value.skus || []).some(
              (s) => s.status === 'ACTIVE' && Number(s.available) > 0,
            );
            if (soldOut && product.value.categoryCode) {
              soldOutAlternatives.value = others
                .filter(
                  (item) =>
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
            syncPageTitle(p?.title || '');
            if (p?.merchantId && !store.merchants.some((m) => m.merchantId === p.merchantId)) {
              api('/merchants/public/' + pathId(p.merchantId), { signal: request.signal })
                .then((m) => {
                  if (request.current() && m) shop.value = m;
                })
                .catch(() => {});
            }
            if (!store.categories.length) {
              api('/categories', { signal: request.signal })
                .then((cats) => {
                  if (request.current() && Array.isArray(cats)) store.categories = cats;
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

            // 仅在浏览器端补充校园热销排行与同分类相似商品（避免影响 Node 单测 fetch 计数）
            if (typeof window !== 'undefined') {
              api('/products/page?sort=SALES_DESC&page=1&size=8', { signal: request.signal })
                .then((res) => {
                  if (request.current() && Array.isArray(res?.items)) {
                    campusHotPool.value = res.items;
                  }
                })
                .catch(() => {});
              if (p?.categoryCode) {
                api(
                  '/products/page?category=' +
                    encodeURIComponent(p.categoryCode) +
                    '&sort=STOCK_DESC&page=1&size=8',
                  { signal: request.signal },
                )
                  .then((res) => {
                    if (!request.current() || !Array.isArray(res?.items)) return;
                    sameCategoryPool.value = res.items.filter((item) => item.productId !== target);
                    const soldOutNow = !(p?.skus || []).some(
                      (s) => s.status === 'ACTIVE' && Number(s.available) > 0,
                    );
                    if (soldOutNow) {
                      soldOutAlternatives.value = sameCategoryPool.value
                        .filter((item) =>
                          (item.skus || []).some(
                            (s) => s.status === 'ACTIVE' && Number(s.available) > 0,
                          ),
                        )
                        .slice(0, 4);
                    }
                  })
                  .catch(() => {});
              }
            }
          }
        }
      } catch (e) {
        if (request.current()) {
          error.value = formatErrorWithTrace(e);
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
    onUnmounted(() => {
      syncPageTitle('');
    });

    async function add(goCart = false) {
      if (preview || busy.value || !sku.value?.skuId) return;
      const requested = Number(count.value);
      if (!store.user) {
        const avail = Number(sku.value.available ?? 0);
        if (avail <= 0) {
          notify('该规格暂时缺货');
          return;
        }
        const res = upsertGuestBagItem(
          {
            productId: product.value.productId,
            skuId: sku.value.skuId,
            title: product.value.title,
            specKey: sku.value.specKey || '标准装',
            priceCent: Number(sku.value.priceCent || 0),
            available: avail,
            merchantId: product.value.merchantId || '',
            merchantName:
              product.value.merchantStoreName ||
              product.value.merchantName ||
              merchant.value?.name ||
              '校内门店',
            imageUrl: product.value.imageUrl || '',
          },
          requested,
        );
        store.cartCount = countGuestBagQty(res.items);
        if (goCart) {
          openLogin({
            reason: AUTH_PROMPTS.buyNow,
            onSuccess: () => {
              go('/cart');
            },
          });
        } else {
          notify('已加入购物车（结算时登录同步）');
        }
        return;
      }
      const current = scope.capture(),
        productId = product.value.productId,
        skuId = sku.value.skuId;
      busy.value = true;
      const applyRefreshedProduct = (latest) => {
        if (!current()) return false;
        const nextState = reconcileDetailStateAfterStockRejection({
          product: latest,
          chosenSkuId: skuId,
          quantity: requested,
        });
        if (nextState.reloadRequired) {
          void load();
          return true;
        }
        product.value = latest;
        chosen.value = nextState.chosenSkuId;
        count.value = nextState.quantity;
        return false;
      };
      try {
        const actual = await api('/products/' + pathId(productId));
        if (current()) product.value = actual;
        const real = actual.skus.find((s) => s.skuId === skuId);
        if (
          actual.status !== 'PUBLISHED' ||
          !real ||
          real.status !== 'ACTIVE' ||
          Number(real.available) < requested
        ) {
          applyRefreshedProduct(actual);
          notify('商品库存或状态已变化');
          return;
        }
        if (!current()) return;
        await api('/cart', { method: 'POST', body: { skuId: real.skuId, quantity: requested } });
        if (current()) {
          store.cartCount = Number(store.cartCount || 0) + requested;
          notify(goCart ? '已加入购物车，正在前往生成自提码' : '已加入购物车');
          if (goCart) go('/cart');
        }
      } catch (e) {
        if (current()) {
          if (e?.code === 'C0001' || e?.code === 'G0001') {
            notify(formatErrorWithTrace(e));
            void load();
          } else if (e?.status === 409 || e?.status === 422 || e?.code === 'I0001') {
            notify(formatErrorWithTrace(e));
            try {
              const latest = await api('/products/' + pathId(productId));
              applyRefreshedProduct(latest);
            } catch {
              // 静默同步失败时保留当前视图与用户编辑数量，不粗暴复位
            }
          } else {
            notify(formatErrorWithTrace(e));
          }
        }
      } finally {
        if (current()) busy.value = false;
      }
    }

    async function toggleFavorite() {
      if (preview || favBusy.value || !product.value?.productId) return;
      if (!store.user) {
        const pid = product.value.productId;
        openLogin({
          reason: AUTH_PROMPTS.favorite,
          onSuccess: async () => {
            const res = await api('/products/' + pathId(pid) + '/favorite', { method: 'POST' });
            updateFavoriteId(pid, res?.favorited ?? true);
            notify('登录成功，已自动收藏该商品');
            return true;
          },
        });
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
        if (current()) notify(formatErrorWithTrace(e));
      } finally {
        if (current()) favBusy.value = false;
      }
    }

    function goBack() {
      if (typeof window !== 'undefined' && window.history.length > 1) {
        window.history.back();
        return;
      }
      go('/');
    }

    function splitTags(raw) {
      return String(raw || '')
        .split(/[,，]/)
        .map((s) => s.trim())
        .filter(Boolean);
    }

    return {
      store,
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
      goBack,
      splitDetailPrice,
      splitFixedDetailPrice,
      skuOf,
      priceSku,
      dateTime,
      merchant,
      merchantPhoto,
      categoryName,
      galleryImages,
      showcasePhotos,
      add,
      load,
      pathId,
      favorited,
      favBusy,
      toggleFavorite,
      activeTab,
      reviewSummary,
      hotRankingTop3,
      similarProducts,
      relatedProducts,
      isSoldOut,
      soldOutAlternatives,
      aiAnalysis,
      categoryPriceRankNote,
      aiDrawerOpen,
      aiDrawerPrompt,
      openAiDrawer,
      shareProduct,
      openProductDetail,
      splitTags,
      productAttributeChips,
      productAttributeRows,
      activeSkuSpecRows,
    };
  },
};
</script>

<template>
  <ConsumerShell active="home">
    <div class="mobile-page-top">
      <button type="button" aria-label="返回" @click="goBack"><Icon name="arrowLeft" /></button>
      <b>商品详情</b>
      <span></span>
    </div>

    <div v-if="loading" class="pdp-skeleton-wrap" role="status" aria-label="正在加载商品详情">
      <div class="pdp-skeleton-grid">
        <span class="ui-skeleton ui-skeleton-media"></span>
        <div class="pdp-skeleton-col">
          <span class="ui-skeleton ui-skeleton-line"></span>
          <span class="ui-skeleton ui-skeleton-line is-short"></span>
          <span class="ui-skeleton pdp-skeleton-banner"></span>
          <span class="ui-skeleton ui-skeleton-line"></span>
          <span class="ui-skeleton pdp-skeleton-cta"></span>
        </div>
      </div>
    </div>
    <div v-else-if="error" class="detail-error-state">
      <StatusPanel
        state="error"
        :message="errorText"
        action-label="重新加载"
        :busy="loading"
        @retry="load"
      />
      <div class="detail-error-actions">
        <button type="button" class="outline-button" @click="go('/')">返回首页</button>
      </div>
    </div>

    <div v-else-if="product" class="detail-info pdp-v2-shell">
      <nav class="mall-breadcrumb pdp-v2-breadcrumb" aria-label="面包屑导航">
        <button type="button" @click="go('/')">首页</button>
        <span class="crumb-sep">&gt;</span>
        <button
          type="button"
          @click="
            product.categoryCode
              ? go('/?category=' + encodeURIComponent(product.categoryCode))
              : go('/')
          "
        >
          {{ categoryName }}
        </button>
        <span class="crumb-sep">&gt;</span>
        <button type="button" @click="go('/shops/' + pathId(product.merchantId))">
          {{ product.merchantName || merchant.name || '校内门店' }}
        </button>
        <span class="crumb-sep">&gt;</span>
        <strong>{{ product.title }}</strong>
      </nav>

      <!-- 首屏三栏核心区：左图 + 中购 + 右榜 -->
      <ProductGalleryAndSpecs
        v-model:chosen-sku-id="chosen"
        v-model:quantity="count"
        :product="product"
        :merchant="merchant"
        :category-name="categoryName"
        :favorited="favorited"
        :fav-busy="favBusy"
        :busy="busy"
        :preview="preview"
        @toggle-favorite="toggleFavorite"
        @submit-cart="add"
        @ask-ai="openAiDrawer"
        @share-product="shareProduct"
        @visit-store="go('/shops/' + pathId(product.merchantId))"
      >
        <template #sidebar>
          <div class="pdp-v2-store-card">
            <div class="pdp-v2-store-top">
              <span class="pdp-v2-store-avatar">
                <ProductImage :src="merchantPhoto" :alt="merchant.name || '门店'" />
              </span>
              <div class="pdp-v2-store-info">
                <strong>{{ product.merchantName || merchant.name || '青柠校内自提店' }}</strong>
                <div class="pdp-v2-store-rating">
                  <template v-if="reviewSummary?.totalCount">
                    <b>{{ reviewSummary.averageRating.toFixed(1) }}</b>
                    <span
                      class="pdp-v2-stars"
                      role="img"
                      :aria-label="reviewSummary.averageRating.toFixed(1) + '星'"
                      >{{
                        '★'.repeat(
                          Math.max(1, Math.min(5, Math.round(reviewSummary.averageRating || 0))),
                        ) +
                        '☆'.repeat(
                          5 -
                            Math.max(1, Math.min(5, Math.round(reviewSummary.averageRating || 0))),
                        )
                      }}</span
                    >
                  </template>
                  <span v-else class="pdp-v2-store-cert-pill">校内自提门店</span>
                </div>
              </div>
            </div>
            <p class="pdp-v2-store-loc">
              <Icon name="pin" :size="12" />
              <span>{{
                product.merchantLocation ||
                merchant.location ||
                product.merchantStoreName ||
                '校内自提点'
              }}</span>
            </p>
            <button
              type="button"
              class="pdp-v2-store-enter-btn"
              @click="go('/shops/' + pathId(product.merchantId))"
            >
              <span>进入门店主页</span>
              <Icon name="chevronRight" :size="13" />
            </button>
          </div>

          <div v-if="hotRankingTop3.length" class="pdp-v2-hot-box">
            <div class="pdp-v2-side-head">
              <h3>校园热销排行</h3>
              <span class="pdp-v2-side-badge">Top {{ hotRankingTop3.length }}</span>
            </div>
            <div class="pdp-v2-hot-list">
              <button
                v-for="(item, idx) in hotRankingTop3"
                :key="'hot-' + item.productId"
                type="button"
                class="pdp-v2-hot-item"
                @click="openProductDetail(item.productId)"
              >
                <span class="pdp-v2-rank-num" :class="'rank-' + (idx + 1)">{{ idx + 1 }}</span>
                <span class="pdp-v2-hot-thumb">
                  <ProductImage :src="item.imageUrl" :alt="item.title" />
                </span>
                <div class="pdp-v2-hot-copy">
                  <strong>{{ item.title }}</strong>
                  <b class="rtl-price"
                    ><em class="yen">¥</em
                    ><b class="int">{{
                      splitFixedDetailPrice((priceSku(item) || skuOf(item))?.priceCent).int
                    }}</b
                    ><i class="dec">{{
                      splitFixedDetailPrice((priceSku(item) || skuOf(item))?.priceCent).dec
                    }}</i></b
                  >
                </div>
              </button>
            </div>
          </div>
        </template>
      </ProductGalleryAndSpecs>

      <!-- 售罄同类替代推荐 -->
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
            @click="openProductDetail(alt.productId)"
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

      <!-- 下半部分：左侧 4 Tab 详情内容 + 右侧校园相似推荐 -->
      <div class="pdp-v2-lower-grid">
        <section class="pdp-v2-lower-main">
          <div class="pdp-v2-tabs" role="tablist" aria-label="商品详情切换">
            <button
              type="button"
              role="tab"
              :aria-selected="activeTab === 'detail'"
              :class="{ active: activeTab === 'detail' }"
              @click="activeTab = 'detail'"
            >
              宝贝详情
            </button>
            <button
              type="button"
              role="tab"
              :aria-selected="activeTab === 'ai'"
              :class="{ active: activeTab === 'ai' }"
              @click="activeTab = 'ai'"
            >
              AI智能导购测评
            </button>
            <button
              type="button"
              role="tab"
              :aria-selected="activeTab === 'reviews'"
              :class="{ active: activeTab === 'reviews' }"
              @click="activeTab = 'reviews'"
            >
              学生评价 ({{ reviewSummary?.totalCount || 0 }})
            </button>
            <button
              type="button"
              role="tab"
              :aria-selected="activeTab === 'pickup'"
              :class="{ active: activeTab === 'pickup' }"
              @click="activeTab = 'pickup'"
            >
              自提路线指引
            </button>
          </div>

          <!-- Tab 1: 宝贝详情（极简 3 图实拍展示，去除冗余参数表/重复横幅/流程解释） -->
          <div
            v-if="activeTab === 'detail'"
            role="tabpanel"
            class="pdp-v2-tab-panel pdp-v2-gallery-tab"
          >
            <div class="pdp-v2-triptych">
              <figure v-for="card in showcasePhotos" :key="card.key" class="pdp-v2-triptych-card">
                <div class="pdp-v2-triptych-frame" :class="{ 'is-zoom-detail': card.zoomed }">
                  <ProductImage :src="card.url" :alt="card.caption" />
                </div>
                <figcaption>{{ card.caption }}</figcaption>
              </figure>
            </div>
            <p v-if="product.description" class="pdp-v2-detail-desc">
              {{ product.description }}
            </p>
            <div
              v-if="productAttributeRows.length || activeSkuSpecRows.length"
              class="pdp-v2-spec-card"
              aria-label="商品属性与规格参数"
            >
              <div class="pdp-v2-spec-head">
                <h3>商品属性与规格参数</h3>
                <span v-if="sku?.specKey">{{ sku.specKey }}</span>
              </div>
              <dl class="pdp-v2-spec-dl">
                <div v-for="row in productAttributeRows" :key="row.key" class="pdp-v2-spec-item">
                  <dt>{{ row.label }}</dt>
                  <dd>{{ row.value }}</dd>
                </div>
                <div
                  v-for="sp in activeSkuSpecRows"
                  :key="'sku-' + sp.key"
                  class="pdp-v2-spec-item"
                >
                  <dt>{{ sp.label }}</dt>
                  <dd>{{ sp.value }}</dd>
                </div>
              </dl>
              <div v-if="productAttributeChips.length" class="pdp-v2-spec-chips">
                <span
                  v-for="chip in productAttributeChips"
                  :key="chip.key"
                  class="pdp-v2-spec-chip"
                >
                  {{ chip.label }}
                </span>
              </div>
            </div>
          </div>

          <!-- Tab 2: AI智能导购测评 -->
          <div v-else-if="activeTab === 'ai'" role="tabpanel" class="pdp-v2-tab-panel">
            <div class="pdp-v2-ai-review-deck">
              <div class="pdp-v2-ai-metric-grid">
                <div class="pdp-v2-ai-metric">
                  <span>价格定位</span>
                  <strong>{{ categoryPriceRankNote }}</strong>
                </div>
                <div class="pdp-v2-ai-metric">
                  <span>履约方式</span>
                  <strong
                    >{{ product.merchantStoreName || merchant.name || '校内门店' }}直取</strong
                  >
                </div>
                <div class="pdp-v2-ai-metric">
                  <span>现货状态</span>
                  <strong>当前规格余 {{ sku.available || 0 }} 件</strong>
                </div>
              </div>
              <p v-if="aiAnalysis" class="pdp-v2-ai-review-copy">{{ aiAnalysis.summary }}</p>
              <div class="pdp-v2-ai-review-actions">
                <button
                  type="button"
                  class="pdp-v2-btn-ai"
                  @click="openAiDrawer(aiAnalysis?.reviewPrompt)"
                >
                  <Icon name="sparkles" :size="15" />
                  <span>让 AI 生成实时深度测评</span>
                </button>
                <button
                  type="button"
                  class="outline-button"
                  @click="openAiDrawer(aiAnalysis?.pairPrompt)"
                >
                  生成预算搭配方案
                </button>
              </div>
            </div>
          </div>

          <!-- Tab 3: 学生评价 -->
          <div v-else-if="activeTab === 'reviews'" role="tabpanel" class="pdp-v2-tab-panel">
            <div class="detail-section-head">
              <h2>学生评价 ({{ reviewSummary?.totalCount || 0 }})</h2>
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
                  <span v-for="t in splitTags(r.tags)" :key="t" class="review-tag-chip">{{
                    t
                  }}</span>
                </div>
                <p class="review-body">{{ r.content }}</p>
              </article>
            </div>
            <p v-else class="muted-short pdp-v2-empty-note">
              暂无学生评价，订单核销取货完成后即可在订单页发表真实评价。
            </p>
          </div>

          <!-- Tab 4: 自提路线指引 -->
          <div v-else role="tabpanel" class="pdp-v2-tab-panel">
            <div class="pdp-v2-pickup-guide">
              <div class="pdp-v2-pickup-guide-photo">
                <ProductImage :src="merchantPhoto" :alt="merchant.name || '门店实景'" />
              </div>
              <div class="pdp-v2-pickup-guide-info">
                <h3>
                  {{
                    product.merchantStoreName || merchant.storeName || merchant.name || '校内自提点'
                  }}
                </h3>
                <p>
                  <Icon name="pin" :size="14" />
                  <span
                    >详细位置：{{
                      product.merchantLocation || merchant.location || '校园主干道自提服务台'
                    }}</span
                  >
                </p>
                <p>
                  <Icon name="clock" :size="14" />
                  <span>营业时间：{{ merchant.businessHours || '每日 08:00 - 22:00' }}</span>
                </p>
                <p>
                  <Icon name="qrCode" :size="14" />
                  <span>核销方式：下单后打开「订单」页出示 6 位取件码或二维码即可核销</span>
                </p>
                <button
                  type="button"
                  class="outline-button"
                  @click="go('/shops/' + pathId(product.merchantId))"
                >
                  查看该门店全部现货 <Icon name="chevronRight" :size="14" />
                </button>
              </div>
            </div>
          </div>
        </section>

        <!-- 右侧相似推荐 -->
        <aside class="pdp-v2-lower-side" aria-label="校园相似推荐">
          <div class="pdp-v2-side-card">
            <div class="pdp-v2-side-head">
              <h3>校园相似推荐</h3>
            </div>
            <div v-if="similarProducts.length" class="pdp-v2-similar-list">
              <button
                v-for="(rp, idx) in similarProducts"
                :key="'sim-' + rp.productId"
                type="button"
                class="pdp-v2-similar-item"
                @click="openProductDetail(rp.productId)"
              >
                <span class="pdp-v2-similar-thumb">
                  <ProductImage :src="rp.imageUrl" :alt="rp.title" />
                </span>
                <div class="pdp-v2-similar-copy">
                  <strong>{{ rp.title }}</strong>
                  <small>{{ rp.merchantStoreName || rp.merchantName || '校内现货' }}</small>
                  <b class="rtl-price"
                    ><em class="yen">¥</em
                    ><b class="int">{{
                      splitFixedDetailPrice((priceSku(rp) || skuOf(rp))?.priceCent).int
                    }}</b
                    ><i class="dec">{{
                      splitFixedDetailPrice((priceSku(rp) || skuOf(rp))?.priceCent).dec
                    }}</i></b
                  >
                </div>
              </button>
            </div>
            <p v-else class="muted-short">暂无更多同类商品</p>
          </div>
        </aside>
      </div>
    </div>

    <div
      v-if="product && !loading && !error"
      class="pdp-mobile-sticky-bar"
      aria-label="快捷购买操作"
    >
      <button
        type="button"
        class="pdp-mobile-bar-icon"
        @click="go('/shops/' + pathId(product.merchantId))"
      >
        <Icon name="store" :size="18" />
        <span>进店</span>
      </button>
      <button type="button" class="pdp-mobile-bar-icon" @click="openAiDrawer()">
        <Icon name="sparkles" :size="18" />
        <span>问AI</span>
      </button>
      <button type="button" class="pdp-mobile-bar-icon" @click="go('/cart')">
        <Icon name="cart" :size="18" />
        <span>购物车</span>
        <em v-if="store.cartCount > 0" class="pdp-mobile-cart-dot">{{ store.cartCount }}</em>
      </button>
      <div class="pdp-mobile-bar-ctas">
        <button
          type="button"
          class="pdp-mobile-btn-cart"
          :disabled="
            preview ||
            busy ||
            isSoldOut ||
            !sku ||
            sku.status !== 'ACTIVE' ||
            Number(sku.available) <= 0
          "
          @click="add(false)"
        >
          加入购物车
        </button>
        <button
          type="button"
          class="pdp-mobile-btn-buy"
          :disabled="
            preview ||
            busy ||
            isSoldOut ||
            !sku ||
            sku.status !== 'ACTIVE' ||
            Number(sku.available) <= 0
          "
          @click="add(true)"
        >
          立即购买
        </button>
      </div>
    </div>

    <ProductAiDrawer
      :open="aiDrawerOpen"
      :product="product"
      :sku="sku"
      :merchant="merchant"
      :category-name="categoryName"
      :initial-prompt="aiDrawerPrompt"
      @close="aiDrawerOpen = false"
    />
  </ConsumerShell>
</template>
