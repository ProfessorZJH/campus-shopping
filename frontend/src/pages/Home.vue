<script>
import HomeDiscoveryBanner, {
  discoveryMinPriceCent,
  normalizeDiscoveryFloors,
  resolveDiscoveryRecommendationReason,
  resolveStorePhoto,
} from '../components/HomeDiscoveryBanner.vue';
import HomeImageSearchModal from '../components/HomeImageSearchModal.vue';
import HomePickupBag, { buildBagQtyBySkuMap } from '../components/HomePickupBag.vue';
import {
  formatCardPriceParts,
  formatShortStoreLabel,
  resolveCategoryPriceAdvantage,
  splitPriceParts,
} from '../services/product-format.js';
import UiPagination from '../components/UiPagination.vue';
import StatusPanel from '../components/StatusPanel.vue';
import { requestScope } from '../services/request-scope.js';
import { pathId, priceSku } from '../services/page-utils.js';
import ConsumerShell from '../components/ConsumerShell.vue';
import ProductImage from '../components/ProductImage.vue';
import { api, query } from '../services/api.js';
import { formatErrorWithTrace, isUnauthenticatedError } from '../services/api-error.js';
import { designTheme } from '../services/design-theme.js';
import { countGuestBagQty, readGuestBag, upsertGuestBagItem } from '../services/guest-bag';
import { AUTH_PROMPTS, openAuthModal } from '../services/auth-prompt';
import {
  store,
  go,
  money,
  available,
  shopName,
  preview,
  notify,
  loadPublic,
  setFavoriteIds,
  beginPublicSearch,
  publicSearchCurrent,
} from '../services/store.js';

import { ref, computed, inject, onMounted, onUnmounted, watch } from 'vue';

const PRICE_PRESETS = [
  { label: '10元内', min: '', max: '10' },
  { label: '10-30元', min: '10', max: '30' },
  { label: '30-100元', min: '30', max: '100' },
  { label: '100元以上', min: '100', max: '' },
];

const DEFAULT_KEYWORDS = ['乌龙茶', '泡面', '纯牛奶', '果切', '中性笔', '抽纸'];
const HISTORY_STORAGE_KEY = 'campus_search_history_v1';

function readSearchHistory() {
  try {
    const raw = window.localStorage?.getItem(HISTORY_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed)
      ? parsed.filter((x) => typeof x === 'string' && x.trim()).slice(0, 5)
      : [];
  } catch {
    return [];
  }
}

function writeSearchHistory(list) {
  try {
    window.localStorage?.setItem(HISTORY_STORAGE_KEY, JSON.stringify(list.slice(0, 5)));
  } catch {}
}

export function selectCardSku(p, { minPriceCent = null, maxPriceCent = null } = {}) {
  const active = (p?.skus || []).filter((s) => s && s.status === 'ACTIVE');
  const matched = active.filter(
    (s) =>
      (minPriceCent == null || Number(s.priceCent) >= minPriceCent) &&
      (maxPriceCent == null || Number(s.priceCent) <= maxPriceCent),
  );
  const pool = matched.length ? matched : active;
  const inStock = pool.filter((s) => Number(s.available || 0) > 0);
  const candidates = inStock.length ? inStock : pool;
  return (
    [...candidates].sort((a, b) => Number(a.priceCent) - Number(b.priceCent))[0] || priceSku(p)
  );
}

export default {
  name: 'Home',
  components: {
    ConsumerShell,
    ProductImage,
    UiPagination,
    StatusPanel,
    HomeDiscoveryBanner,
    HomeImageSearchModal,
    HomePickupBag,
  },
  setup() {
    const scope = requestScope();
    const initialScope = requestScope();
    const discoveryScope = requestScope();
    const userSummaryScope = requestScope();
    const cartSummaryScope = requestScope();
    const openLogin = (options) => openAuthModal(options);
    const discovery = ref(null);
    const unpaidCount = ref(null);
    const pickupCount = ref(null);
    const searchHistory = ref(readSearchHistory());
    const search = ref('');
    const category = ref('');
    const merchant = ref('');
    const sort = ref('popular');
    const page = ref(1);
    const priceMin = ref('');
    const priceMax = ref('');
    const appliedMin = ref(null);
    const appliedMax = ref(null);
    const priceError = ref('');
    const quickAddingId = ref('');
    const bagQtyBySku = ref({});
    const bagRefreshKey = ref(0);
    const imageSearchOpen = ref(false);
    const storeMenuOpen = ref(false);
    const searchSuggestOpen = ref(false);
    const pricePresetOpen = ref(false);
    const storeSwitcherRef = ref(null);
    const searchBundleRef = ref(null);
    const priceFilterRef = ref(null);
    const resultsSectionRef = ref(null);
    const unscopedCatalogProducts = ref([]);
    const inStockOnly = ref(false);

    const consumerMode = computed(() => designTheme.consumer || 'taobao');
    const activeMerchantObj = computed(
      () => store.merchants.find((m) => m.merchantId === merchant.value) || null,
    );

    const searchPlaceholder = computed(() => {
      if (consumerMode.value === 'jd') return '搜校园自营：乌龙茶、护眼灯…';
      if (consumerMode.value === 'youpin') return '搜有品严选好物…';
      if (consumerMode.value === 'xiaohongshu') return '搜校内口碑好物、夜宵…';
      return '搜饮品、零食、文具…';
    });

    const keywords = computed(() =>
      discovery.value?.hotKeywords?.length ? discovery.value.hotKeywords : DEFAULT_KEYWORDS,
    );
    const hotDropdownKeywords = computed(() => {
      const merged = [];
      const seen = new Set();
      for (const word of [...keywords.value, ...DEFAULT_KEYWORDS]) {
        const clean = String(word || '').trim();
        if (!clean || seen.has(clean)) continue;
        seen.add(clean);
        merged.push(clean);
        if (merged.length >= 6) break;
      }
      return merged;
    });
    const categories = computed(() => store.categories.filter((c) => c.active));
    const shops = computed(() => store.merchants.filter((m) => m.status === 'ACTIVE').slice(0, 4));
    const shown = computed(() => {
      let arr = store.products.filter((p) => p.status === 'PUBLISHED');
      if (preview) {
        const q = search.value.trim().toLowerCase();
        if (q) arr = arr.filter((p) => (p.title + ' ' + p.description).toLowerCase().includes(q));
      }
      if (category.value) arr = arr.filter((p) => p.categoryCode === category.value);
      if (merchant.value) arr = arr.filter((p) => p.merchantId === merchant.value);
      if (inStockOnly.value) arr = arr.filter((p) => available(p) > 0);
      if (preview && (appliedMin.value != null || appliedMax.value != null))
        arr = arr.filter((p) =>
          (p.skus || []).some(
            (s) =>
              s.status === 'ACTIVE' &&
              (appliedMin.value == null || Number(s.priceCent) >= appliedMin.value) &&
              (appliedMax.value == null || Number(s.priceCent) <= appliedMax.value),
          ),
        );
      if (preview && sort.value === 'price')
        arr = [...arr].sort(
          (a, b) => Number(priceSku(a).priceCent) - Number(priceSku(b).priceCent),
        );
      if (preview && sort.value === 'priceDesc')
        arr = [...arr].sort(
          (a, b) => Number(priceSku(b).priceCent) - Number(priceSku(a).priceCent),
        );
      if (preview && sort.value === 'stock')
        arr = [...arr].sort((a, b) => available(b) - available(a));
      return arr;
    });

    const bannerProducts = computed(() => {
      const seen = new Set();
      const merged = [];
      const addList = (list) => {
        for (const item of Array.isArray(list) ? list : []) {
          if (!item?.productId || seen.has(item.productId)) continue;
          seen.add(item.productId);
          merged.push(item);
        }
      };
      addList(unscopedCatalogProducts.value);
      addList(discovery.value?.hotProducts);
      addList(discovery.value?.recommendedProducts);
      addList(discovery.value?.recentProducts);
      if (!merged.length) addList(store.products.filter((p) => p.status === 'PUBLISHED'));
      return merged;
    });

    const seckillProducts = computed(() =>
      (bannerProducts.value.length ? bannerProducts.value : shown.value).slice(0, 4),
    );

    const merchantMap = computed(() => {
      const map = new Map();
      store.merchants.forEach((m, idx) => map.set(m.merchantId, { merchant: m, idx }));
      return map;
    });

    function storePhotoByMerchantId(merchantId) {
      const entry = merchantMap.value.get(merchantId);
      return resolveStorePhoto(entry ? entry.merchant : null, entry ? entry.idx : 0);
    }

    function currentShopName(p) {
      return merchantMap.value.get(p?.merchantId)?.merchant?.name || p?.merchantName || '校内门店';
    }

    function storeInStockCount(merchantId) {
      return store.products.filter(
        (p) =>
          p.status === 'PUBLISHED' &&
          (!merchantId || p.merchantId === merchantId) &&
          available(p) > 0,
      ).length;
    }

    const searchMatches = computed(() => {
      const q = String(search.value || '')
        .trim()
        .toLowerCase();
      if (!q) return [];
      const published = store.products.filter((p) => p.status === 'PUBLISHED');
      const direct = published.filter((p) => {
        const specs = (p.skus || []).map((s) => s.specKey || '').join(' ');
        return (String(p.title || '') + ' ' + String(p.description || '') + ' ' + specs)
          .toLowerCase()
          .includes(q);
      });
      if (direct.length) return direct.slice(0, 5);
      return published.filter((p) => currentShopName(p).toLowerCase().includes(q)).slice(0, 5);
    });

    const pageInfo = computed(() => store.publicPage);
    const priceActive = computed(() => appliedMin.value != null || appliedMax.value != null);
    const favoriteCount = computed(() =>
      Array.isArray(store.favoriteIds) ? store.favoriteIds.length : 0,
    );
    const hasAnyFilterActive = computed(() =>
      Boolean(
        search.value.trim() ||
        category.value ||
        merchant.value ||
        inStockOnly.value ||
        sort.value !== 'popular' ||
        priceActive.value ||
        String(priceMin.value || '').trim() ||
        String(priceMax.value || '').trim(),
      ),
    );
    const hasActiveSearch = computed(() =>
      Boolean(
        search.value.trim() ||
        category.value ||
        merchant.value ||
        appliedMin.value != null ||
        appliedMax.value != null ||
        sort.value !== 'popular' ||
        page.value > 1,
      ),
    );
    const showDiscoveryFloors = computed(() =>
      Boolean(
        discovery.value &&
        !search.value.trim() &&
        !category.value &&
        !merchant.value &&
        !priceActive.value &&
        page.value === 1 &&
        sort.value === 'popular',
      ),
    );
    const discoveryFloors = computed(() =>
      showDiscoveryFloors.value ? normalizeDiscoveryFloors(discovery.value) : [],
    );

    function onDocClickPopovers(event) {
      const t = event?.target;
      if (storeMenuOpen.value && storeSwitcherRef.value && !storeSwitcherRef.value.contains(t)) {
        storeMenuOpen.value = false;
      }
      if (searchSuggestOpen.value && searchBundleRef.value && !searchBundleRef.value.contains(t)) {
        searchSuggestOpen.value = false;
      }
      if (pricePresetOpen.value && priceFilterRef.value && !priceFilterRef.value.contains(t)) {
        pricePresetOpen.value = false;
      }
    }

    function onDocKeyPopovers(event) {
      if (event?.key === 'Escape') {
        storeMenuOpen.value = false;
        searchSuggestOpen.value = false;
        pricePresetOpen.value = false;
      }
    }

    function syncUrlQuery() {
      if (preview || window.__CAMPUS_TEST_ROUTE__ || !location.protocol.startsWith('http')) return;
      try {
        const hashQ = (location.hash || '').indexOf('?');
        const prev = hashQ >= 0 ? new URLSearchParams(location.hash.slice(hashQ + 1)) : null;
        const params = new URLSearchParams();
        for (const k of ['ct', 'hl', 'at']) {
          if (prev?.get(k)) params.set(k, prev.get(k));
        }
        if (search.value.trim()) params.set('q', search.value.trim());
        if (category.value) params.set('category', category.value);
        const qs = params.toString();
        const nextHash = qs ? '#/?' + qs : '#/';
        if (location.hash !== nextHash) {
          window.history.replaceState(null, '', location.pathname + location.search + nextHash);
        }
      } catch {}
    }

    function recordHistory(term) {
      const clean = String(term || '').trim();
      if (!clean) return;
      const next = [clean, ...searchHistory.value.filter((x) => x !== clean)].slice(0, 5);
      searchHistory.value = next;
      writeSearchHistory(next);
    }

    function clearSearchHistory() {
      searchHistory.value = [];
      writeSearchHistory([]);
    }

    watch(
      () => store.identityVersion,
      async () => {
        discovery.value = null;
        if (preview) return;
        const request = discoveryScope.begin();
        try {
          const result = await api('/discovery/home', { signal: request.signal });
          if (request.current()) {
            discovery.value = result;
            if (store.user && Array.isArray(result?.favoriteProductIds)) {
              setFavoriteIds(result.favoriteProductIds);
            }
          }
        } catch {
          // 发现服务不可用时，目录仍可搜索与分页。
        }
      },
      { immediate: true },
    );

    watch(
      [() => store.user?.userId, () => store.identityVersion],
      async ([userId]) => {
        unpaidCount.value = null;
        pickupCount.value = null;
        if (preview || !userId) return;
        const req = userSummaryScope.begin();
        try {
          const [pendingRes, paidRes] = await Promise.all([
            api('/orders/page' + query({ page: 1, size: 1, state: 'PENDING_PAYMENT' }), {
              signal: req.signal,
            }),
            api('/orders/page' + query({ page: 1, size: 20, state: 'PAID' }), {
              signal: req.signal,
            }),
          ]);
          if (req.current() && store.user?.userId === userId) {
            unpaidCount.value = Number(pendingRes?.total || 0);
            const activeAfterSale = new Set(['REQUESTED', 'DISPUTED', 'APPROVED', 'REFUNDED']);
            const paidItems = Array.isArray(paidRes?.items) ? paidRes.items : [];
            const activeInItems = paidItems.filter(
              (o) => o && o.status === 'PAID' && !activeAfterSale.has(o.afterSale?.status),
            ).length;
            const totalPaid = Number(paidRes?.total ?? paidItems.length);
            if (totalPaid > paidItems.length) {
              const afterSaleInItems = paidItems.filter(
                (o) => o && o.status === 'PAID' && activeAfterSale.has(o.afterSale?.status),
              ).length;
              pickupCount.value = Math.max(0, totalPaid - afterSaleInItems);
            } else {
              pickupCount.value = activeInItems;
            }
          }
        } catch {
          // 订单统计拉取失败时优雅降级为清爽快捷入口，不阻塞商品主链路。
        }
      },
      { immediate: true },
    );

    function applyCartItemsSummary(list) {
      const safeList = Array.isArray(list) ? list : [];
      bagQtyBySku.value = buildBagQtyBySkuMap(safeList);
      store.cartCount = safeList.reduce(
        (sum, item) => sum + Math.max(0, Number(item?.quantity || 0)),
        0,
      );
    }

    async function loadCartSummary() {
      if (preview) return;
      if (consumerMode.value === 'taobao') {
        cartSummaryScope.begin();
        return;
      }
      const req = cartSummaryScope.begin();
      const userId = store.user?.userId;
      if (!userId) {
        const localItems = readGuestBag();
        bagQtyBySku.value = buildBagQtyBySkuMap(localItems);
        store.cartCount = countGuestBagQty(localItems);
        return;
      }
      try {
        const res = await api('/cart', { signal: req.signal });
        if (!req.current() || store.user?.userId !== userId || consumerMode.value === 'taobao') {
          return;
        }
        applyCartItemsSummary(res);
      } catch (err) {
        if (!req.current()) return;
        if (isUnauthenticatedError(err)) {
          const localItems = readGuestBag();
          bagQtyBySku.value = buildBagQtyBySkuMap(localItems);
          store.cartCount = countGuestBagQty(localItems);
        }
      }
    }

    watch(
      [
        () => store.user?.userId,
        () => store.identityVersion,
        () => consumerMode.value,
        () => bagRefreshKey.value,
      ],
      () => {
        loadCartSummary();
      },
      { immediate: true },
    );

    onMounted(() => {
      const initReq = initialScope.begin();
      const rawHash = window.__CAMPUS_TEST_ROUTE__ ? '' : location.hash || '';
      const qIdx = rawHash.indexOf('?');
      if (!preview && qIdx >= 0) {
        const params = new URLSearchParams(rawHash.slice(qIdx + 1));
        const initQ = params.get('q') || '';
        const initCat = params.get('category') || '';
        if (initQ) search.value = initQ;
        if (initCat) category.value = initCat;
      }
      if (designTheme.searchDraft) {
        search.value = designTheme.searchDraft;
        designTheme.searchDraft = '';
      }
      if (!preview && store.user && designTheme.openImageSearchAfterLogin) {
        designTheme.openImageSearchAfterLogin = false;
        imageSearchOpen.value = true;
      }
      if (!preview && (search.value.trim() || category.value)) {
        // 携带初始搜索词或类目时直接并行拉取基础元数据与筛选商品，跳过无意义的未筛选商品页请求。
        loadPublic({ signal: initReq.signal, skipProducts: true });
        loadSearch();
      } else {
        loadPublic({ signal: initReq.signal });
      }
      if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        document.addEventListener('mousedown', onDocClickPopovers);
        document.addEventListener('click', onDocClickPopovers);
        document.addEventListener('keydown', onDocKeyPopovers);
      }
    });

    watch(
      () => store.products,
      (list) => {
        if (!hasActiveSearch.value && Array.isArray(list) && list.length) {
          unscopedCatalogProducts.value = list.filter((p) => p && p.status === 'PUBLISHED');
        }
      },
      { immediate: true },
    );

    watch(
      () => store.homeResetVersion,
      () => {
        const hadFilter = Boolean(
          search.value.trim() ||
          category.value ||
          merchant.value ||
          inStockOnly.value ||
          sort.value !== 'popular' ||
          priceMin.value ||
          priceMax.value ||
          appliedMin.value != null ||
          appliedMax.value != null ||
          page.value > 1,
        );
        if (hadFilter) {
          resetFilters();
        }
      },
    );

    onUnmounted(() => {
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('mousedown', onDocClickPopovers);
        document.removeEventListener('click', onDocClickPopovers);
        document.removeEventListener('keydown', onDocKeyPopovers);
      }
    });

    function resolveSortEnum(value) {
      if (value === 'sales') return 'SALES_DESC';
      if (value === 'price') return 'PRICE_ASC';
      if (value === 'priceDesc') return 'PRICE_DESC';
      if (value === 'stock') return 'STOCK_DESC';
      return 'NEWEST';
    }

    async function retryLoad() {
      if (preview) return;
      if (hasActiveSearch.value) {
        if (!store.categories.length || !store.merchants.length) {
          const request = initialScope.begin();
          await Promise.all([
            api('/categories', { signal: request.signal })
              .then((c) => {
                if (request.current()) store.categories = c || [];
              })
              .catch(() => {}),
            api('/merchants/public', { signal: request.signal })
              .then((m) => {
                if (request.current()) store.merchants = m || [];
              })
              .catch(() => {}),
          ]);
          if (!request.current()) return;
        }
        return loadSearch();
      }
      return loadPublic({ signal: initialScope.begin().signal });
    }

    async function loadSearch({ syncUrl = false } = {}) {
      if (syncUrl) syncUrlQuery();
      if (search.value.trim()) recordHistory(search.value);
      if (preview) return;
      const request = scope.begin();
      const current = request.current;
      const stamp = beginPublicSearch();
      const params = {
        q: search.value,
        category: category.value,
        merchantId: merchant.value,
        minPriceCent: appliedMin.value,
        maxPriceCent: appliedMax.value,
        page: page.value,
        size: 20,
        sort: resolveSortEnum(sort.value),
      };
      store.loading = true;
      store.error = '';
      try {
        const result = await api('/products/page' + query(params), { signal: request.signal });
        if (!(current() && publicSearchCurrent(stamp))) return;
        store.products = result.items || [];
        store.publicPage = {
          page: result.page,
          size: result.size,
          total: result.total,
          hasNext: result.hasNext,
        };
      } catch (err) {
        if (current() && publicSearchCurrent(stamp)) store.error = formatErrorWithTrace(err);
      } finally {
        if (current() && publicSearchCurrent(stamp)) store.loading = false;
      }
    }

    function setCategory(c) {
      category.value = category.value === c ? '' : c;
      page.value = 1;
      loadSearch({ syncUrl: true });
    }

    function toggleMerchant(id) {
      merchant.value = merchant.value === id ? '' : id;
      storeMenuOpen.value = false;
      page.value = 1;
      loadSearch();
    }

    function selectHeaderStore(id) {
      merchant.value = id || '';
      storeMenuOpen.value = false;
      page.value = 1;
      loadSearch();
    }

    function clearMerchant() {
      merchant.value = '';
      storeMenuOpen.value = false;
      page.value = 1;
      loadSearch();
    }

    function resetChannel() {
      category.value = '';
      merchant.value = '';
      page.value = 1;
      loadSearch({ syncUrl: true });
    }

    function scrollToResults() {
      const el = resultsSectionRef.value;
      if (!el || typeof el.scrollIntoView !== 'function') return;
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }

    function triggerBanner(b) {
      if (b?.categoryCode) {
        category.value = b.categoryCode;
        search.value = '';
      } else if (b?.keyword) {
        search.value = b.keyword;
        category.value = '';
      }
      page.value = 1;
      loadSearch({ syncUrl: true });
      scrollToResults();
    }

    function triggerSeckillSort() {
      sort.value = 'price';
      page.value = 1;
      loadSearch();
    }

    function applyKeyword(word) {
      search.value = word;
      searchSuggestOpen.value = false;
      page.value = 1;
      loadSearch({ syncUrl: true });
      scrollToResults();
    }

    function submitSearch() {
      searchSuggestOpen.value = false;
      page.value = 1;
      loadSearch({ syncUrl: true });
      scrollToResults();
    }

    function closeSearchSuggest() {
      searchSuggestOpen.value = false;
    }

    function clearSearchInput() {
      search.value = '';
      searchSuggestOpen.value = false;
      page.value = 1;
      loadSearch({ syncUrl: true });
    }

    function applyPricePreset(preset) {
      priceMin.value = preset.min;
      priceMax.value = preset.max;
      pricePresetOpen.value = false;
      applyPrice();
    }

    /** 卡片优先选择命中价格区间且有货的最低有效规格，无现货时再回退至缺货规格。 */
    function cardSku(p) {
      return selectCardSku(p, {
        minPriceCent: appliedMin.value,
        maxPriceCent: appliedMax.value,
      });
    }

    function cardPriceCent(p) {
      return cardSku(p)?.priceCent;
    }

    function hasMultipleActiveSkus(p) {
      return (p?.skus || []).filter((s) => s.status === 'ACTIVE').length > 1;
    }

    function activeSkuCount(p) {
      return (p?.skus || []).filter((s) => s.status === 'ACTIVE').length;
    }

    function hasPriceSpread(p) {
      const prices = (p?.skus || [])
        .filter((s) => s.status === 'ACTIVE' && Number(s.priceCent) > 0)
        .map((s) => Number(s.priceCent));
      return prices.length > 1 && Math.max(...prices) > Math.min(...prices);
    }

    function shortStoreLabel(p) {
      return formatShortStoreLabel(
        p?.merchantStoreName || p?.merchantName || shopName(p?.merchantId),
      );
    }

    function categoryAdvantage(p) {
      return resolveCategoryPriceAdvantage(p, shown.value);
    }

    /** 卡片单行克制决策微标：优先透出真实库存稀缺与服务端推荐理由，绝不虚构销量/评分/划线价。 */
    function cardDecisionBadge(p) {
      const stock = available(p);
      if (stock <= 0) return { text: '暂时缺货', tone: 'is-muted' };
      if (stock <= 5) return { text: '仅剩 ' + stock + ' 件', tone: 'is-scarce' };
      const reason = recommendationReasonOf(p?.productId);
      if (reason?.label) {
        return { text: reason.label, tone: 'is-reason', title: reason.detail || undefined };
      }
      const adv = categoryAdvantage(p);
      if (adv) return { text: adv, tone: 'is-brand' };
      if (p?.tag) return { text: String(p.tag), tone: 'is-brand' };
      return { text: '现货立取', tone: 'is-brand' };
    }

    /** 卡片右侧浅灰辅助履约/规格文案（仅呈现真实规格或履约事实，杜绝假销量与大库存数字）。 */
    function cardSecondaryHint(p) {
      if (available(p) <= 0) return '补货中';
      if (hasMultipleActiveSkus(p)) return activeSkuCount(p) + ' 种规格';
      const spec = String(cardSku(p)?.specKey || '').trim();
      if (spec && spec !== '标准装' && spec !== '默认规格') return spec;
      return '到店自提';
    }

    function togglePriceSort() {
      sort.value = sort.value === 'price' ? 'priceDesc' : 'price';
      page.value = 1;
      loadSearch();
    }

    function cardQty(p) {
      const skuId = cardSku(p)?.skuId;
      if (!skuId) return 0;
      return Number(bagQtyBySku.value[skuId] || 0);
    }

    function onBagChange(nextMap) {
      bagQtyBySku.value = nextMap || {};
    }

    function askAiFromSearch() {
      const q = String(search.value || '').trim();
      if (q) {
        designTheme.aiPromptDraft = q;
        designTheme.aiAutoSubmit = true;
      }
      go('/ai');
    }

    function yuanToCent(raw) {
      const text = String(raw ?? '').trim();
      if (!text) return null;
      if (!/^\d+(\.\d{1,2})?$/.test(text)) return NaN;
      const [whole, fraction = ''] = text.split('.');
      if (whole.length > 9) return NaN;
      return Number(whole) * 100 + Number((fraction + '00').slice(0, 2));
    }

    function applyPrice() {
      const min = yuanToCent(priceMin.value);
      const max = yuanToCent(priceMax.value);
      if (Number.isNaN(min) || Number.isNaN(max)) {
        priceError.value = '价格条件无效：请填写非负金额，最多两位小数';
        return;
      }
      if (min != null && max != null && min > max) {
        priceError.value = '价格条件无效：最低价不能高于最高价';
        return;
      }
      priceError.value = '';
      appliedMin.value = min;
      appliedMax.value = max;
      page.value = 1;
      loadSearch();
    }

    function clearPrice() {
      priceMin.value = '';
      priceMax.value = '';
      appliedMin.value = null;
      appliedMax.value = null;
      priceError.value = '';
      page.value = 1;
      loadSearch();
    }

    function resetFilters() {
      search.value = '';
      category.value = '';
      merchant.value = '';
      inStockOnly.value = false;
      sort.value = 'popular';
      priceMin.value = '';
      priceMax.value = '';
      appliedMin.value = null;
      appliedMax.value = null;
      priceError.value = '';
      page.value = 1;
      loadSearch({ syncUrl: true });
    }

    function openDetailInNewTab(p) {
      if (!p?.productId) return;
      const targetPath = '/detail/' + pathId(p.productId);
      if (
        typeof window !== 'undefined' &&
        typeof window.open === 'function' &&
        window.location?.protocol !== 'about:'
      ) {
        const base = window.location.href.split('#')[0];
        window.open(base + '#' + targetPath, '_blank', 'noopener,noreferrer');
        return;
      }
      go(targetPath);
    }

    /** 即时零售标品一键加购：现货卡片点 + 直接加默认现货规格（未登录暂存本地购物袋，登录走服务端实时复验）。 */
    async function stepCardQty(p, delta) {
      if (preview) {
        openDetailInNewTab(p);
        return;
      }
      if (quickAddingId.value) return;
      const targetSku = cardSku(p);
      if (!targetSku?.skuId) {
        openDetailInNewTab(p);
        return;
      }
      const currentQty = Number(bagQtyBySku.value[targetSku.skuId] || 0);
      const nextQty = currentQty + delta;
      if (delta > 0 && Number(targetSku.available || 0) < Math.max(1, nextQty)) {
        notify('已达当前可售库存上限');
        return;
      }

      if (!store.user) {
        const res = upsertGuestBagItem(
          {
            skuId: targetSku.skuId,
            productId: p.productId,
            title: p.title,
            specKey: targetSku.specKey || '标准装',
            imageUrl: p.imageUrl || '',
            merchantId: p.merchantId || 'unknown',
            merchantName: p.merchantStoreName || p.merchantName || shopName(p.merchantId),
            priceCent: Number(targetSku.priceCent || 0),
            available: Number(targetSku.available || 0),
          },
          delta,
        );
        bagQtyBySku.value = buildBagQtyBySkuMap(res.items);
        store.cartCount = countGuestBagQty(res.items);
        bagRefreshKey.value += 1;
        if (delta > 0 && currentQty === 0) {
          notify('已加入购物车（结算时登录同步）');
        } else if (res.capped) {
          notify('已达当前可售库存上限');
        }
        return;
      }

      const valid = scope.capture();
      quickAddingId.value = p.productId;
      try {
        if (delta > 0 && currentQty === 0) {
          const current = await api('/products/' + pathId(p.productId));
          const real = current.skus?.find((s) => s.skuId === targetSku.skuId);
          if (!real || real.status !== 'ACTIVE' || Number(real.available) < 1) {
            throw new Error('该商品暂时缺货');
          }
          if (!valid()) return;
          await api('/cart', { method: 'POST', body: { skuId: real.skuId, quantity: 1 } });
          if (!valid()) return;
          bagQtyBySku.value = { ...bagQtyBySku.value, [real.skuId]: 1 };
          store.cartCount = Number(store.cartCount || 0) + 1;
          bagRefreshKey.value += 1;
          notify('已加入购物车');
        } else if (nextQty > 0) {
          await api('/cart', {
            method: 'PUT',
            body: { skuId: targetSku.skuId, quantity: nextQty },
          });
          if (!valid()) return;
          bagQtyBySku.value = { ...bagQtyBySku.value, [targetSku.skuId]: nextQty };
          store.cartCount = Math.max(0, Number(store.cartCount || 0) + (nextQty - currentQty));
          bagRefreshKey.value += 1;
        } else {
          await api('/cart/' + pathId(targetSku.skuId), { method: 'DELETE' });
          if (!valid()) return;
          const nextMap = { ...bagQtyBySku.value };
          delete nextMap[targetSku.skuId];
          bagQtyBySku.value = nextMap;
          store.cartCount = Math.max(0, Number(store.cartCount || 0) - currentQty);
          bagRefreshKey.value += 1;
        }
      } catch (err) {
        if (valid()) {
          if (isUnauthenticatedError(err)) {
            openLogin({ reason: AUTH_PROMPTS.addToCart });
          } else {
            notify(formatErrorWithTrace(err));
          }
        }
      } finally {
        if (valid()) quickAddingId.value = '';
      }
    }

    function openBagLogin() {
      openLogin({
        reason: AUTH_PROMPTS.checkoutSync,
        onSuccess: () => {
          go('/cart');
        },
      });
    }

    function openImageSearchLogin() {
      imageSearchOpen.value = false;
      openLogin({
        reason: AUTH_PROMPTS.aiImageSearch,
        onSuccess: () => {
          designTheme.openImageSearchAfterLogin = true;
        },
      });
    }

    function goCheckoutFromFloating() {
      if (preview || store.user) {
        go('/cart');
        return;
      }
      openBagLogin();
    }

    function productTagTone(tag) {
      const label = String(tag || '').trim();
      if (!label) return 'is-instock';
      if (['0糖', '当季', '鲜切', '低糖', '鲜果'].some((k) => label.includes(k))) {
        return 'is-fresh';
      }
      if (['精选', '严选', '冷萃', '自习', '常备', '刚需'].some((k) => label.includes(k))) {
        return 'is-curated';
      }
      return 'is-promo';
    }

    async function quickAdd(p) {
      // 多规格商品点击 + 触发原有规格选择逻辑，避免误加默认规格；单规格标品直接原地加购 1 件。
      if (hasMultipleActiveSkus(p)) {
        openDetailInNewTab(p);
        return;
      }
      await stepCardQty(p, 1);
    }

    function recommendationReasonOf(productId) {
      return resolveDiscoveryRecommendationReason(discovery.value, productId);
    }

    function categoryName(code) {
      return categories.value.find((c) => c.code === code)?.name || code || '校园好物推荐';
    }

    return {
      store,
      go,
      pathId,
      money,
      categoryName,
      openLogin,
      openBagLogin,
      openImageSearchLogin,
      goCheckoutFromFloating,
      splitPrice: splitPriceParts,
      cardPriceParts: formatCardPriceParts,
      discoveryMinPriceCent,
      available,
      shopName,
      preview,
      consumerMode,
      searchPlaceholder,
      discovery,
      showDiscoveryFloors,
      discoveryFloors,
      keywords,
      hotDropdownKeywords,
      searchHistory,
      clearSearchHistory,
      closeSearchSuggest,
      search,
      category,
      merchant,
      inStockOnly,
      sort,
      page,
      priceMin,
      priceMax,
      priceActive,
      priceError,
      pageInfo,
      categories,
      shops,
      shown,
      bannerProducts,
      seckillProducts,
      storePhotoByMerchantId,
      currentShopName,
      quickAddingId,
      bagQtyBySku,
      bagRefreshKey,
      imageSearchOpen,
      storeMenuOpen,
      searchSuggestOpen,
      pricePresetOpen,
      storeSwitcherRef,
      searchBundleRef,
      priceFilterRef,
      resultsSectionRef,
      PRICE_PRESETS,
      searchMatches,
      storeInStockCount,
      applyPricePreset,
      activeMerchantObj,
      cardSku,
      cardPriceCent,
      hasMultipleActiveSkus,
      activeSkuCount,
      hasPriceSpread,
      shortStoreLabel,
      categoryAdvantage,
      cardDecisionBadge,
      cardSecondaryHint,
      togglePriceSort,
      unpaidCount,
      pickupCount,
      favoriteCount,
      hasAnyFilterActive,
      cardQty,
      onBagChange,
      askAiFromSearch,
      loadSearch,
      submitSearch,
      clearSearchInput,
      retryLoad,
      setCategory,
      toggleMerchant,
      selectHeaderStore,
      clearMerchant,
      resetChannel,
      triggerBanner,
      triggerSeckillSort,
      applyKeyword,
      applyPrice,
      clearPrice,
      resetFilters,
      openDetailInNewTab,
      stepCardQty,
      quickAdd,
      productTagTone,
      recommendationReasonOf,
    };
  },
};
</script>

<template>
  <ConsumerShell active="home">
    <template v-if="consumerMode === 'taobao'" #header-store>
      <div ref="storeSwitcherRef" class="header-store-switcher">
        <button
          type="button"
          class="header-store-trigger"
          :class="{ 'is-open': storeMenuOpen }"
          :aria-expanded="storeMenuOpen"
          aria-label="切换校园自提门店"
          @click="storeMenuOpen = !storeMenuOpen"
        >
          <Icon name="pin" :size="14" class="header-store-pin" />
          <div class="header-store-text">
            <strong>{{
              activeMerchantObj ? activeMerchantObj.name : '全校 ' + (shops.length || 4) + ' 家门店'
            }}</strong>
            <small v-if="activeMerchantObj?.location || activeMerchantObj?.storeName">{{
              activeMerchantObj.location || activeMerchantObj.storeName
            }}</small>
          </div>
          <Icon
            name="chevronDown"
            :size="13"
            class="header-store-chevron"
            :class="{ rotated: storeMenuOpen }"
          />
        </button>
        <div
          v-if="storeMenuOpen"
          class="header-store-menu tb25-popover-panel"
          role="menu"
          aria-label="选择自提门店"
        >
          <div class="tb25-store-pop-head">
            <strong>选择门店</strong>
            <span>{{ shops.length || 4 }} 家营业中</span>
          </div>
          <button
            type="button"
            role="menuitem"
            class="tb25-store-pop-all"
            :class="{ active: !merchant }"
            @click="selectHeaderStore('')"
          >
            <span class="tb25-store-pop-icon"><Icon name="store" :size="16" /></span>
            <div class="tb25-store-pop-copy">
              <strong>全部校内门店</strong>
              <small>共 {{ storeInStockCount('') }} 款在售</small>
            </div>
            <Icon v-if="!merchant" name="check" :size="15" class="tb25-pop-check" />
          </button>
          <div class="tb25-store-pop-list">
            <div
              v-for="m in shops"
              :key="'hs-' + m.merchantId"
              class="tb25-store-pop-row"
              :class="{ active: merchant === m.merchantId }"
            >
              <button
                type="button"
                role="menuitem"
                class="tb25-store-pop-main"
                @click="selectHeaderStore(m.merchantId)"
              >
                <ProductImage
                  class="tb25-store-pop-avatar"
                  :src="storePhotoByMerchantId(m.merchantId)"
                  :alt="m.name"
                />
                <div class="tb25-store-pop-copy">
                  <strong>{{ m.name }}</strong>
                  <small>{{ m.location || m.storeName || '校内门店' }}</small>
                </div>
                <span class="tb25-store-pop-count">{{ storeInStockCount(m.merchantId) }}款</span>
                <Icon
                  v-if="merchant === m.merchantId"
                  name="check"
                  :size="15"
                  class="tb25-pop-check"
                />
              </button>
              <button
                type="button"
                class="tb25-store-pop-enter"
                :aria-label="'进入 ' + m.name"
                @click.stop="
                  storeMenuOpen = false;
                  go('/shops/' + pathId(m.merchantId));
                "
              >
                进店
              </button>
            </div>
          </div>
        </div>
      </div>
    </template>

    <template #header-search>
      <div class="header-search-bundle">
        <div class="header-search-row">
          <div ref="searchBundleRef" class="header-search-box-wrap">
            <div class="big-search" :class="{ 'is-focused': searchSuggestOpen }">
              <Icon name="search" :size="17" class="big-search-icon" />
              <input
                v-model="search"
                :placeholder="searchPlaceholder"
                aria-label="搜索校园商品"
                :aria-expanded="searchSuggestOpen"
                aria-haspopup="listbox"
                @focus="searchSuggestOpen = true"
                @click="searchSuggestOpen = true"
                @keydown.enter="submitSearch"
                @keydown.escape="closeSearchSuggest"
              />
              <button
                v-if="search"
                type="button"
                class="big-search-clear"
                aria-label="清空搜索词"
                @mousedown.prevent
                @click="clearSearchInput"
              >
                <Icon name="x" :size="14" />
              </button>
              <button type="button" @click="submitSearch">搜索</button>
            </div>

            <!-- 聚焦弹出淘宝式热门搜索下拉浮层（严格锚定主搜索框本体，左右边缘 1:1 对齐，不延伸至以图找货下方） -->
            <div
              v-if="searchSuggestOpen"
              class="tb25-search-suggest tb25-popover-panel"
              role="region"
              aria-label="热门搜索与联想推荐"
            >
              <div v-if="searchMatches.length" class="tb25-suggest-section">
                <div class="tb25-suggest-head">
                  <strong>相关商品</strong>
                  <button
                    type="button"
                    class="tb25-suggest-all"
                    @mousedown.prevent
                    @click="submitSearch"
                  >
                    搜索「{{ search.trim() }}」全部结果 →
                  </button>
                </div>
                <div class="tb25-suggest-products">
                  <button
                    v-for="item in searchMatches"
                    :key="'sug-' + item.productId"
                    type="button"
                    class="tb25-suggest-product-row"
                    @mousedown.prevent
                    @click="
                      searchSuggestOpen = false;
                      openDetailInNewTab(item);
                    "
                  >
                    <ProductImage
                      class="tb25-suggest-thumb"
                      :src="item.imageUrl"
                      :alt="item.title"
                    />
                    <div class="tb25-suggest-copy">
                      <strong>{{ item.title }}</strong>
                      <small
                        >{{ shortStoreLabel(item) }} ·
                        {{ cardSku(item)?.specKey || '标准装' }}</small
                      >
                    </div>
                    <b class="tb25-suggest-price"
                      >¥{{ (Number(cardSku(item)?.priceCent || 0) / 100).toFixed(2) }}</b
                    >
                  </button>
                </div>
              </div>

              <div v-if="searchHistory.length" class="tb25-suggest-section">
                <div class="tb25-suggest-head">
                  <strong>最近搜索</strong>
                  <button
                    type="button"
                    class="tb25-suggest-clear"
                    @mousedown.prevent
                    @click="clearSearchHistory"
                  >
                    清空
                  </button>
                </div>
                <div class="tb25-suggest-chips">
                  <button
                    v-for="h in searchHistory"
                    :key="'sh-' + h"
                    type="button"
                    class="tb25-suggest-chip"
                    @mousedown.prevent
                    @click="applyKeyword(h)"
                  >
                    <Icon name="clock" :size="13" /><span>{{ h }}</span>
                  </button>
                </div>
              </div>

              <div class="tb25-suggest-section">
                <div class="tb25-suggest-head">
                  <strong>热门搜索</strong>
                </div>
                <div class="tb25-hot-capsules popular-tags">
                  <button
                    v-for="(k, ki) in hotDropdownKeywords"
                    :key="'hot-' + k"
                    type="button"
                    class="tb25-hot-capsule"
                    :class="{ active: search === k, 'is-hot-lead': ki === 0 }"
                    @mousedown.prevent
                    @click="applyKeyword(k)"
                  >
                    <Icon v-if="ki === 0" name="flame" :size="13" class="hot-lead-icon" />
                    <span>{{ k }}</span>
                  </button>
                </div>
              </div>
            </div>
          </div>

          <button
            type="button"
            class="big-search-camera-btn"
            aria-label="以图找货"
            title="上传图片搜索校内相似商品"
            @click="imageSearchOpen = true"
          >
            <Icon name="camera" :size="16" />
            <span class="camera-btn-label">以图找货</span>
          </button>
        </div>
      </div>
    </template>

    <HomeDiscoveryBanner
      :consumer-mode="consumerMode"
      :categories="categories"
      :shops="shops"
      :products="bannerProducts"
      :seckill-products="seckillProducts"
      :category="category"
      :merchant="merchant"
      :discovery="discovery"
      :show-discovery-floors="showDiscoveryFloors"
      :preview="preview"
      :user="store.user"
      :cart-count="store.cartCount || 0"
      :unpaid-count="unpaidCount"
      :pickup-count="pickupCount"
      :favorite-count="favoriteCount"
      :card-price-cent="cardPriceCent"
      @select-category="setCategory"
      @toggle-merchant="toggleMerchant"
      @clear-merchant="clearMerchant"
      @reset-channel="resetChannel"
      @trigger-banner="triggerBanner"
      @trigger-seckill-sort="triggerSeckillSort"
      @open-quick-detail="openDetailInNewTab"
      @open-login="openLogin"
    />

    <div
      :class="
        consumerMode === 'taobao' ? 'home-instant-layout is-full-feed' : 'home-classic-layout'
      "
    >
      <section ref="resultsSectionRef" class="reco-section">
        <div :class="{ 'home-decision-sticky': consumerMode === 'taobao' }">
          <div v-if="consumerMode === 'taobao'" class="campus-cat-bar-wrap" aria-label="商品分类">
            <div class="campus-cat-strip">
              <button
                type="button"
                class="campus-cat-tab"
                :class="{ active: !category }"
                @click="resetChannel"
              >
                <span>全部商品</span>
              </button>
              <button
                v-for="c in categories"
                :key="'cat-tab-' + c.code"
                type="button"
                class="campus-cat-tab category-item"
                :class="{ categoryActive: category === c.code }"
                @click="setCategory(c.code)"
              >
                <span>{{ c.name }}</span>
              </button>
            </div>
          </div>
          <div v-else-if="consumerMode === 'jd'" class="jd-floor-heading">
            <span class="jd-floor-deco" aria-hidden="true"></span>
            <h2>全部商品</h2>
            <span class="jd-floor-deco" aria-hidden="true"></span>
          </div>
          <div v-else-if="consumerMode === 'youpin'" class="yp-floor-heading">
            <h2>全部商品</h2>
            <span>严选校园品质好物 · 到店凭码即取</span>
          </div>

          <div class="feed-sticky-bar">
            <div class="feed-bar-left">
              <div v-if="consumerMode === 'taobao'" class="tb-feed-title">
                <h2>
                  {{
                    activeMerchantObj
                      ? shortStoreLabel(activeMerchantObj)
                      : category
                        ? categoryName(category)
                        : '校园好物推荐'
                  }}
                </h2>
                <button
                  v-if="category || merchant"
                  type="button"
                  class="tb-feed-clear-pill"
                  @click="resetFilters"
                >
                  全部
                </button>
              </div>
              <div class="sort-tabs">
                <button
                  type="button"
                  :class="{ active: sort === 'popular' }"
                  @click="
                    sort = 'popular';
                    page = 1;
                    loadSearch();
                  "
                >
                  精选
                </button>
                <button
                  type="button"
                  :class="{ active: sort === 'sales' }"
                  @click="
                    sort = 'sales';
                    page = 1;
                    loadSearch();
                  "
                >
                  热销
                </button>
                <button
                  type="button"
                  class="sort-price-pill"
                  :class="{
                    active: sort === 'price' || sort === 'priceDesc',
                    'is-asc': sort === 'price',
                    'is-desc': sort === 'priceDesc',
                  }"
                  @click="togglePriceSort"
                >
                  <span>价格</span>
                  <span class="sort-price-arrows" aria-hidden="true">
                    <span class="sort-arrow-up">↑</span>
                    <span class="sort-arrow-down">↓</span>
                  </span>
                </button>
              </div>
            </div>
            <div class="feed-bar-right">
              <button
                v-if="consumerMode === 'taobao'"
                type="button"
                role="switch"
                class="instock-switch-btn"
                :class="{ active: inStockOnly }"
                :aria-checked="inStockOnly"
                @click="inStockOnly = !inStockOnly"
              >
                <span class="instock-switch-track" aria-hidden="true">
                  <span class="instock-switch-thumb"></span>
                </span>
                <span class="instock-switch-label">仅看现货</span>
              </button>
              <div ref="priceFilterRef" class="price-filter" aria-label="价格筛选">
                <input
                  v-model="priceMin"
                  inputmode="decimal"
                  placeholder="¥最低"
                  aria-label="最低价（元）"
                  @focus="pricePresetOpen = true"
                  @keydown.enter="applyPrice"
                />
                <span class="price-filter-dash" aria-hidden="true">-</span>
                <input
                  v-model="priceMax"
                  inputmode="decimal"
                  placeholder="¥最高"
                  aria-label="最高价（元）"
                  @focus="pricePresetOpen = true"
                  @keydown.enter="applyPrice"
                />
                <button
                  v-if="priceMin.trim() || priceMax.trim()"
                  type="button"
                  class="price-apply-btn"
                  @click="applyPrice"
                >
                  应用
                </button>
                <button
                  v-if="priceActive"
                  type="button"
                  class="price-clear-btn"
                  @click="clearPrice"
                >
                  清除价格
                </button>
                <button
                  v-if="hasAnyFilterActive"
                  type="button"
                  class="price-filter-reset"
                  @click="resetFilters"
                >
                  重置筛选
                </button>
                <div
                  v-if="consumerMode === 'taobao' && pricePresetOpen"
                  class="tb25-price-presets tb25-popover-panel"
                  aria-label="快捷预算区间"
                >
                  <span class="tb25-preset-title">快捷预算</span>
                  <div class="tb25-preset-list">
                    <button
                      v-for="preset in PRICE_PRESETS"
                      :key="preset.label"
                      type="button"
                      class="tb25-preset-pill"
                      @click="applyPricePreset(preset)"
                    >
                      {{ preset.label }}
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>

        <div v-if="priceError" class="inline-error price-filter-error" role="alert">
          <Icon name="alert" :size="16" />{{ priceError }}
        </div>
        <div v-if="store.loading" class="ui-skeleton-grid" role="status" aria-label="正在加载商品">
          <div v-for="n in 10" :key="'sk-' + n" class="ui-skeleton-card">
            <span class="ui-skeleton ui-skeleton-media"></span>
            <span class="ui-skeleton ui-skeleton-line"></span>
            <span class="ui-skeleton ui-skeleton-line is-short"></span>
            <span class="ui-skeleton ui-skeleton-price"></span>
          </div>
        </div>
        <div v-if="store.error" class="inline-error">
          <Icon name="alert" :size="18" />{{ store.error }}
          <button v-if="!preview" type="button" class="outline-button small" @click="retryLoad()">
            重试
          </button>
        </div>
        <StatusPanel
          v-if="!store.loading && !shown.length && !store.error"
          state="empty"
          message="暂无符合条件的商品"
          action-label="查看全部"
          @retry="resetFilters"
        />

        <div :class="['home-product-grid', 'grid-' + consumerMode]">
          <article
            v-for="p in shown"
            :key="p.productId"
            :class="[
              'home-product',
              'card-' + consumerMode,
              { 'is-soldout-card': available(p) <= 0 },
            ]"
            @click="openDetailInNewTab(p)"
          >
            <div class="home-product-photo">
              <ProductImage :src="p.imageUrl" :alt="p.title" />
              <span v-if="consumerMode === 'taobao'" class="product-photo-store-pill">
                <Icon name="pin" :size="11" />
                <span>{{ shortStoreLabel(p) }}</span>
              </span>
              <span
                v-if="consumerMode === 'taobao' && available(p) <= 0"
                class="product-photo-soldout-mask"
              >
                已售罄
              </span>
              <span
                v-else-if="
                  consumerMode !== 'taobao' &&
                  consumerMode !== 'youpin' &&
                  (p.tag || available(p) <= 10)
                "
                class="product-photo-badge"
                :class="{
                  'is-soldout': available(p) <= 0,
                  'is-scarce': !p.tag && available(p) > 0 && available(p) <= 10,
                }"
              >
                {{ available(p) <= 0 ? '已售罄' : p.tag ? p.tag : '仅剩 ' + available(p) + ' 件' }}
              </span>
              <span
                v-else-if="consumerMode === 'youpin' && available(p) <= 0"
                class="product-photo-badge is-soldout"
              >
                已售罄
              </span>
            </div>

            <div class="home-product-info">
              <div class="home-product-title-line">
                <span v-if="consumerMode === 'jd'" class="rtl-inline-tag is-jd" aria-hidden="true"
                  >自营</span
                >
                <a
                  class="home-product-title-link"
                  :href="'#/detail/' + pathId(p.productId)"
                  target="_blank"
                  rel="noopener noreferrer"
                  @click.prevent.stop="openDetailInNewTab(p)"
                >
                  {{ p.title }}
                </a>
              </div>

              <div v-if="consumerMode === 'youpin'" class="yp-card-subtitle">
                <span>{{
                  p.description || p.merchantStoreName || p.merchantName || shopName(p.merchantId)
                }}</span>
                <span class="product-meta-dot">·</span>
                <span>{{ cardSku(p)?.specKey || '标准装' }}</span>
              </div>
              <div v-else-if="consumerMode === 'xiaohongshu'" class="xhs-card-spec-row">
                <span>{{ cardSku(p)?.specKey || '标准装' }}</span>
                <span v-if="available(p) > 0 && available(p) <= 10" class="xhs-scarce-text"
                  >剩 {{ available(p) }}</span
                >
              </div>
              <div v-else-if="consumerMode === 'taobao'" class="product-decision-row">
                <span
                  class="product-micro-tag"
                  :class="cardDecisionBadge(p).tone"
                  :title="cardDecisionBadge(p).title"
                >
                  {{ cardDecisionBadge(p).text }}
                </span>
                <span class="product-micro-meta">{{ cardSecondaryHint(p) }}</span>
              </div>
              <div v-else class="product-store-meta">
                <span class="product-store-name">{{
                  p.merchantStoreName || p.merchantName || shopName(p.merchantId)
                }}</span>
                <span class="product-meta-dot">·</span>
                <span class="product-spec-copy">{{ cardSku(p)?.specKey || '标准装' }}</span>
              </div>

              <div v-if="consumerMode === 'xiaohongshu'" class="xhs-note-footer">
                <div class="xhs-note-author">
                  <ProductImage
                    class="xhs-author-avatar"
                    :src="storePhotoByMerchantId(p.merchantId)"
                    alt=""
                  />
                  <span>{{ p.merchantStoreName || p.merchantName || shopName(p.merchantId) }}</span>
                </div>
                <div class="xhs-note-price-act">
                  <span class="price-main rtl-price">
                    <em class="yen">¥</em
                    ><b class="int">{{ cardPriceParts(cardSku(p)?.priceCent).int }}</b
                    ><i class="dec">{{ cardPriceParts(cardSku(p)?.priceCent).dec }}</i
                    ><small v-if="hasPriceSpread(p)" class="qi"> 起</small>
                  </span>
                  <button
                    type="button"
                    class="rtl-plus-btn"
                    :class="{ 'is-soldout-btn': available(p) <= 0 }"
                    :disabled="quickAddingId === p.productId || available(p) <= 0"
                    :aria-label="available(p) <= 0 ? '已售罄 ' + p.title : '加购 ' + p.title"
                    @click.stop="quickAdd(p)"
                  >
                    <template v-if="available(p) <= 0">已售罄</template>
                    <template v-else>
                      <Icon name="plus" :size="14" />
                      <em v-if="cardQty(p)" class="rtl-plus-badge">{{ cardQty(p) }}</em>
                    </template>
                  </button>
                </div>
              </div>

              <div v-else class="product-price-row">
                <span class="price-main rtl-price">
                  <em class="yen">¥</em
                  ><b class="int">{{ cardPriceParts(cardSku(p)?.priceCent).int }}</b
                  ><i class="dec">{{ cardPriceParts(cardSku(p)?.priceCent).dec }}</i
                  ><small v-if="hasPriceSpread(p)" class="qi"> 起</small>
                </span>
                <button
                  v-if="available(p) <= 0"
                  type="button"
                  class="rtl-plus-btn is-soldout-btn"
                  disabled
                  :aria-label="'已售罄 ' + p.title"
                >
                  已售罄
                </button>
                <div
                  v-else-if="
                    consumerMode === 'taobao' && cardQty(p) > 0 && !hasMultipleActiveSkus(p)
                  "
                  class="card-inline-stepper"
                  @click.stop
                >
                  <button
                    type="button"
                    class="card-step-btn"
                    :aria-label="'减少 ' + p.title"
                    :disabled="quickAddingId === p.productId"
                    @click="stepCardQty(p, -1)"
                  >
                    <Icon name="minus" :size="12" :stroke="2.6" />
                  </button>
                  <span class="card-step-qty">{{ cardQty(p) }}</span>
                  <button
                    type="button"
                    class="card-step-btn is-plus"
                    :aria-label="'增加 ' + p.title"
                    :disabled="
                      quickAddingId === p.productId ||
                      cardQty(p) >= Number(cardSku(p)?.available || 0)
                    "
                    @click="stepCardQty(p, 1)"
                  >
                    <Icon name="plus" :size="12" :stroke="2.6" />
                  </button>
                </div>
                <button
                  v-else
                  type="button"
                  class="rtl-plus-btn is-instant-add"
                  :disabled="quickAddingId === p.productId"
                  :aria-label="hasMultipleActiveSkus(p) ? '选规格 ' + p.title : '加购 ' + p.title"
                  :title="hasMultipleActiveSkus(p) ? '查看规格并加购' : '加入购物车'"
                  @click.stop="quickAdd(p)"
                >
                  <Icon name="plus" :size="15" :stroke="2.4" />
                  <em v-if="cardQty(p)" class="rtl-plus-badge">{{ cardQty(p) }}</em>
                </button>
              </div>
            </div>
          </article>
        </div>

        <UiPagination
          v-if="!preview && pageInfo.total > 0"
          :page="page"
          :has-next="pageInfo.hasNext"
          :busy="store.loading"
          @previous="
            page--;
            loadSearch();
          "
          @next="
            page++;
            loadSearch();
          "
        >
          共 {{ pageInfo.total }} 件
        </UiPagination>
      </section>

      <HomePickupBag
        v-if="consumerMode === 'taobao'"
        :active-merchant-id="merchant"
        :active-store-name="activeMerchantObj?.name || ''"
        :active-store-location="activeMerchantObj?.location || activeMerchantObj?.storeName || ''"
        :refresh-key="bagRefreshKey"
        :preview="preview"
        @open-login="openBagLogin"
        @bag-change="onBagChange"
      />
    </div>

    <!-- 校内自提门店横栏（不挤占首屏商品曝光，兼顾全端 1 键按门店筛选） -->
    <section
      v-if="consumerMode === 'taobao' && shops.length"
      class="reco-section campus-stores-strip"
      aria-label="校内自提门店"
    >
      <div class="campus-stores-head">
        <h2>校内自提门店</h2>
        <button v-if="merchant" type="button" class="tb-feed-clear-pill" @click="clearMerchant">
          查看全部门店
        </button>
      </div>
      <div class="campus-stores-grid">
        <button
          v-for="m in shops"
          :key="'store-strip-' + m.merchantId"
          type="button"
          class="campus-store-card merchant-card"
          :class="{ active: merchant === m.merchantId }"
          @click="toggleMerchant(m.merchantId)"
        >
          <span class="campus-store-icon"><Icon name="store" :size="16" /></span>
          <div class="campus-store-copy">
            <strong>{{ m.name }}</strong>
            <small>{{ m.location || m.storeName || '校内自提点' }}</small>
          </div>
          <Icon name="chevronRight" :size="14" class="campus-store-arrow" />
        </button>
      </div>
    </section>

    <!-- 个性化推荐与热销榜置于主货架下方，确保首屏优先呈现可筛选、可一键加购的现货目录 -->
    <template v-if="discoveryFloors.length">
      <section
        v-for="floor in discoveryFloors"
        :key="floor.title"
        :aria-label="floor.title"
        class="reco-section discovery-secondary-floor"
      >
        <h2>{{ floor.title }}</h2>
        <div :class="['home-product-grid', 'grid-' + consumerMode]">
          <button
            v-for="p in floor.items"
            :key="p.productId"
            type="button"
            class="discovery-product"
            :title="recommendationReasonOf(p.productId)?.detail || undefined"
            @click="openDetailInNewTab(p)"
          >
            <div class="home-product-photo">
              <ProductImage :src="p.imageUrl" alt="" />
              <span
                v-if="recommendationReasonOf(p.productId)?.label"
                class="discovery-reason-badge"
                :title="recommendationReasonOf(p.productId)?.detail || undefined"
              >
                {{ recommendationReasonOf(p.productId)?.label }}
              </span>
            </div>
            <div class="home-product-info">
              <span>{{ p.title }}</span>
              <small
                v-if="recommendationReasonOf(p.productId)?.detail"
                class="discovery-reason-detail"
                :title="recommendationReasonOf(p.productId)?.detail"
              >
                {{ recommendationReasonOf(p.productId)?.detail }}
              </small>
              <b>{{ money(discoveryMinPriceCent(p)) }}</b>
            </div>
          </button>
        </div>
      </section>
    </template>

    <div
      v-if="store.cartCount > 0 && !preview"
      class="floating-cart-pill"
      :class="{ 'hide-on-desktop-bag': consumerMode === 'taobao' }"
    >
      <span>已选 {{ store.cartCount }} 件商品</span>
      <button type="button" aria-label="去结算" @click="goCheckoutFromFloating">
        去结算 <Icon name="chevronRight" :size="14" />
      </button>
    </div>

    <footer class="campus-footer" aria-label="平台服务保障">
      <div class="campus-footer-pillars">
        <div class="campus-footer-pillar">
          <span class="campus-footer-icon"><Icon name="shield" :size="16" /></span>
          <div>
            <strong>校内严选现货</strong>
            <small>门店实时库存直连，拒绝虚标缺货</small>
          </div>
        </div>
        <div class="campus-footer-pillar">
          <span class="campus-footer-icon"><Icon name="clock" :size="16" /></span>
          <div>
            <strong>下课 5 分钟秒取</strong>
            <small>线上下单凭 6 位自提码或二维码核销</small>
          </div>
        </div>
        <div class="campus-footer-pillar">
          <span class="campus-footer-icon"><Icon name="sparkles" :size="16" /></span>
          <div>
            <strong>AI 预算智能搭配</strong>
            <small>实时核验全校在售商品与组合总价</small>
          </div>
        </div>
      </div>
      <div class="campus-footer-bottom">
        <span>青柠校园 · Campus Market</span>
        <span>校园即时零售与智能导购平台</span>
      </div>
    </footer>

    <HomeImageSearchModal
      v-if="imageSearchOpen"
      :merchant-id="merchant"
      :preview="preview"
      @close="imageSearchOpen = false"
      @apply-keyword="applyKeyword"
      @open-detail="
        (prod) => {
          imageSearchOpen = false;
          openDetailInNewTab(prod);
        }
      "
      @open-login="openImageSearchLogin"
      @cart-added="bagRefreshKey += 1"
    />
  </ConsumerShell>
</template>
