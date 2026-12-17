<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { api, query } from '../services/api.js';
import { formatErrorWithTrace } from '../services/api-error.js';
import { dateTime, pathId } from '../services/page-utils.js';
import { requestScope } from '../services/request-scope.js';
import { go, money, preview, store } from '../services/store.js';
import type {
  MerchantHealthStatus,
  MerchantInsightsResponseDTO,
  RestockAlertResponseDTO,
  RestockUrgency,
} from '../services/api-types';

type WindowDays = 7 | 14 | 30;

const props = withDefaults(
  defineProps<{
    merchantId: string;
    merchantName?: string;
  }>(),
  {
    merchantName: '',
  },
);

const WINDOW_OPTIONS: WindowDays[] = [7, 14, 30];

const HEALTH_META: Record<
  MerchantHealthStatus,
  { label: string; summary: string; toneClass: string; icon: string }
> = {
  HEALTHY: {
    label: '健康',
    summary: '履约效率、售后率与在售规格库存均处于平稳健康区间',
    toneClass: 'is-healthy',
    icon: 'circleCheck',
  },
  WATCH: {
    label: '关注',
    summary: '部分热销规格库存偏低或现场待取单量上升，建议提前备货与关注核销节奏',
    toneClass: 'is-watch',
    icon: 'info',
  },
  ACTION_REQUIRED: {
    label: '需处理',
    summary: '存在缺货断供风险、待处理售后或自提积压，请按下方行动清单优先处置',
    toneClass: 'is-action',
    icon: 'alert',
  },
};

const URGENCY_META: Record<RestockUrgency, { label: string; badgeClass: string; rank: number }> = {
  CRITICAL: { label: '紧急补货', badgeClass: 'tone-danger', rank: 0 },
  LOW: { label: '库存偏低', badgeClass: 'tone-warn', rank: 1 },
  WATCH: { label: '建议关注', badgeClass: 'tone-info', rank: 2 },
};

function buildDemoInsights(
  days: WindowDays,
  mid: string,
  mName: string,
): MerchantInsightsResponseDTO {
  const factor = days === 7 ? 1 : days === 14 ? 2 : 4;
  return {
    merchantId: mid || 'preview-m1',
    merchantName: mName || '东湖便利',
    windowDays: days,
    generatedAt: '2026-11-27T14:30:00Z',
    healthStatus: 'WATCH',
    totalOrders: 96 * factor,
    paidOrders: 92 * factor,
    completedOrders: 86 * factor,
    refundedOrders: 3 * factor,
    refundRate: 0.031,
    completedAmountCent: 186400 * factor,
    pendingPickupCount: 3,
    readyPickupCount: 5,
    openAfterSaleCount: 1,
    activeSkuCount: 18,
    zeroStockSkuCount: 1,
    lowStockSkuCount: 3,
    restockAlerts: [
      {
        skuId: 'preview-sku-1',
        productId: 'preview-p1',
        productTitle: '冰镇无糖乌龙茶 500ml',
        specKey: '单瓶冷藏',
        available: 0,
        recentSoldQuantity: 42 * factor,
        estimatedDaysOfCover: 0,
        suggestedRestockQuantity: 48,
        urgency: 'CRITICAL',
      },
      {
        skuId: 'preview-sku-2',
        productId: 'preview-p2',
        productTitle: '每日鲜牛奶 250ml',
        specKey: '盒装现货',
        available: 6,
        recentSoldQuantity: 28 * factor,
        estimatedDaysOfCover: 1.5,
        suggestedRestockQuantity: 30,
        urgency: 'LOW',
      },
      {
        skuId: 'preview-sku-3',
        productId: 'preview-p3',
        productTitle: '考试顺滑中性笔套装',
        specKey: '0.5mm 黑 6支装',
        available: 14,
        recentSoldQuantity: 19 * factor,
        estimatedDaysOfCover: 5.2,
        suggestedRestockQuantity: 20,
        urgency: 'WATCH',
      },
    ],
    actionHints: [
      '「冰镇无糖乌龙茶 500ml · 单瓶冷藏」当前可售为 0，建议立即补货至少 48 件恢复销售。',
      '门店现场共有 5 单待自提核销、3 单待备货，课间高峰请留意核销台叫号效率。',
      '当前仍有 1 笔待审核售后申请，建议在 2 小时内响应买家诉求以保持低争议率。',
    ],
  };
}

const scope = requestScope();
const windowDays = ref<WindowDays>(7);
const insights = ref<MerchantInsightsResponseDTO | null>(null);
const loading = ref(false);
const error = ref('');
const forbidden = ref(false);
const degraded = ref(false);
let loadVersion = 0;

function currentActorId(): string {
  return (store.user as { userId?: string } | null)?.userId || '';
}

function safeInt(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

function safeNullableNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function normalizeUrgency(raw: unknown): RestockUrgency {
  if (raw === 'CRITICAL' || raw === 'LOW' || raw === 'WATCH') return raw;
  return 'WATCH';
}

function normalizeHealth(raw: unknown): MerchantHealthStatus {
  if (raw === 'HEALTHY' || raw === 'WATCH' || raw === 'ACTION_REQUIRED') return raw;
  return 'HEALTHY';
}

function normalizeAlert(raw: Record<string, unknown>, idx: number): RestockAlertResponseDTO {
  return {
    skuId: String(raw.skuId ?? `sku-${idx}`),
    productId: String(raw.productId ?? ''),
    productTitle: String(raw.productTitle ?? raw.title ?? '未命名商品'),
    specKey: String(raw.specKey ?? '默认规格'),
    available: Math.max(0, safeInt(raw.available, 0)),
    recentSoldQuantity: Math.max(0, safeInt(raw.recentSoldQuantity, 0)),
    estimatedDaysOfCover: safeNullableNumber(raw.estimatedDaysOfCover),
    suggestedRestockQuantity: Math.max(0, safeInt(raw.suggestedRestockQuantity, 0)),
    urgency: normalizeUrgency(raw.urgency),
  };
}

function normalizeInsights(raw: unknown): MerchantInsightsResponseDTO {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const rawAlerts = Array.isArray(obj.restockAlerts) ? obj.restockAlerts : [];
  const alerts = rawAlerts
    .map((item, idx) => normalizeAlert((item || {}) as Record<string, unknown>, idx))
    .sort((a, b) => URGENCY_META[a.urgency].rank - URGENCY_META[b.urgency].rank);
  const rawHints = Array.isArray(obj.actionHints) ? obj.actionHints : [];
  const actionHints = rawHints
    .map((hint) => (typeof hint === 'string' ? hint.trim() : ''))
    .filter((hint) => hint.length > 0);

  return {
    merchantId: String(obj.merchantId ?? props.merchantId ?? ''),
    merchantName: String(obj.merchantName ?? props.merchantName ?? '校内商户'),
    windowDays: Math.max(1, safeInt(obj.windowDays, windowDays.value)),
    generatedAt: typeof obj.generatedAt === 'string' ? obj.generatedAt : '',
    healthStatus: normalizeHealth(obj.healthStatus),
    totalOrders: Math.max(0, safeInt(obj.totalOrders, 0)),
    paidOrders: Math.max(0, safeInt(obj.paidOrders, 0)),
    completedOrders: Math.max(0, safeInt(obj.completedOrders, 0)),
    refundedOrders: Math.max(0, safeInt(obj.refundedOrders, 0)),
    refundRate: safeNullableNumber(obj.refundRate),
    completedAmountCent: Math.max(0, safeInt(obj.completedAmountCent, 0)),
    pendingPickupCount: Math.max(0, safeInt(obj.pendingPickupCount, 0)),
    readyPickupCount: Math.max(0, safeInt(obj.readyPickupCount, 0)),
    openAfterSaleCount: Math.max(0, safeInt(obj.openAfterSaleCount, 0)),
    activeSkuCount: Math.max(0, safeInt(obj.activeSkuCount, 0)),
    zeroStockSkuCount: Math.max(0, safeInt(obj.zeroStockSkuCount, 0)),
    lowStockSkuCount: Math.max(0, safeInt(obj.lowStockSkuCount, 0)),
    restockAlerts: alerts,
    actionHints,
  };
}

const healthMeta = computed(() =>
  insights.value ? HEALTH_META[insights.value.healthStatus] : HEALTH_META.HEALTHY,
);

function formatRefundRate(rate: number | null): string {
  if (rate === null || !Number.isFinite(rate)) return '—';
  const pct = rate > 1 ? rate : rate * 100;
  return pct.toFixed(1) + '%';
}

function formatDaysOfCover(days: number | null): string {
  if (days === null || !Number.isFinite(days)) return '—';
  if (days <= 0) return '已售罄';
  return days >= 10 ? Math.round(days) + ' 天' : days.toFixed(1) + ' 天';
}

function urgencyMeta(urgency: RestockUrgency) {
  return URGENCY_META[urgency] || URGENCY_META.WATCH;
}

async function loadInsights() {
  const stamp = ++loadVersion;
  const targetMid = props.merchantId;
  const actor = currentActorId();
  const req = scope.begin();

  if (preview) {
    insights.value = buildDemoInsights(windowDays.value, targetMid, props.merchantName);
    error.value = '';
    forbidden.value = false;
    degraded.value = false;
    loading.value = false;
    return;
  }

  if (!targetMid) {
    insights.value = null;
    loading.value = false;
    return;
  }

  if (insights.value && insights.value.merchantId !== targetMid) {
    insights.value = null;
  }

  loading.value = true;
  error.value = '';
  forbidden.value = false;
  degraded.value = false;

  try {
    const raw = await api(
      '/merchants/' + pathId(targetMid) + '/insights' + query({ days: windowDays.value }),
      { signal: req.signal },
    );
    if (stamp !== loadVersion || props.merchantId !== targetMid || currentActorId() !== actor) {
      return;
    }
    insights.value = normalizeInsights(raw);
  } catch (err: unknown) {
    const e = err as { name?: string; code?: string; status?: number; message?: string };
    if (stamp !== loadVersion || e?.name === 'AbortError') return;
    if (
      e?.status === 403 ||
      e?.code === 'A0006' ||
      e?.code === 'A0003' ||
      e?.status === 401 ||
      e?.code === 'A0004'
    ) {
      insights.value = null;
      forbidden.value = true;
      degraded.value = true;
      error.value = e?.message || '当前账号无权查看商户经营诊断看板';
    } else if (
      e?.code === 'NETWORK' ||
      e?.code === 'TIMEOUT' ||
      e?.status === 0 ||
      e?.status === 404 ||
      e?.status === 501 ||
      e?.status === 503
    ) {
      degraded.value = true;
      error.value = formatErrorWithTrace(
        err,
        e?.message || '经营诊断服务暂时不可用或网络异常，请稍后重试',
      );
    } else {
      error.value = formatErrorWithTrace(err, e?.message || '读取经营诊断数据失败');
    }
  } finally {
    if (stamp === loadVersion) {
      loading.value = false;
    }
  }
}

watch([() => props.merchantId, windowDays], () => {
  void loadInsights();
});

onMounted(() => {
  void loadInsights();
});

onUnmounted(() => {
  ++loadVersion;
});
</script>

<template>
  <div class="insights-stack" aria-label="商户经营诊断与补货预警看板">
    <section class="ops-card governance-panel">
      <div class="ops-card-header insights-header">
        <div class="telemetry-title-group">
          <h2>经营健康度与智能补货诊断</h2>
          <span v-if="insights?.generatedAt" class="governance-pill">
            生成时间 {{ dateTime(insights.generatedAt) }}
          </span>
        </div>
        <div class="ops-header-controls">
          <div class="filter-pills" role="group" aria-label="统计周期切换">
            <button
              v-for="d in WINDOW_OPTIONS"
              :key="d"
              type="button"
              :class="{ active: windowDays === d }"
              :disabled="loading"
              @click="windowDays = d"
            >
              近 {{ d }} 天
            </button>
          </div>
          <button
            type="button"
            class="outline-button small"
            :disabled="loading"
            @click="loadInsights"
          >
            <Icon name="refresh" :size="14" />刷新诊断
          </button>
        </div>
      </div>

      <div v-if="loading && !insights" class="admin-empty" role="status">
        正在计算门店近 {{ windowDays }} 天履约与库存诊断…
      </div>

      <div
        v-else-if="error && !insights"
        class="governance-degraded"
        :class="{ 'is-warn': degraded && !forbidden }"
        role="alert"
      >
        <Icon :name="forbidden ? 'shield' : degraded ? 'info' : 'alert'" :size="18" />
        <div>
          <strong>{{
            forbidden ? '无权查看经营诊断' : degraded ? '经营诊断暂不可用' : '读取经营诊断失败'
          }}</strong>
          <p>{{ error }}</p>
        </div>
        <button
          v-if="!forbidden"
          type="button"
          class="outline-button small"
          :disabled="loading"
          @click="loadInsights"
        >
          重试
        </button>
      </div>

      <template v-else-if="insights">
        <div v-if="error" class="governance-inline-warn" role="alert">
          <Icon name="alert" :size="15" />
          <span>最近一次刷新失败（{{ error }}），当前展示上一份诊断结果</span>
        </div>

        <div class="insights-health-banner" :class="healthMeta.toneClass" role="status">
          <span class="insights-health-icon" aria-hidden="true">
            <Icon :name="healthMeta.icon" :size="20" />
          </span>
          <div class="insights-health-copy">
            <div class="insights-health-title-row">
              <strong>门店状态：{{ healthMeta.label }}</strong>
              <span class="insights-window-tag">
                {{ insights.merchantName || merchantName || '当前门店' }} · 近
                {{ insights.windowDays }} 天窗口
              </span>
            </div>
            <p>{{ healthMeta.summary }}</p>
          </div>
        </div>

        <div class="obs-kpi-grid insights-kpi-grid">
          <article class="obs-kpi-card">
            <span>已完成成交额</span>
            <strong>{{ money(insights.completedAmountCent) }}</strong>
            <small>
              完结 {{ insights.completedOrders }} 单 · 已付 {{ insights.paidOrders }} / 总计
              {{ insights.totalOrders }} 单
            </small>
          </article>

          <article class="obs-kpi-card">
            <span>周期退款率</span>
            <strong :class="{ 'warn-text': (insights.refundRate ?? 0) >= 0.08 }">
              {{ formatRefundRate(insights.refundRate) }}
            </strong>
            <small>
              已退款 {{ insights.refundedOrders }} 单 · 待处理售后
              {{ insights.openAfterSaleCount }} 单
            </small>
          </article>

          <article class="obs-kpi-card">
            <span>现场自提待办</span>
            <strong :class="{ 'brand-text': insights.readyPickupCount > 0 }">
              {{ insights.pendingPickupCount + insights.readyPickupCount }}
            </strong>
            <small>
              待备货 {{ insights.pendingPickupCount }} 单 · 待核销
              {{ insights.readyPickupCount }} 单
            </small>
          </article>

          <article class="obs-kpi-card">
            <span>在售规格库存健康</span>
            <strong :class="{ 'red-text': insights.zeroStockSkuCount > 0 }">
              {{ insights.activeSkuCount }} 款
            </strong>
            <small>
              缺货 {{ insights.zeroStockSkuCount }} 款 · 低库存 {{ insights.lowStockSkuCount }} 款
            </small>
          </article>
        </div>
      </template>
    </section>

    <template v-if="insights">
      <section class="ops-card governance-panel">
        <div class="ops-card-header">
          <div>
            <h2>经营行动建议清单</h2>
            <span>共 {{ insights.actionHints.length }} 项重点提示</span>
          </div>
          <div class="ops-header-controls">
            <button
              v-if="insights.openAfterSaleCount > 0"
              type="button"
              class="outline-button small"
              @click="go('/merchant/aftersales')"
            >
              处理售后 ({{ insights.openAfterSaleCount }})
            </button>
            <button
              v-if="insights.readyPickupCount > 0"
              type="button"
              class="outline-button small"
              @click="go('/merchant/pickup')"
            >
              前往核销 ({{ insights.readyPickupCount }})
            </button>
          </div>
        </div>

        <ul v-if="insights.actionHints.length" class="insights-hint-list">
          <li v-for="(hint, idx) in insights.actionHints" :key="idx" class="insights-hint-item">
            <span class="insights-hint-bullet" aria-hidden="true">{{ idx + 1 }}</span>
            <span>{{ hint }}</span>
          </li>
        </ul>
        <div v-else class="admin-empty">
          <Icon name="circleCheck" :size="20" />
          <span>当前门店各项履约与库存指标平稳，暂无待办建议</span>
        </div>
      </section>

      <section class="ops-card governance-panel">
        <div class="ops-card-header">
          <div>
            <h2>智能补货预警明细</h2>
            <span>共 {{ insights.restockAlerts.length }} 个预警规格</span>
          </div>
          <button type="button" class="outline-button small" @click="go('/merchant/inventory')">
            <Icon name="box" :size="14" />前往库存管理
          </button>
        </div>

        <div v-if="insights.restockAlerts.length" class="ops-table-wrap">
          <table class="ops-table insights-alert-table">
            <thead>
              <tr>
                <th>商品与规格</th>
                <th>紧急程度</th>
                <th class="t-right">当前可售</th>
                <th class="t-right">近 {{ insights.windowDays }} 天销量</th>
                <th class="t-right">预计可售天数</th>
                <th class="t-right">建议补货量</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="alert in insights.restockAlerts" :key="alert.skuId">
                <td>
                  <div class="insights-sku-cell">
                    <strong>{{ alert.productTitle }}</strong>
                    <small
                      >{{ alert.specKey }} ·
                      <code class="mono-chip muted">{{ alert.skuId }}</code></small
                    >
                  </div>
                </td>
                <td>
                  <span class="status-tag" :class="urgencyMeta(alert.urgency).badgeClass">
                    {{ urgencyMeta(alert.urgency).label }}
                  </span>
                </td>
                <td
                  class="t-right tabular-cell"
                  :class="{
                    'red-text': alert.available === 0,
                    'warn-text': alert.available > 0 && alert.urgency !== 'WATCH',
                  }"
                >
                  {{ alert.available }}
                </td>
                <td class="t-right tabular-cell">{{ alert.recentSoldQuantity }}</td>
                <td class="t-right tabular-cell">
                  {{ formatDaysOfCover(alert.estimatedDaysOfCover) }}
                </td>
                <td class="t-right tabular-cell insights-restock-qty">
                  +{{ alert.suggestedRestockQuantity }}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <div v-else class="admin-empty">
          <Icon name="circleCheck" :size="20" />
          <span>当前周期内所有在售规格库存充足，暂无补货预警</span>
        </div>
      </section>
    </template>
  </div>
</template>
