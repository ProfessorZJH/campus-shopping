<script>
import AuditLogPanel from '../components/AuditLogPanel.vue';
import ObservabilityPanel from '../components/ObservabilityPanel.vue';
import PlatformGovernancePanel from '../components/PlatformGovernancePanel.vue';
import PlatformMerchantTable from '../components/PlatformMerchantTable.vue';
import PlatformApplicationReview from '../components/PlatformApplicationReview.vue';
import OperationsCharts from '../components/OperationsCharts.vue';
import UiPagination from '../components/UiPagination.vue';
import { requestScope } from '../services/request-scope.js';
import BackofficeShell from '../components/BackofficeShell.vue';
import ProductImage from '../components/ProductImage.vue';
import StatusPanel from '../components/StatusPanel.vue';
import { api, query } from '../services/api.js';
import { formatErrorWithTrace } from '../services/api-error.js';
import { designTheme } from '../services/design-theme.js';
import { store, go, preview, notify, money } from '../services/store.js';
import {
  DEMO_STATS,
  DEMO_APPLICATIONS,
  DEMO_MERCHANT_ORDERS,
  DEMO_AFTERSALES,
} from '../services/pages-demo.js';
import { DEMO_MERCHANTS, DEMO_PRODUCTS, DEMO_CATEGORIES } from '../services/demo.js';
import {
  priceSku,
  afterSaleStatusLabel,
  applicationStatusLabel,
  orderStatusLabel,
  orderEventLabel,
  productStatusLabel,
  dateTime,
  pathId,
} from '../services/page-utils.js';

import RedisTelemetryCard from '../components/RedisTelemetryCard.vue';

import { ref, computed, onMounted, onUnmounted, watch } from 'vue';

const titles = {
  '/admin': '平台总览',
  '/admin/applications': '商户审核',
  '/admin/merchants': '商户监管',
  '/admin/products': '商品监管',
  '/admin/orders': '订单监管',
  '/admin/disputes': '争议处理',
  '/admin/categories': '分类管理',
};

export const DEFAULT_CATEGORY_LABELS = Object.freeze({
  food: '零食食品',
  drink: '饮品茶水',
  fruit: '生鲜水果',
  daily: '日用百货',
  digital: '数码配件',
  stationery: '学习文具',
  book: '教材图书',
  beauty: '美妆个护',
  sports: '运动户外',
  snack: '休闲零食',
});

export function formatCategoryLabel(code, categoriesList = []) {
  const raw = String(code || '').trim();
  if (!raw) return '—';
  const lower = raw.toLowerCase();
  const matched = (categoriesList || []).find(
    (c) =>
      String(c?.code || '')
        .trim()
        .toLowerCase() === lower,
  );
  if (matched?.name) return matched.name;
  return DEFAULT_CATEGORY_LABELS[lower] || raw;
}

export function summarizeGmvMetrics(stats) {
  const completedAmountCent = Math.max(0, Number(stats?.completedAmountCent || 0));
  const statuses = Array.isArray(stats?.statuses) ? stats.statuses : [];
  const completedRow = statuses.find((s) => s?.status === 'COMPLETED');
  const paidRow = statuses.find((s) => s?.status === 'PAID');
  const completedOrders = Math.max(0, Number(completedRow?.orderCount || 0));
  const paidPendingOrders = Math.max(0, Number(paidRow?.orderCount || 0));
  const paidPendingAmountCent = Math.max(0, Number(paidRow?.amountCent || 0));
  const paidOrders = Math.max(
    Math.max(0, Number(stats?.paidOrders || 0)),
    completedOrders + paidPendingOrders,
  );
  const paidTotalAmountCent = completedAmountCent + paidPendingAmountCent;
  const hasPendingPaid = paidOrders > completedOrders || paidPendingAmountCent > 0;
  return {
    completedAmountCent,
    completedOrders,
    paidOrders,
    paidPendingOrders,
    paidPendingAmountCent,
    paidTotalAmountCent,
    hasPendingPaid,
  };
}

export function resolvePlatformPendingAppCount({ route, preview, applications, pendingAppTotal }) {
  if (preview) {
    return (applications || []).filter((a) => a?.status === 'SUBMITTED').length;
  }
  if (route === '/admin') {
    return Math.max(0, Number(pendingAppTotal || 0));
  }
  return (applications || []).filter((a) => a?.status === 'SUBMITTED').length;
}

export function resolvePlatformDisputedCount({ route, preview, aftersales, disputedTotal }) {
  if (preview) {
    return (aftersales || []).filter((a) => a?.status === 'DISPUTED').length;
  }
  if (route === '/admin' || route === '/admin/disputes') {
    return Math.max(0, Number(disputedTotal || 0));
  }
  return (aftersales || []).filter((a) => a?.status === 'DISPUTED').length;
}

export default {
  name: 'Platform',
  components: {
    BackofficeShell,
    ProductImage,
    StatusPanel,
    UiPagination,
    PlatformApplicationReview,
    PlatformMerchantTable,
    PlatformGovernancePanel,
    OperationsCharts,
    AuditLogPanel,
    ObservabilityPanel,
    RedisTelemetryCard,
  },
  setup() {
    const scope = requestScope();
    const adminTheme = computed(() => designTheme.admin || 'antd');
    const parseAdminView = (raw) => {
      const qs = String(raw || '').split('?')[1] || '';
      const tab = new URLSearchParams(qs).get('tab');
      return tab === 'governance' || tab === 'audit' || tab === 'observability' ? tab : 'overview';
    };
    const adminView = ref(parseAdminView(store.route));
    const route = computed(() => store.route.split('?')[0] || '/admin');
    const title = computed(() => titles[route.value] || '平台总览');
    const stats = ref(null);
    const telemetry = ref(null);
    const applications = ref([]);
    const merchants = ref([]);
    const products = ref([]);
    const orders = ref([]);
    const aftersales = ref([]);
    const categories = ref([]);
    const merchantTotal = ref(0);
    const productTotal = ref(0);
    const pendingAppTotal = ref(0);
    const disputedTotal = ref(0);
    const selectedId = ref('');
    const search = ref('');
    const statsPeriod = ref(7);
    const state = ref(route.value === '/admin/disputes' ? 'DISPUTED' : '');
    const productStatusFilter = ref('');
    const page = ref(1);
    const pageInfo = ref({ total: 0, hasNext: false });
    const reason = ref('');
    const historyEvents = ref([]);
    const historyLoading = ref(false);
    const historyError = ref('');
    const category = ref({ code: '', name: '', active: true });
    const loading = ref(false);
    const busy = ref(false);
    const error = ref('');
    const allowed = ref(preview);
    let disputeVersion = 0;

    const pickedApplication = computed(
      () =>
        applications.value.find((a) => a.applicationId === selectedId.value) ||
        applications.value[0] ||
        null,
    );

    const productGovSummary = computed(() => {
      const list = products.value || [];
      const published = list.filter((p) => p.status === 'PUBLISHED').length;
      const offShelf = list.length - published;
      const merchantSet = new Set(list.map((p) => p.merchantId).filter(Boolean));
      return {
        total: preview ? list.length : pageInfo.value.total || list.length,
        published,
        offShelf,
        merchantCount: merchantSet.size,
      };
    });

    const visiblePlatformProducts = computed(() => {
      const rows = filtered.value || [];
      if (!productStatusFilter.value) return rows;
      if (productStatusFilter.value === 'PUBLISHED') {
        return rows.filter((p) => p.status === 'PUBLISHED');
      }
      return rows.filter((p) => p.status !== 'PUBLISHED');
    });

    const filtered = computed(() => {
      const source =
        route.value === '/admin/applications'
          ? applications.value
          : route.value === '/admin/merchants'
            ? merchants.value
            : route.value === '/admin/products'
              ? products.value
              : route.value === '/admin/orders'
                ? orders.value
                : route.value === '/admin/disputes'
                  ? aftersales.value
                  : categories.value;
      if (
        !preview &&
        ['/admin/applications', '/admin/merchants', '/admin/products', '/admin/orders'].includes(
          route.value,
        )
      )
        return source;
      const q = search.value.trim().toLowerCase();
      return source.filter(
        (row) =>
          (!q ||
            (route.value === '/admin/products' && !preview) ||
            Object.values(row).some((v) => typeof v === 'string' && v.toLowerCase().includes(q))) &&
          (!state.value ||
            preview ||
            ['/admin/merchants', '/admin/products'].includes(route.value) ||
            row.status === state.value),
      );
    });

    function clearAdminData() {
      stats.value = null;
      telemetry.value = null;
      applications.value = [];
      merchants.value = [];
      products.value = [];
      orders.value = [];
      aftersales.value = [];
      categories.value = [];
      merchantTotal.value = 0;
      productTotal.value = 0;
      pendingAppTotal.value = 0;
      disputedTotal.value = 0;
      pageInfo.value = { total: 0, hasNext: false };
      selectedId.value = '';
      historyEvents.value = [];
    }

    let loadVersion = 0;
    async function load() {
      const request = scope.begin();
      const read = (path) => api(path, { signal: request.signal });
      const stamp = ++loadVersion;
      const current = route.value;
      error.value = '';
      if (preview) {
        loading.value = false;
        allowed.value = true;
        stats.value = { ...DEMO_STATS };
        telemetry.value = {
          redisEnabled: true,
          securityConnected: true,
          cacheConnected: true,
          namespace: 'cs:preview',
          crawlerBlockedCount: 12,
          rateLimitedCount: 3,
          orderBrushBlockedCount: 1,
          pinLockoutCount: 0,
          displayCacheFailures: 0,
          topHotKeywords: ['乌龙茶', '泡面', '纯牛奶', '果切'],
          topSellingProductIds: ['preview-p1', 'preview-p2'],
          activeRealtimeSubscribers: 2,
          delayedExpiryQueueSize: 1,
        };
        applications.value = DEMO_APPLICATIONS;
        merchants.value = DEMO_MERCHANTS;
        products.value = DEMO_PRODUCTS;
        orders.value = DEMO_MERCHANT_ORDERS;
        aftersales.value = DEMO_AFTERSALES;
        categories.value = DEMO_CATEGORIES;
        merchantTotal.value = DEMO_MERCHANTS.length;
        productTotal.value = DEMO_PRODUCTS.filter((p) => p.status === 'PUBLISHED').length;
        pendingAppTotal.value = DEMO_APPLICATIONS.filter((a) => a.status === 'SUBMITTED').length;
        disputedTotal.value = DEMO_AFTERSALES.filter((a) => a.status === 'DISPUTED').length;
        return;
      }
      loading.value = true;
      try {
        if (stamp !== loadVersion) return;
        const actor = store.user?.userId;
        const valid = () =>
          stamp === loadVersion && route.value === current && store.user?.userId === actor;
        const work = store.workspace || (await read('/workspace'));
        if (!valid()) return;
        store.workspace = work;
        allowed.value = !!work?.platformAdmin;
        if (!allowed.value) {
          clearAdminData();
          return;
        }
        if (current === '/admin') {
          const [s, m, o, t, p, pendingAppsRes, disputesRes] = await Promise.all([
            read('/admin/statistics/operations' + query({ periodDays: statsPeriod.value })),
            read('/admin/merchants/page' + query({ page: 1, size: 50 })),
            read('/admin/orders/page' + query({ page: 1, size: 6 })),
            read('/admin/redis-telemetry').catch(() => null),
            read('/admin/products/page' + query({ page: 1, size: 50 })).catch(() => null),
            read(
              '/admin/merchant-applications/page' + query({ page: 1, size: 1, state: 'SUBMITTED' }),
            ).catch(() => null),
            read('/admin/aftersales/page' + query({ page: 1, size: 1, state: 'DISPUTED' })).catch(
              () => null,
            ),
          ]);
          if (!valid()) return;
          stats.value = s;
          merchants.value = m.items || [];
          merchantTotal.value = Number(m?.total || merchants.value.length);
          orders.value = o.items || [];
          telemetry.value = t;
          if (p?.items?.length) products.value = p.items;
          if (p?.total != null) productTotal.value = Number(p.total);
          pendingAppTotal.value = Number(pendingAppsRes?.total ?? 0);
          disputedTotal.value = Number(disputesRes?.total ?? 0);
        }
        if (current === '/admin/applications') {
          const [result, catRes] = await Promise.all([
            read(
              '/admin/merchant-applications/page' +
                query({ page: page.value, size: 12, state: state.value, q: search.value }),
            ),
            categories.value.length || store.categories.length
              ? Promise.resolve(null)
              : read('/categories').catch(() => null),
          ]);
          if (!valid()) return;
          applications.value = result.items || [];
          if (Array.isArray(catRes) && catRes.length) categories.value = catRes;
          pageInfo.value = result;
        }
        if (current === '/admin/merchants') {
          const result = await read(
            '/admin/merchants/page' + query({ page: page.value, size: 12, q: search.value }),
          );
          if (!valid()) return;
          merchants.value = result.items || [];
          pageInfo.value = result;
        }
        if (current === '/admin/products') {
          const [result, catRes] = await Promise.all([
            read('/admin/products/page' + query({ page: page.value, size: 12, q: search.value })),
            categories.value.length || store.categories.length
              ? Promise.resolve(null)
              : read('/categories').catch(() => null),
          ]);
          if (!valid()) return;
          products.value = result.items || [];
          if (Array.isArray(catRes) && catRes.length) categories.value = catRes;
          pageInfo.value = result;
        }
        if (current === '/admin/orders') {
          const result = await read(
            '/admin/orders/page' +
              query({ page: page.value, size: 12, state: state.value, q: search.value }),
          );
          if (!valid()) return;
          orders.value = result.items || [];
          pageInfo.value = result;
        }
        if (current === '/admin/disputes') {
          const [result, mRes, disputedRes] = await Promise.all([
            read(
              '/admin/aftersales/page' + query({ page: page.value, size: 12, state: state.value }),
            ),
            merchants.value.length
              ? Promise.resolve({ items: merchants.value })
              : read('/admin/merchants/page' + query({ page: 1, size: 100 })).catch(() => ({
                  items: [],
                })),
            state.value === 'DISPUTED'
              ? Promise.resolve(null)
              : read(
                  '/admin/aftersales/page' + query({ page: 1, size: 1, state: 'DISPUTED' }),
                ).catch(() => null),
          ]);
          if (!valid()) return;
          aftersales.value = result.items || [];
          if (!merchants.value.length && mRes?.items?.length) merchants.value = mRes.items;
          disputedTotal.value =
            state.value === 'DISPUTED'
              ? Number(result?.total ?? aftersales.value.length)
              : Number(disputedRes?.total ?? 0);
          pageInfo.value = result;
        }
        if (current === '/admin/categories') {
          const result = await read('/categories');
          if (!valid()) return;
          categories.value = result || [];
        }
      } catch (e) {
        if (stamp === loadVersion && route.value === current) error.value = formatErrorWithTrace(e);
      } finally {
        if (stamp === loadVersion) loading.value = false;
      }
    }

    onMounted(load);
    watch(
      () => store.route,
      (next) => {
        adminView.value = parseAdminView(next);
      },
    );
    watch(
      () => store.identityVersion,
      () => {
        clearAdminData();
        allowed.value = preview;
      },
    );

    let searchDelay;
    let resettingPage = false;
    onUnmounted(() => {
      ++loadVersion;
      clearTimeout(searchDelay);
    });

    watch(
      [page, search, state, statsPeriod],
      (next, previous) => {
        if (resettingPage) return;
        clearTimeout(searchDelay);
        ++loadVersion;
        loading.value = true;
        const changed = next.slice(1).some((v, i) => v !== previous[i + 1]);
        if (changed) {
          resettingPage = true;
          page.value = 1;
          resettingPage = false;
        }
        searchDelay = setTimeout(load, next[1] !== previous[1] ? 280 : 0);
      },
      { flush: 'sync' },
    );

    async function perform(path, body) {
      if (preview || busy.value || loading.value || !!error.value || !allowed.value) return;
      const current = scope.capture();
      busy.value = true;
      try {
        await api(path, { method: 'POST', body });
        if (!current()) return;
        notify('操作成功');
        reason.value = '';
        await load();
      } catch (e) {
        if (current()) notify(formatErrorWithTrace(e));
      } finally {
        if (current()) busy.value = false;
      }
    }

    function review(approved) {
      const a = pickedApplication.value;
      if (!a) return;
      if (!approved && !reason.value.trim()) {
        notify('请输入拒绝理由');
        return;
      }
      perform('/admin/merchant-applications/' + pathId(a.applicationId) + '/review', {
        approved,
        reason: reason.value,
      });
    }

    function onChangeMerchantState(payload) {
      perform('/admin/merchants/' + pathId(payload.merchantId) + '/state', {
        active: payload.active,
        reason: payload.reason,
      });
    }

    function forceProduct(p) {
      if (preview || busy.value || loading.value || !allowed.value) return;
      if (!window.confirm('确定强制下架商品“' + p.title + '”？')) return;
      perform('/admin/products/' + pathId(p.productId) + '/unpublish');
    }

    async function openDispute(afterSale) {
      const version = ++disputeVersion;
      selectedId.value = afterSale.id;
      reason.value = '';
      historyEvents.value = [];
      historyError.value = '';
      if (preview) return;
      historyLoading.value = true;
      try {
        const detail = await api('/orders/' + pathId(afterSale.orderId));
        if (version !== disputeVersion || selectedId.value !== afterSale.id) return;
        historyEvents.value = (detail.events || []).filter(
          (e) =>
            e.type.startsWith('REFUND_') ||
            e.type.startsWith('MERCHANT_') ||
            e.type.startsWith('PLATFORM_'),
        );
      } catch (e) {
        if (version === disputeVersion) historyError.value = formatErrorWithTrace(e);
      } finally {
        if (version === disputeVersion) historyLoading.value = false;
      }
    }

    function decideRefund(a, approved) {
      if (aftersales.value.find((row) => row.id === a?.id)?.status !== 'DISPUTED') {
        notify('该售后已不处于争议状态，请刷新列表');
        return;
      }
      const comment = reason.value.trim();
      if (!a || !comment) {
        notify('请填写退款审核说明');
        return;
      }
      perform('/admin/orders/' + pathId(a.orderId) + '/refund-decision', {
        approved,
        reason: comment,
      });
    }

    function saveCategory() {
      if (!category.value.code.trim() || !category.value.name.trim()) {
        notify('请填写分类信息');
        return;
      }
      perform('/admin/categories', { ...category.value });
    }

    function toggleCategory(c) {
      const next = { code: c.code, name: c.name, active: !c.active };
      category.value = next;
      perform('/admin/categories', next);
    }

    function selectApplication(a) {
      selectedId.value = a.applicationId;
      reason.value = '';
    }

    function selectAdminView(nextTab) {
      const normalized =
        nextTab === 'governance' || nextTab === 'audit' || nextTab === 'observability'
          ? nextTab
          : 'overview';
      adminView.value = normalized;
      if (route.value !== '/admin') return;
      const nextRoute = normalized === 'overview' ? '/admin' : `/admin?tab=${normalized}`;
      store.route = nextRoute;
      if (typeof window !== 'undefined' && typeof window.history?.replaceState === 'function') {
        const baseUrl = window.location.pathname + window.location.search;
        window.history.replaceState(null, '', `${baseUrl}#${nextRoute}`);
      }
    }

    const categoryName = (code) =>
      formatCategoryLabel(code, [...categories.value, ...(store.categories || [])]);

    const merchantName = (id, row) =>
      row?.merchantName ||
      merchants.value.find((m) => m.merchantId === id)?.storeName ||
      merchants.value.find((m) => m.merchantId === id)?.name ||
      (id && id.length > 12 ? '商户 #' + id.slice(0, 8).toUpperCase() : id) ||
      '—';

    const resolveProductTitle = (pid) => {
      if (!pid) return '热销单品';
      return (
        (stats.value?.products || []).find((p) => p.productId === pid)?.title ||
        products.value.find((p) => p.productId === pid)?.title ||
        store.products.find((p) => p.productId === pid)?.title ||
        '校内热销单品 #' + pid.slice(0, 6).toUpperCase()
      );
    };

    const gmvSummary = computed(() => summarizeGmvMetrics(stats.value));
    const pendingAppCount = computed(() =>
      resolvePlatformPendingAppCount({
        route: route.value,
        preview,
        applications: applications.value,
        pendingAppTotal: pendingAppTotal.value,
      }),
    );
    const disputedCount = computed(() =>
      resolvePlatformDisputedCount({
        route: route.value,
        preview,
        aftersales: aftersales.value,
        disputedTotal: disputedTotal.value,
      }),
    );
    const displayMerchantCount = computed(() =>
      preview ? merchants.value.length : merchantTotal.value || merchants.value.length,
    );
    const displayProductCount = computed(() =>
      preview
        ? products.value.filter((p) => p.status === 'PUBLISHED').length
        : productTotal.value || products.value.length,
    );
    const peakDayOrders = computed(() =>
      Math.max(0, ...(stats.value?.trend || []).map((t) => Number(t.orderCount || 0))),
    );
    const securityInterceptTotal = computed(
      () =>
        Number(telemetry.value?.crawlerBlockedCount || 0) +
        Number(telemetry.value?.rateLimitedCount || 0) +
        Number(telemetry.value?.orderBrushBlockedCount || 0) +
        Number(telemetry.value?.pinLockoutCount || 0),
    );
    const sparkPaths = computed(() => {
      const list = (stats.value?.trend || []).slice(-7);
      if (!list.length) {
        return {
          line: 'M 4 22 L 56 18 L 112 20 L 176 12',
          area: 'M 4 22 L 56 18 L 112 20 L 176 12 L 176 28 L 4 28 Z',
        };
      }
      const max = Math.max(2, ...list.map((d) => Number(d.orderCount || 0)));
      const step = list.length > 1 ? 172 / (list.length - 1) : 172;
      const pts = list.map((d, idx) => ({
        x: (4 + idx * step).toFixed(1),
        y: (24 - (Number(d.orderCount || 0) / max) * 18).toFixed(1),
      }));
      if (pts.length === 1) {
        return {
          line: `M 4 ${pts[0].y} L 176 ${pts[0].y}`,
          area: `M 4 ${pts[0].y} L 176 ${pts[0].y} L 176 28 L 4 28 Z`,
        };
      }
      const line = pts.map((p, idx) => `${idx === 0 ? 'M' : 'L'} ${p.x} ${p.y}`).join(' ');
      const area = `${line} L ${pts[pts.length - 1].x} 28 L ${pts[0].x} 28 Z`;
      return { line, area };
    });

    return {
      adminTheme,
      adminView,
      selectAdminView,
      gmvSummary,
      route,
      title,
      stats,
      telemetry,
      applications,
      merchants,
      products,
      orders,
      aftersales,
      categories,
      pendingAppCount,
      disputedCount,
      displayMerchantCount,
      displayProductCount,
      peakDayOrders,
      securityInterceptTotal,
      sparkPaths,
      selectedId,
      search,
      statsPeriod,
      state,
      productStatusFilter,
      productGovSummary,
      visiblePlatformProducts,
      page,
      pageInfo,
      reason,
      historyEvents,
      historyLoading,
      historyError,
      orderEventLabel,
      openDispute,
      category,
      busy,
      loading,
      error,
      allowed,
      pickedApplication,
      filtered,
      preview,
      go,
      notify,
      money,
      priceSku,
      afterSaleStatusLabel,
      applicationStatusLabel,
      orderStatusLabel,
      productStatusLabel,
      dateTime,
      categoryName,
      merchantName,
      resolveProductTitle,
      load,
      review,
      onChangeMerchantState,
      forceProduct,
      decideRefund,
      saveCategory,
      toggleCategory,
      selectApplication,
    };
  },
};
</script>

<template>
  <BackofficeShell role="admin" :title="title">
    <template #actions>
      <button class="outline-button small" @click="load">
        <Icon name="refresh" :size="16" />刷新
      </button>
    </template>
    <StatusPanel v-if="loading" state="loading" message="正在加载…" />
    <StatusPanel
      v-else-if="error"
      state="error"
      :message="error"
      action-label="重新加载"
      :busy="loading"
      @retry="load"
    />
    <div v-else-if="!allowed && !preview" class="ops-card access-denied">
      <Icon name="shield" :size="38" />
      <h2>无权限访问</h2>
    </div>

    <template v-else-if="route === '/admin'">
      <div class="governance-subnav" role="tablist" aria-label="平台治理视图切换">
        <button
          type="button"
          role="tab"
          :aria-selected="adminView === 'overview'"
          :class="{ active: adminView === 'overview' }"
          @click="selectAdminView('overview')"
        >
          <Icon name="home" :size="15" />经营总览
        </button>
        <button
          type="button"
          role="tab"
          :aria-selected="adminView === 'governance'"
          :class="{ active: adminView === 'governance' }"
          @click="selectAdminView('governance')"
        >
          <Icon name="shield" :size="15" />平台治理
        </button>
        <button
          type="button"
          role="tab"
          :aria-selected="adminView === 'audit'"
          :class="{ active: adminView === 'audit' }"
          @click="selectAdminView('audit')"
        >
          <Icon name="clipboard" :size="15" />审计追踪
        </button>
        <button
          type="button"
          role="tab"
          :aria-selected="adminView === 'observability'"
          :class="{ active: adminView === 'observability' }"
          @click="selectAdminView('observability')"
        >
          <Icon name="activity" :size="15" />可观测性监控
        </button>
      </div>
      <PlatformGovernancePanel v-if="adminView === 'governance'" />
      <AuditLogPanel v-else-if="adminView === 'audit'" mode="platform" :merchants="merchants" />
      <ObservabilityPanel v-else-if="adminView === 'observability'" />

      <div v-else-if="adminTheme === 'arco'" class="arco-workplace-grid">
        <div class="arco-workplace-main">
          <section class="ops-card arco-welcome-card">
            <div class="arco-welcome-head">
              <div class="arco-welcome-greeting">
                <span class="arco-welcome-avatar is-admin" aria-hidden="true"
                  ><Icon name="shield" :size="22"
                /></span>
                <div>
                  <h2>欢迎回来，实时同步校园经营数据</h2>
                  <p>
                    青柠校园平台治理中心<template v-if="stats?.periodStart && stats?.periodEnd">
                      · {{ String(stats.periodStart).slice(0, 10) }} 至
                      {{ String(stats.periodEnd).slice(0, 10) }}</template
                    >
                  </p>
                </div>
              </div>
              <div class="stats-period-pills">
                <button
                  type="button"
                  :class="{ active: statsPeriod === 7 }"
                  @click="statsPeriod = 7"
                >
                  近 7 天
                </button>
                <button
                  type="button"
                  :class="{ active: statsPeriod === 30 }"
                  @click="statsPeriod = 30"
                >
                  近 30 天
                </button>
              </div>
            </div>
            <div class="arco-hero-metrics">
              <div class="arco-hero-metric">
                <span class="arco-metric-medallion is-blue" aria-hidden="true"
                  ><Icon name="creditCard" :size="20"
                /></span>
                <div class="arco-metric-copy">
                  <span>已核销成交额</span
                  ><strong>{{ stats ? money(stats.completedAmountCent) : '—' }}</strong>
                  <small v-if="stats && gmvSummary.hasPendingPaid" class="kpi-subnote"
                    >不含待取货 · 已支付总额 {{ money(gmvSummary.paidTotalAmountCent) }}</small
                  >
                </div>
              </div>
              <div class="arco-hero-metric">
                <span class="arco-metric-medallion is-cyan" aria-hidden="true"
                  ><Icon name="order" :size="20"
                /></span>
                <div class="arco-metric-copy">
                  <span>总订单数</span
                  ><strong>{{ stats?.totalOrders || 0 }} <small>单</small></strong>
                </div>
              </div>
              <div class="arco-hero-metric">
                <span class="arco-metric-medallion is-amber" aria-hidden="true"
                  ><Icon name="store" :size="20"
                /></span>
                <div class="arco-metric-copy">
                  <span>入驻商户</span><strong>{{ displayMerchantCount }} <small>家</small></strong>
                </div>
              </div>
              <div class="arco-hero-metric">
                <span class="arco-metric-medallion is-purple" aria-hidden="true"
                  ><Icon name="package" :size="20"
                /></span>
                <div class="arco-metric-copy">
                  <span>在售商品</span><strong>{{ displayProductCount }} <small>件</small></strong>
                </div>
              </div>
            </div>
          </section>
          <RedisTelemetryCard
            v-if="telemetry"
            :telemetry="telemetry"
            :resolve-product-title="resolveProductTitle"
          />
          <OperationsCharts
            v-if="stats"
            mode="arco"
            :stats="stats"
            :money="money"
            :order-status-label="orderStatusLabel"
          />
        </div>

        <aside class="arco-workplace-rail">
          <section class="ops-card arco-rail-card">
            <div class="ops-card-header">
              <h2>快捷操作</h2>
              <span>治理入口</span>
            </div>
            <div class="arco-shortcut-grid">
              <button type="button" class="arco-shortcut-tile" @click="go('/admin/applications')">
                <span class="arco-shortcut-ico"><Icon name="store" :size="18" /></span
                ><span>入驻审核</span>
              </button>
              <button type="button" class="arco-shortcut-tile" @click="go('/admin/products')">
                <span class="arco-shortcut-ico"><Icon name="package" :size="18" /></span
                ><span>商品巡检</span>
              </button>
              <button type="button" class="arco-shortcut-tile" @click="go('/admin/disputes')">
                <span class="arco-shortcut-ico"><Icon name="shield" :size="18" /></span
                ><span>争议裁决</span>
              </button>
              <button type="button" class="arco-shortcut-tile" @click="go('/admin/categories')">
                <span class="arco-shortcut-ico"><Icon name="grid" :size="18" /></span
                ><span>分类管理</span>
              </button>
              <button type="button" class="arco-shortcut-tile" @click="go('/admin/knowledge')">
                <span class="arco-shortcut-ico"><Icon name="book" :size="18" /></span
                ><span>知识库</span>
              </button>
              <button type="button" class="arco-shortcut-tile" @click="selectAdminView('audit')">
                <span class="arco-shortcut-ico"><Icon name="clipboard" :size="18" /></span
                ><span>日志审计</span>
              </button>
            </div>
          </section>
          <section class="ops-card arco-rail-card">
            <div class="ops-card-header">
              <h2>今日待办</h2>
              <span>平台监管</span>
            </div>
            <div class="arco-todo-list">
              <button type="button" class="arco-todo-row" @click="go('/admin/applications')">
                <span class="arco-todo-dot is-brand" aria-hidden="true"></span
                ><span class="arco-todo-title">待审入驻申请</span
                ><em class="arco-todo-pill is-brand">{{ pendingAppCount }} 家</em>
              </button>
              <button type="button" class="arco-todo-row" @click="go('/admin/disputes')">
                <span class="arco-todo-dot is-danger" aria-hidden="true"></span
                ><span class="arco-todo-title">待裁决售后争议</span
                ><em class="arco-todo-pill is-danger">{{ disputedCount }} 单</em>
              </button>
              <button type="button" class="arco-todo-row" @click="go('/admin/merchants')">
                <span class="arco-todo-dot is-ok" aria-hidden="true"></span
                ><span class="arco-todo-title">在营监管商户</span
                ><em class="arco-todo-pill is-ok">{{ displayMerchantCount }} 家</em>
              </button>
              <button type="button" class="arco-todo-row" @click="go('/admin/products')">
                <span class="arco-todo-dot is-warn" aria-hidden="true"></span
                ><span class="arco-todo-title">全站在售商品</span
                ><em class="arco-todo-pill is-warn">{{ displayProductCount }} 件</em>
              </button>
            </div>
          </section>
          <section class="ops-card arco-rail-card">
            <div class="ops-card-header">
              <h2>最新订单</h2>
              <button type="button" @click="go('/admin/orders')">
                全部 <Icon name="chevronRight" :size="14" />
              </button>
            </div>
            <div
              class="ops-list-line compact-rail-line"
              v-for="o in orders.slice(0, 4)"
              :key="o.orderId"
            >
              <div>
                <strong>{{ o.items?.[0]?.title || o.orderId }}</strong
                ><small>{{ money(o.totalCent) }} · {{ orderStatusLabel(o.status) }}</small>
              </div>
            </div>
            <div v-if="!orders.length" class="admin-empty">暂无订单</div>
          </section>
        </aside>
      </div>

      <div v-else-if="adminTheme === 'antd'" class="antd-analysis-stack">
        <div class="antd-chartcard-grid">
          <article class="antd-chart-card">
            <div class="antd-cc-top">
              <span>已核销成交额</span><em class="antd-cc-badge">近 {{ statsPeriod }} 天</em>
            </div>
            <strong class="antd-cc-value">{{
              stats ? money(stats.completedAmountCent) : '—'
            }}</strong>
            <div class="antd-cc-visual">
              <span v-if="stats && gmvSummary.hasPendingPaid" class="antd-cc-trend"
                >不含待取货 · 已支付总额 <b>{{ money(gmvSummary.paidTotalAmountCent) }}</b>
                <span class="nowrap-unit">（{{ gmvSummary.paidOrders }} 笔）</span></span
              >
              <span v-else class="antd-cc-trend"
                >已支付 <b>{{ stats?.paidOrders || 0 }}</b> 笔 · 退款
                <b>{{ stats?.refundedOrders || 0 }}</b> 笔</span
              >
            </div>
            <div class="antd-cc-footer">
              <span
                >已核销 {{ gmvSummary.completedOrders }} 笔 · 退款
                {{ stats?.refundedOrders || 0 }} 笔</span
              ><b>{{ stats?.totalOrders || 0 }} 笔总单</b>
            </div>
          </article>
          <article class="antd-chart-card">
            <div class="antd-cc-top">
              <span>全平台订单量</span><em class="antd-cc-badge is-green">实时</em>
            </div>
            <strong class="antd-cc-value">{{ stats?.totalOrders || 0 }}</strong>
            <div class="antd-cc-visual">
              <svg
                class="antd-spark-svg"
                viewBox="0 0 180 28"
                preserveAspectRatio="none"
                aria-hidden="true"
              >
                <path :d="sparkPaths.area" fill="var(--color-brand)" fill-opacity="0.16" />
                <path
                  :d="sparkPaths.line"
                  fill="none"
                  stroke="var(--color-brand)"
                  stroke-width="1.8"
                  stroke-linecap="round"
                />
              </svg>
            </div>
            <div class="antd-cc-footer">
              <span>单日峰值订单</span><b>{{ peakDayOrders }} 单</b>
            </div>
          </article>
          <article class="antd-chart-card">
            <div class="antd-cc-top">
              <span>入驻商户规模</span><em class="antd-cc-badge is-amber">校内经营</em>
            </div>
            <strong class="antd-cc-value">{{ displayMerchantCount }}</strong>
            <div class="antd-cc-visual">
              <svg
                class="progress-bar-svg"
                viewBox="0 0 100 6"
                preserveAspectRatio="none"
                aria-hidden="true"
              >
                <rect x="0" y="0" width="100" height="6" rx="3" class="progress-track-bg" />
                <rect x="0" y="0" width="82" height="6" rx="3" class="progress-track-fill" />
              </svg>
            </div>
            <div class="antd-cc-footer">
              <span>在售商品 {{ displayProductCount }} 件</span
              ><button type="button" class="antd-cc-link" @click="go('/admin/merchants')">
                监管 →
              </button>
            </div>
          </article>
          <article class="antd-chart-card">
            <div class="antd-cc-top">
              <span>平台退款率</span>
              <div class="stats-period-pills compact">
                <button
                  type="button"
                  :class="{ active: statsPeriod === 7 }"
                  @click="statsPeriod = 7"
                >
                  7天
                </button>
                <button
                  type="button"
                  :class="{ active: statsPeriod === 30 }"
                  @click="statsPeriod = 30"
                >
                  30天
                </button>
              </div>
            </div>
            <strong class="antd-cc-value">{{
              stats?.refundRate == null ? '0.0%' : (stats.refundRate * 100).toFixed(1) + '%'
            }}</strong>
            <div class="antd-cc-visual">
              <span class="antd-cc-trend"
                >近 {{ statsPeriod }} 日风控拦截 <b>{{ securityInterceptTotal }}</b> 次</span
              >
            </div>
            <div class="antd-cc-footer">
              <span>争议工单 {{ disputedCount }} 单</span
              ><button type="button" class="antd-cc-link" @click="go('/admin/disputes')">
                裁决 →
              </button>
            </div>
          </article>
        </div>

        <OperationsCharts
          v-if="stats"
          mode="antd"
          :stats="stats"
          :money="money"
          :order-status-label="orderStatusLabel"
        >
          <template #besideDonut>
            <section class="ops-card antd-qianniu-card">
              <div class="ops-card-header">
                <h2>平台治理待办与最新订单</h2>
                <button type="button" @click="go('/admin/orders')">
                  全部订单 <Icon name="chevronRight" :size="15" />
                </button>
              </div>
              <div class="antd-todo-strip">
                <button type="button" @click="go('/admin/applications')">
                  <span>入驻审核</span><strong>{{ pendingAppCount }}</strong>
                </button>
                <button type="button" @click="go('/admin/disputes')">
                  <span>争议裁决</span><strong>{{ disputedCount }}</strong>
                </button>
                <button type="button" @click="go('/admin/products')">
                  <span>商品巡检</span><strong>{{ displayProductCount }}</strong>
                </button>
                <button type="button" @click="go('/admin/categories')">
                  <span>分类管理</span><Icon name="arrowRight" :size="14" />
                </button>
              </div>
              <div class="ops-list-line" v-for="o in orders.slice(0, 4)" :key="o.orderId">
                <span class="mini-icon"><Icon name="order" :size="17" /></span>
                <div>
                  <strong>{{ o.items?.[0]?.title || o.orderId }}</strong
                  ><small
                    >#{{
                      o.orderId.length > 12 ? o.orderId.slice(0, 8).toUpperCase() : o.orderId
                    }}
                    · {{ dateTime(o.createdAt) }}</small
                  >
                </div>
                <b>{{ money(o.totalCent) }}</b>
                <span
                  class="status-tag"
                  :class="
                    o.status === 'COMPLETED'
                      ? 'tone-ok'
                      : o.status === 'PAID'
                        ? 'tone-info'
                        : o.status === 'REFUNDED'
                          ? 'tone-danger'
                          : 'tone-warn'
                  "
                  >{{ orderStatusLabel(o.status) }}</span
                >
              </div>
              <div v-if="!orders.length" class="admin-empty">暂无订单</div>
            </section>
          </template>
        </OperationsCharts>
        <RedisTelemetryCard
          v-if="telemetry"
          :telemetry="telemetry"
          heading="双平面 Redis 运行与访问安全"
          :resolve-product-title="resolveProductTitle"
        />
      </div>

      <div v-else class="meituan-workbench-stack">
        <section class="meituan-command-banner">
          <div class="meituan-cmd-left">
            <div class="meituan-cmd-head">
              <span class="meituan-cmd-badge">美团商家调度中心</span>
              <h2>门店极速接单与核销看板 · 全站治理</h2>
              <small v-if="stats?.periodStart && stats?.periodEnd"
                >{{ String(stats.periodStart).slice(0, 10) }} 至
                {{ String(stats.periodEnd).slice(0, 10) }}</small
              >
            </div>
            <div class="meituan-cmd-counters">
              <button
                type="button"
                class="meituan-counter-pill is-gold"
                @click="go('/admin/applications')"
              >
                <span>待审入驻</span><strong>{{ pendingAppCount }}</strong
                ><small>家</small>
              </button>
              <button type="button" class="meituan-counter-pill" @click="go('/admin/disputes')">
                <span>待裁争议</span><strong>{{ disputedCount }}</strong
                ><small>单</small>
              </button>
              <button type="button" class="meituan-counter-pill" @click="go('/admin/merchants')">
                <span>在线门店</span
                ><strong>{{ telemetry?.activeRealtimeSubscribers || displayMerchantCount }}</strong
                ><small>家</small>
              </button>
              <button type="button" class="meituan-counter-pill" @click="go('/admin/orders')">
                <span>风控拦截</span><strong>{{ securityInterceptTotal }}</strong
                ><small>次</small>
              </button>
            </div>
          </div>
          <div class="meituan-cmd-right">
            <div class="meituan-period-switch">
              <button type="button" :class="{ active: statsPeriod === 7 }" @click="statsPeriod = 7">
                近 7 天
              </button>
              <button
                type="button"
                :class="{ active: statsPeriod === 30 }"
                @click="statsPeriod = 30"
              >
                近 30 天
              </button>
            </div>
            <button
              type="button"
              class="meituan-gold-cta"
              @click="go(disputedCount > 0 ? '/admin/disputes' : '/admin/applications')"
            >
              <Icon name="shield" :size="17" /><span>处理待办工单</span>
            </button>
          </div>
        </section>
        <div class="ops-kpis meituan-kpi-strip" v-if="stats">
          <div>
            <span>已核销成交额</span><strong>{{ money(stats.completedAmountCent) }}</strong>
            <small v-if="gmvSummary.hasPendingPaid" class="kpi-subnote"
              >已支付总额 {{ money(gmvSummary.paidTotalAmountCent) }}（不含待取货）</small
            >
          </div>
          <div>
            <span>订单总数</span><strong>{{ stats.totalOrders || 0 }}</strong>
          </div>
          <div>
            <span>已支付笔数</span><strong>{{ stats.paidOrders || 0 }}</strong>
          </div>
          <div>
            <span>退款笔数</span><strong>{{ stats.refundedOrders || 0 }}</strong>
          </div>
          <div>
            <span>退款率</span
            ><strong>{{
              stats.refundRate == null ? '—' : (stats.refundRate * 100).toFixed(1) + '%'
            }}</strong>
          </div>
        </div>
        <OperationsCharts
          v-if="stats"
          mode="meituan"
          :stats="stats"
          :money="money"
          :order-status-label="orderStatusLabel"
        />
        <RedisTelemetryCard
          v-if="telemetry"
          :telemetry="telemetry"
          :resolve-product-title="resolveProductTitle"
        />
        <div class="ops-grid">
          <section class="ops-card">
            <div class="ops-card-header">
              <h2>最新订单</h2>
              <button type="button" @click="go('/admin/orders')">
                全部 <Icon name="chevronRight" :size="16" />
              </button>
            </div>
            <div class="ops-list-line" v-for="o in orders.slice(0, 6)" :key="o.orderId">
              <span class="mini-icon"><Icon name="order" /></span>
              <div>
                <strong>{{ o.items?.[0]?.title || o.orderId }}</strong
                ><small
                  >#{{ o.orderId.length > 12 ? o.orderId.slice(0, 8).toUpperCase() : o.orderId }} ·
                  {{ dateTime(o.createdAt) }}</small
                >
              </div>
              <b>{{ money(o.totalCent) }}</b>
              <span
                class="status-tag"
                :class="
                  o.status === 'COMPLETED'
                    ? 'tone-ok'
                    : o.status === 'PAID'
                      ? 'tone-info'
                      : o.status === 'REFUNDED'
                        ? 'tone-danger'
                        : 'tone-warn'
                "
                >{{ orderStatusLabel(o.status) }}</span
              >
            </div>
            <div v-if="!orders.length" class="admin-empty">暂无订单</div>
          </section>
          <section class="ops-card">
            <div class="ops-card-header"><h2>快捷管理</h2></div>
            <div class="ops-quick">
              <button type="button" @click="go('/admin/applications')">
                <Icon name="store" />商户审核
              </button>
              <button type="button" @click="go('/admin/merchants')">
                <Icon name="users" />商户监管
              </button>
              <button type="button" @click="go('/admin/disputes')">
                <Icon name="shield" />争议处理
              </button>
              <button type="button" @click="go('/admin/knowledge')">
                <Icon name="book" />知识库
              </button>
            </div>
          </section>
        </div>
      </div>
    </template>

    <template v-else-if="route === '/admin/applications'"
      ><div class="ops-grid admin-review-grid">
        <section class="ops-card">
          <div class="ops-card-header">
            <h2>入驻申请</h2>
            <span>{{ preview ? applications.length : pageInfo.total }} 条</span>
          </div>
          <div class="ops-toolbar">
            <label class="ops-search"
              ><Icon name="search" :size="16" /><input
                v-model="search"
                placeholder="搜索商户或申请人" /></label
            ><select class="admin-input compact-select" v-model="state">
              <option value="">全部状态</option>
              <option value="SUBMITTED">待审核</option>
              <option value="APPROVED">已通过</option>
              <option value="REJECTED">已拒绝</option>
            </select>
          </div>
          <div class="ops-table-wrap">
            <table class="ops-table">
              <thead>
                <tr>
                  <th>商户</th>
                  <th>申请人</th>
                  <th>门店</th>
                  <th>状态</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                <tr
                  v-for="a in filtered"
                  :key="a.applicationId"
                  :class="{ active: pickedApplication?.applicationId === a.applicationId }"
                  @click="selectApplication(a)"
                >
                  <td>
                    <button
                      class="row-link"
                      @click.stop="selectApplication(a)"
                      :aria-pressed="pickedApplication?.applicationId === a.applicationId"
                    >
                      {{ a.merchantName }}</button
                    ><small>{{ categoryName(a.category) }}</small>
                  </td>
                  <td>{{ a.contactName }}</td>
                  <td>{{ a.storeName }}</td>
                  <td>
                    <span
                      class="status-tag"
                      :class="
                        a.status === 'APPROVED'
                          ? 'published'
                          : a.status === 'REJECTED'
                            ? 'tone-danger'
                            : 'draft'
                      "
                      >{{ applicationStatusLabel(a.status) }}</span
                    >
                  </td>
                  <td><Icon name="chevronRight" :size="16" /></td>
                </tr>
              </tbody>
            </table>
          </div>
          <div v-if="!filtered.length" class="admin-empty">暂无符合条件的申请</div>
        </section>
        <PlatformApplicationReview
          v-if="pickedApplication"
          :application="pickedApplication"
          v-model:reason="reason"
          :disabled="loading || !!error || preview || busy"
          @review="review"
        /></div
    ></template>

    <template v-else-if="route === '/admin/merchants'">
      <PlatformMerchantTable
        v-model:search="search"
        :merchants="filtered"
        :total-count="preview ? merchants.length : pageInfo.total"
        :disabled="loading || !!error || preview || busy || !allowed"
        :initial-reason="reason"
        @validation-error="notify"
        @change-state="onChangeMerchantState"
      />
    </template>

    <template v-else-if="route === '/admin/products'"
      ><section class="inventory-summary platform-gov-kpi-strip" aria-label="商品监管概况">
        <div class="summary-piece">
          <span class="summary-icon blue"><Icon name="package" :size="19" /></span>
          <div>
            <span>全平台商品</span><strong>{{ productGovSummary.total }}</strong>
          </div>
        </div>
        <div class="summary-piece">
          <span class="summary-icon green"><Icon name="check" :size="19" /></span>
          <div>
            <span>当前在售</span><strong>{{ productGovSummary.published }}</strong>
          </div>
        </div>
        <div class="summary-piece">
          <span class="summary-icon orange"><Icon name="box" :size="19" /></span>
          <div>
            <span>下架 / 草稿</span><strong>{{ productGovSummary.offShelf }}</strong>
          </div>
        </div>
        <div class="summary-piece">
          <span class="summary-icon purple"><Icon name="store" :size="19" /></span>
          <div>
            <span>涉及门店</span><strong>{{ productGovSummary.merchantCount }}</strong>
          </div>
        </div>
      </section>
      <section class="ops-card">
        <div class="ops-toolbar-row platform-products-toolbar">
          <div class="filter-pills">
            <button
              type="button"
              :class="{ active: productStatusFilter === '' }"
              @click="productStatusFilter = ''"
            >
              全部 {{ productGovSummary.total }}
            </button>
            <button
              type="button"
              :class="{ active: productStatusFilter === 'PUBLISHED' }"
              @click="productStatusFilter = 'PUBLISHED'"
            >
              已上架 {{ productGovSummary.published }}
            </button>
            <button
              type="button"
              :class="{ active: productStatusFilter === 'OFFSHELF' }"
              @click="productStatusFilter = 'OFFSHELF'"
            >
              未上架 {{ productGovSummary.offShelf }}
            </button>
          </div>
          <label class="ops-search"
            ><Icon name="search" :size="17" /><input v-model="search" placeholder="搜索商品 / 商户"
          /></label>
        </div>
        <div class="ops-table-wrap">
          <table class="ops-table platform-products-table">
            <thead>
              <tr>
                <th>商品</th>
                <th>商户</th>
                <th>分类</th>
                <th class="t-right">售价</th>
                <th>状态</th>
                <th class="t-right">监管操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="p in visiblePlatformProducts" :key="p.productId">
                <td>
                  <div class="table-product-cell">
                    <ProductImage :src="p.imageUrl" :alt="p.title" />
                    <div>
                      <strong class="table-title-clamp" :title="p.title">{{ p.title }}</strong
                      ><span v-if="p.skus?.length">{{ p.skus.length }} 个规格</span>
                    </div>
                  </div>
                </td>
                <td>{{ merchantName(p.merchantId, p) }}</td>
                <td>
                  <span class="category-label">{{ categoryName(p.categoryCode) }}</span>
                </td>
                <td class="t-right tabular-nums">
                  {{ priceSku(p) ? money(priceSku(p).priceCent) + ' 起' : '暂无有效规格' }}
                </td>
                <td>
                  <span
                    class="status-tag"
                    :class="
                      p.status === 'PUBLISHED'
                        ? 'published'
                        : p.status === 'DRAFT'
                          ? 'draft'
                          : 'unpublished'
                    "
                    ><i></i>{{ productStatusLabel(p.status) }}</span
                  >
                </td>
                <td class="t-right">
                  <button
                    type="button"
                    class="row-action-danger"
                    :disabled="loading || !!error || preview || busy || p.status !== 'PUBLISHED'"
                    @click="forceProduct(p)"
                  >
                    强制下架
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
          <div v-if="!visiblePlatformProducts.length" class="admin-empty">暂无匹配商品</div>
        </div>
      </section></template
    >

    <template v-else-if="route === '/admin/orders'"
      ><section class="ops-card">
        <div class="ops-card-header">
          <h2>订单监管</h2>
          <span>{{ preview ? orders.length : pageInfo.total }} 笔</span>
        </div>
        <label class="ops-search"
          ><Icon name="search" :size="17" /><input v-model="search" placeholder="订单号"
        /></label>
        <div class="ops-table-wrap">
          <table class="ops-table">
            <thead>
              <tr>
                <th>订单</th>
                <th>商户</th>
                <th>实付金额</th>
                <th>状态</th>
                <th>创建时间</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="o in filtered" :key="o.orderId">
                <td>
                  <strong class="mono-id-trunc" :title="o.orderId">{{ o.orderId }}</strong
                  ><small>{{ o.items?.[0]?.title || '—' }}</small>
                </td>
                <td>{{ merchantName(o.merchantId, o) }}</td>
                <td>{{ money(o.totalCent) }}</td>
                <td>
                  <span
                    class="status-tag"
                    :class="
                      o.status === 'COMPLETED'
                        ? 'tone-ok'
                        : o.status === 'PAID'
                          ? 'tone-info'
                          : o.status === 'REFUNDED'
                            ? 'tone-danger'
                            : 'tone-warn'
                    "
                    >{{ orderStatusLabel(o.status) }}</span
                  >
                </td>
                <td>{{ dateTime(o.createdAt) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section></template
    >

    <template v-else-if="route === '/admin/disputes'"
      ><div class="ops-kpis dispute-kpis">
        <div>
          <span>售后工单</span><strong>{{ preview ? aftersales.length : pageInfo.total }}</strong>
        </div>
        <div>
          <span>待平台介入</span><strong class="red-text">{{ disputedCount }}</strong>
        </div>
      </div>
      <section class="ops-card">
        <div class="ops-card-header">
          <div><h2>争议工单</h2></div>
          <div class="ops-header-controls">
            <select class="admin-input compact-select" v-model="state">
              <option value="">全部状态</option>
              <option value="REQUESTED">待商户审核</option>
              <option value="DISPUTED">待平台裁决</option>
              <option value="REFUNDED">已退款</option>
              <option value="REJECTED">已驳回</option></select
            ><span>{{ preview ? aftersales.length : pageInfo.total }} 条</span>
          </div>
        </div>
        <div class="ops-list-line dispute-line" v-for="a in aftersales" :key="a.id">
          <span class="mini-icon"><Icon name="shield" /></span>
          <div>
            <strong
              >{{
                a.orderId.length > 12 ? '订单 #' + a.orderId.slice(0, 8).toUpperCase() : a.orderId
              }}
              · {{ merchantName(a.merchantId) }}</strong
            ><small>{{ a.reason }} · {{ dateTime(a.createdAt) }}</small>
          </div>
          <span
            class="status-tag"
            :class="
              a.status === 'DISPUTED'
                ? 'tone-warn'
                : a.status === 'REFUNDED' || a.status === 'APPROVED'
                  ? 'tone-ok'
                  : a.status === 'REJECTED'
                    ? 'tone-danger'
                    : 'tone-info'
            "
            >{{ afterSaleStatusLabel(a.status) }}</span
          ><button class="outline-button small" @click="openDispute(a)">
            {{ a.status === 'DISPUTED' ? '查看处理' : '查看历程' }}
          </button>
        </div>
        <div v-if="!aftersales.length" class="admin-empty">当前没有待处理工单</div>
        <div class="review-inline" v-if="selectedId && aftersales.find((a) => a.id === selectedId)">
          <h3>
            {{
              aftersales.find((a) => a.id === selectedId).status === 'DISPUTED'
                ? '争议裁决'
                : '处理历程'
            }}
            · {{ aftersales.find((a) => a.id === selectedId).orderId }}
          </h3>
          <div class="review-history">
            <strong>处理历程</strong>
            <ol v-if="historyEvents.length">
              <li v-for="(e, i) in historyEvents" :key="e.eventId || i">
                <b>{{ orderEventLabel(e.type) }}</b
                ><small
                  >{{ dateTime(e.occurredAt)
                  }}<template v-if="e.reason"> · {{ e.reason }}</template></small
                >
              </li>
            </ol>
            <p v-else-if="historyLoading" class="muted-short">正在加载处理历程…</p>
            <p v-else class="muted-short">{{ historyError || '历史记录不完整，仅显示当前状态' }}</p>
          </div>
          <template v-if="aftersales.find((a) => a.id === selectedId).status === 'DISPUTED'"
            ><label class="field-label" for="platform-field-2">裁决说明</label>
            <div class="quick-chip-row">
              <button type="button" class="quick-chip" @click="reason = '核实属实，批准全额退款'">
                全额退回</button
              ><button
                type="button"
                class="quick-chip"
                @click="reason = '商品已按约备好，驳回退款申请'"
              >
                维持商户决定
              </button>
            </div>
            <textarea
              id="platform-field-2"
              class="admin-input"
              v-model="reason"
              rows="3"
              maxlength="500"
              placeholder="填写或点选裁决意见"
            ></textarea>
            <div class="form-buttons">
              <button
                class="outline-button"
                :disabled="loading || !!error || preview || busy || !reason.trim()"
                @click="
                  decideRefund(
                    aftersales.find((a) => a.id === selectedId),
                    false,
                  )
                "
              >
                驳回</button
              ><button
                class="teal-button"
                :disabled="loading || !!error || preview || busy || !reason.trim()"
                @click="
                  decideRefund(
                    aftersales.find((a) => a.id === selectedId),
                    true,
                  )
                "
              >
                批准退款
              </button>
            </div></template
          >
        </div>
      </section></template
    >

    <template v-else-if="route === '/admin/categories'"
      ><div class="ops-grid">
        <section class="ops-card">
          <div class="ops-card-header">
            <h2>类目</h2>
            <span>{{ categories.length }} 个</span>
          </div>
          <div class="ops-list-line" v-for="c in categories" :key="c.code">
            <span class="mini-icon"><Icon name="grid" /></span>
            <div>
              <strong>{{ c.name }}</strong
              ><small>{{ c.code }}</small>
            </div>
            <span class="status-tag" :class="c.active ? 'published' : 'draft'">{{
              c.active ? '启用' : '停用'
            }}</span
            ><button
              class="row-link"
              @click="toggleCategory(c)"
              :disabled="loading || !!error || preview || busy"
            >
              {{ c.active ? '停用' : '恢复' }}
            </button>
          </div>
        </section>
        <form class="ops-card ops-sideform" @submit.prevent="saveCategory">
          <h2>编辑分类</h2>
          <label class="field-label" for="platform-field-3">编码</label
          ><input
            id="platform-field-3"
            class="admin-input"
            v-model.trim="category.code"
            required
            maxlength="32"
          /><label class="field-label" for="platform-field-4">名称</label
          ><input
            id="platform-field-4"
            class="admin-input"
            v-model.trim="category.name"
            required
            maxlength="50"
          /><label class="field-label" for="platform-field-5">状态</label
          ><select id="platform-field-5" class="admin-input" v-model="category.active">
            <option :value="true">启用</option>
            <option :value="false">停用</option></select
          ><button
            type="submit"
            class="teal-button"
            :disabled="loading || !!error || preview || busy"
          >
            {{ preview ? '设计预览' : '保存分类' }}
          </button>
        </form>
      </div></template
    >

    <UiPagination
      v-if="!preview && route !== '/admin' && route !== '/admin/categories' && pageInfo.total > 0"
      :page="page"
      :has-next="pageInfo.hasNext"
      :busy="loading"
      @previous="page--"
      @next="page++"
      >共 {{ pageInfo.total }} 条</UiPagination
    >
  </BackofficeShell>
</template>
