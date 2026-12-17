<script lang="ts">
import type {
  GovernanceRiskAlertResponseDTO,
  PlatformGovernanceOverviewResponseDTO,
} from '../services/api-types';

export type GovernanceWindowDays = 7 | 14 | 30;
export type NormalizedHealthLevel = 'HEALTHY' | 'ATTENTION' | 'CRITICAL';
export type NormalizedAlertSeverity = 'HIGH' | 'MEDIUM' | 'LOW';

export const GOVERNANCE_WINDOWS: GovernanceWindowDays[] = [7, 14, 30];

const HEALTH_META: Record<
  NormalizedHealthLevel,
  {
    level: NormalizedHealthLevel;
    label: string;
    summary: string;
    toneClass: string;
    icon: string;
  }
> = {
  HEALTHY: {
    level: 'HEALTHY',
    label: '健康',
    summary: '全站商户经营、商品供给、售后争议与知识库索引均运行平稳',
    toneClass: 'is-healthy',
    icon: 'circleCheck',
  },
  ATTENTION: {
    level: 'ATTENTION',
    label: '关注',
    summary: '存在待审核商户入驻申请、在途售后或部分治理指标波动，建议按优先级巡检处置',
    toneClass: 'is-watch',
    icon: 'info',
  },
  CRITICAL: {
    level: 'CRITICAL',
    label: '需紧急处置',
    summary: '存在待平台介入裁决的争议售后或知识库索引失败等高优先级风险，请立即介入处理',
    toneClass: 'is-action',
    icon: 'alert',
  },
};

const SEVERITY_META: Record<
  NormalizedAlertSeverity,
  { severity: NormalizedAlertSeverity; label: string; badgeClass: string; rank: number }
> = {
  HIGH: { severity: 'HIGH', label: '高危', badgeClass: 'tone-danger', rank: 0 },
  MEDIUM: { severity: 'MEDIUM', label: '关注', badgeClass: 'tone-warn', rank: 1 },
  LOW: { severity: 'LOW', label: '提示', badgeClass: 'tone-info', rank: 2 },
};

function safeNonNegativeInt(value: unknown, fallback = 0): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(0, Math.trunc(num));
}

export function normalizeGovernanceWindowDays(raw: unknown): GovernanceWindowDays {
  const n = Number(raw);
  if (n === 14) return 14;
  if (n === 30) return 30;
  return 7;
}

export function resolveGovernanceHealthMeta(level: unknown) {
  const normalized = String(level ?? '')
    .trim()
    .toUpperCase();
  if (normalized === 'CRITICAL') return HEALTH_META.CRITICAL;
  if (normalized === 'ATTENTION') return HEALTH_META.ATTENTION;
  return HEALTH_META.HEALTHY;
}

export function resolveGovernanceSeverityMeta(severity: unknown) {
  const normalized = String(severity ?? '')
    .trim()
    .toUpperCase();
  if (normalized === 'HIGH') return SEVERITY_META.HIGH;
  if (normalized === 'MEDIUM') return SEVERITY_META.MEDIUM;
  return SEVERITY_META.LOW;
}

const ALLOWED_GOVERNANCE_ADMIN_PATHS = new Set([
  '/admin',
  '/admin/applications',
  '/admin/merchants',
  '/admin/products',
  '/admin/orders',
  '/admin/disputes',
  '/admin/knowledge',
  '/admin/knowledge/debug',
  '/admin/categories',
]);

let blockedUnauthorizedGuard: {
  identityVersion: number;
  actor: string;
  message: string;
} | null = null;

export function sanitizeGovernanceTargetRoute(raw: unknown): string {
  const text = String(raw ?? '').trim();
  if (!text) return '/admin';
  const stripped = text.startsWith('#') ? text.slice(1).trim() : text;
  if (!stripped.startsWith('/') || stripped.startsWith('//')) return '/admin';
  if (/[\r\n\t\0\\]/.test(stripped) || stripped.includes('..')) return '/admin';
  const qIndex = stripped.indexOf('?');
  const pathname = qIndex >= 0 ? stripped.slice(0, qIndex) : stripped;
  if (!ALLOWED_GOVERNANCE_ADMIN_PATHS.has(pathname)) return '/admin';
  return stripped;
}

export function normalizeGovernanceRiskAlert(
  raw: unknown,
  index = 0,
): GovernanceRiskAlertResponseDTO {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const sevMeta = resolveGovernanceSeverityMeta(obj.severity);
  const rawCode = typeof obj.code === 'string' && obj.code.trim() ? obj.code.trim() : '';
  const rawTitle = typeof obj.title === 'string' && obj.title.trim() ? obj.title.trim() : '';
  const rawDetail = typeof obj.detail === 'string' && obj.detail.trim() ? obj.detail.trim() : '';
  return {
    code: rawCode || `GOV_ALERT_${index + 1}`,
    severity: sevMeta.severity,
    title: rawTitle || '平台治理风险提醒',
    count: safeNonNegativeInt(obj.count, 0),
    detail: rawDetail || '请前往对应治理模块复核实时明细',
    targetRoute: sanitizeGovernanceTargetRoute(obj.targetRoute),
  };
}

export function sortGovernanceAlerts(
  alerts: GovernanceRiskAlertResponseDTO[],
): GovernanceRiskAlertResponseDTO[] {
  return [...alerts].sort((a, b) => {
    const rankDiff =
      resolveGovernanceSeverityMeta(a.severity).rank -
      resolveGovernanceSeverityMeta(b.severity).rank;
    if (rankDiff !== 0) return rankDiff;
    const countDiff = safeNonNegativeInt(b.count, 0) - safeNonNegativeInt(a.count, 0);
    if (countDiff !== 0) return countDiff;
    return String(a.code || '').localeCompare(String(b.code || ''));
  });
}

export function deriveGovernanceActionHints(
  overview: Omit<PlatformGovernanceOverviewResponseDTO, 'actionHints'>,
): string[] {
  const hints: string[] = [];
  if (overview.platformReviewAfterSales > 0) {
    hints.push(
      `当前有 ${overview.platformReviewAfterSales} 笔争议售后等待平台介入裁决，建议优先核实履约记录并完成判责。`,
    );
  }
  if (overview.failedKnowledgeDocs > 0) {
    hints.push(
      `知识库存在 ${overview.failedKnowledgeDocs} 篇文档索引失败，建议前往知识库模块检查内容格式并重新发起索引。`,
    );
  }
  if (overview.pendingApplications > 0) {
    hints.push(
      `共有 ${overview.pendingApplications} 份商户入驻申请待审核，请核验校内经营资质后及时批复。`,
    );
  }
  if (overview.suspendedMerchants > 0) {
    hints.push(
      `当前有 ${overview.suspendedMerchants} 家商户处于暂停营业监管状态，可结合整改情况复核经营资格。`,
    );
  }
  if (!hints.length) {
    hints.push(
      '平台近周期内入驻审核、商品供给、争议售后与知识索引均处于健康水位，保持常规巡检即可。',
    );
  }
  return hints;
}

export function normalizeGovernanceOverview(
  raw: unknown,
  fallbackDays = 7,
): PlatformGovernanceOverviewResponseDTO {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const windowDays = Math.max(1, safeNonNegativeInt(obj.windowDays, fallbackDays) || fallbackDays);
  const activeMerchants = safeNonNegativeInt(obj.activeMerchants, 0);
  const suspendedMerchants = safeNonNegativeInt(obj.suspendedMerchants, 0);
  const totalMerchants = Math.max(
    activeMerchants + suspendedMerchants,
    safeNonNegativeInt(obj.totalMerchants, activeMerchants + suspendedMerchants),
  );
  const publishedProducts = safeNonNegativeInt(obj.publishedProducts, 0);
  const totalProducts = Math.max(
    publishedProducts,
    safeNonNegativeInt(obj.totalProducts, publishedProducts),
  );
  const platformReviewAfterSales = safeNonNegativeInt(obj.platformReviewAfterSales, 0);
  const openAfterSales = Math.max(
    platformReviewAfterSales,
    safeNonNegativeInt(obj.openAfterSales, platformReviewAfterSales),
  );
  const pendingApplications = safeNonNegativeInt(obj.pendingApplications, 0);
  const failedKnowledgeDocs = safeNonNegativeInt(obj.failedKnowledgeDocs, 0);
  const indexingKnowledgeDocs = safeNonNegativeInt(obj.indexingKnowledgeDocs, 0);

  let healthLevel: NormalizedHealthLevel;
  const rawHealth = String(obj.healthLevel ?? '')
    .trim()
    .toUpperCase();
  if (rawHealth === 'HEALTHY' || rawHealth === 'ATTENTION' || rawHealth === 'CRITICAL') {
    healthLevel = rawHealth;
  } else if (platformReviewAfterSales > 0 || failedKnowledgeDocs > 0) {
    healthLevel = 'CRITICAL';
  } else if (pendingApplications > 0 || openAfterSales > 0 || suspendedMerchants > 0) {
    healthLevel = 'ATTENTION';
  } else {
    healthLevel = 'HEALTHY';
  }

  const rawAlerts = Array.isArray(obj.riskAlerts) ? obj.riskAlerts : [];
  const riskAlerts = sortGovernanceAlerts(
    rawAlerts.map((item, idx) => normalizeGovernanceRiskAlert(item, idx)),
  );

  const baseOverview = {
    windowDays,
    generatedAt: typeof obj.generatedAt === 'string' ? obj.generatedAt : '',
    healthLevel,
    totalMerchants,
    activeMerchants,
    suspendedMerchants,
    pendingApplications,
    totalProducts,
    publishedProducts,
    openAfterSales,
    platformReviewAfterSales,
    failedKnowledgeDocs,
    indexingKnowledgeDocs,
    riskAlerts,
  };

  const explicitHints = Array.isArray(obj.actionHints)
    ? obj.actionHints
        .map((h) => (typeof h === 'string' ? h.trim() : ''))
        .filter((h) => h.length > 0)
    : [];

  return {
    ...baseOverview,
    actionHints:
      explicitHints.length > 0 ? explicitHints : deriveGovernanceActionHints(baseOverview),
  };
}

export function buildDemoGovernanceOverview(
  days: GovernanceWindowDays = 7,
): PlatformGovernanceOverviewResponseDTO {
  const factor = days === 7 ? 1 : days === 14 ? 2 : 3;
  return normalizeGovernanceOverview(
    {
      windowDays: days,
      generatedAt: '2026-11-27T14:30:00Z',
      healthLevel: 'ATTENTION',
      totalMerchants: 6,
      activeMerchants: 5,
      suspendedMerchants: 1,
      pendingApplications: 2,
      totalProducts: 42,
      publishedProducts: 36,
      openAfterSales: 2 * factor,
      platformReviewAfterSales: 1,
      failedKnowledgeDocs: 0,
      indexingKnowledgeDocs: 1,
      riskAlerts: [
        {
          code: 'PLATFORM_DISPUTE_BACKLOG',
          severity: 'HIGH',
          title: '待平台介入售后争议',
          count: 1,
          detail: '存在买卖双方协商未果并升级至平台裁决的退款申请，需核验履约流水。',
          targetRoute: '/admin/disputes',
        },
        {
          code: 'PENDING_MERCHANT_APPLICATIONS',
          severity: 'MEDIUM',
          title: '待审核商户入驻申请',
          count: 2,
          detail: '新提交的校内门店入驻资料等待人工资质核验与审批。',
          targetRoute: '/admin/applications',
        },
        {
          code: 'SUSPENDED_MERCHANTS_WATCH',
          severity: 'LOW',
          title: '暂停营业商户复核提醒',
          count: 1,
          detail: '部分门店处于暂停营业状态，可在商户监管列表跟进整改进度。',
          targetRoute: '/admin/merchants',
        },
      ],
      actionHints: [
        '优先前往「争议处理」核实 1 笔待平台裁决售后工单，避免买家长时间等待。',
        '「商户审核」中有 2 份待审入驻申请，建议在 24 小时内完成资质审核。',
        '当前有 1 篇知识文档正在异步索引中，可在知识库模块留意索引完成状态。',
      ],
    },
    days,
  );
}
</script>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { api, query } from '../services/api.js';
import { formatErrorWithTrace } from '../services/api-error.js';
import { dateTime } from '../services/page-utils.js';
import { requestScope } from '../services/request-scope.js';
import { go, preview, store } from '../services/store.js';

const scope = requestScope();
const windowDays = ref<GovernanceWindowDays>(7);
const overview = ref<PlatformGovernanceOverviewResponseDTO | null>(null);
const loading = ref(false);
const error = ref('');
const forbidden = ref(false);
const degraded = ref(false);
let loadVersion = 0;

function currentActorId(): string {
  const u = store.user as { userId?: string; id?: string; username?: string } | null;
  return u?.userId || u?.id || u?.username || '';
}

const healthMeta = computed(() =>
  overview.value
    ? resolveGovernanceHealthMeta(overview.value.healthLevel)
    : resolveGovernanceHealthMeta('HEALTHY'),
);

const highSeverityCount = computed(
  () =>
    (overview.value?.riskAlerts || []).filter(
      (a) => resolveGovernanceSeverityMeta(a.severity).severity === 'HIGH',
    ).length,
);

function navigateToTarget(rawRoute: string) {
  go(sanitizeGovernanceTargetRoute(rawRoute));
}

function applyUnauthenticatedState(message = '登录状态已失效，请重新登录后查看平台治理总览') {
  ++loadVersion;
  scope.begin();
  overview.value = null;
  loading.value = false;
  forbidden.value = true;
  degraded.value = true;
  error.value = message;
}

async function loadGovernance() {
  const stamp = ++loadVersion;
  const requestedDays = windowDays.value;
  const initialIdentityVersion = store.identityVersion;
  const actor = currentActorId();
  const req = scope.begin();

  if (preview) {
    overview.value = buildDemoGovernanceOverview(requestedDays);
    error.value = '';
    forbidden.value = false;
    degraded.value = false;
    loading.value = false;
    return;
  }

  if (!store.user) {
    applyUnauthenticatedState();
    return;
  }

  if (
    blockedUnauthorizedGuard &&
    blockedUnauthorizedGuard.identityVersion === initialIdentityVersion &&
    blockedUnauthorizedGuard.actor === actor
  ) {
    overview.value = null;
    loading.value = false;
    forbidden.value = true;
    degraded.value = true;
    error.value = blockedUnauthorizedGuard.message;
    return;
  }

  loading.value = true;
  error.value = '';
  forbidden.value = false;
  degraded.value = false;

  try {
    const raw = await api('/admin/governance/overview' + query({ days: requestedDays }), {
      signal: req.signal,
    });
    if (
      stamp !== loadVersion ||
      !req.current() ||
      windowDays.value !== requestedDays ||
      currentActorId() !== actor
    ) {
      return;
    }
    blockedUnauthorizedGuard = null;
    overview.value = normalizeGovernanceOverview(raw, requestedDays);
  } catch (err: unknown) {
    const e = err as { name?: string; code?: string; status?: number; message?: string };
    const isUnauthorized = e?.status === 401 || e?.code === 'A0004';
    if (
      isUnauthorized &&
      actor &&
      (store.identityVersion === initialIdentityVersion ||
        store.identityVersion === initialIdentityVersion + 1)
    ) {
      blockedUnauthorizedGuard = {
        identityVersion: store.identityVersion,
        actor,
        message: e?.message || '当前账号无权查看平台治理总览',
      };
    }
    if (
      stamp !== loadVersion ||
      e?.name === 'AbortError' ||
      e?.code === 'IDENTITY_CHANGED' ||
      (!isUnauthorized &&
        (!req.current() || windowDays.value !== requestedDays || currentActorId() !== actor))
    ) {
      return;
    }
    if (isUnauthorized || e?.status === 403 || e?.code === 'A0003' || e?.code === 'A0006') {
      overview.value = null;
      forbidden.value = true;
      degraded.value = true;
      error.value = e?.message || '当前账号无权查看平台治理总览';
    } else if (e?.status === 404 || e?.status === 501 || e?.code === 'G0001') {
      degraded.value = true;
      error.value = e?.message || '平台治理聚合服务暂未启用或不可用，请稍后重试';
    } else if (
      e?.code === 'NETWORK' ||
      e?.code === 'TIMEOUT' ||
      e?.status === 0 ||
      e?.status === 503
    ) {
      degraded.value = true;
      error.value = formatErrorWithTrace(
        err,
        e?.message || '网络连接异常或治理服务繁忙，请点击重试',
      );
    } else {
      error.value = formatErrorWithTrace(err, e?.message || '读取平台治理总览失败');
    }
  } finally {
    if (stamp === loadVersion) {
      loading.value = false;
    }
  }
}

watch(
  () => store.identityVersion,
  () => {
    if (
      blockedUnauthorizedGuard &&
      blockedUnauthorizedGuard.identityVersion !== store.identityVersion
    ) {
      blockedUnauthorizedGuard = null;
    }
    overview.value = null;
    error.value = '';
    forbidden.value = false;
    degraded.value = false;
    if (!preview && !store.user) {
      applyUnauthenticatedState();
      return;
    }
    void loadGovernance();
  },
);

watch(windowDays, () => {
  if (!preview && (!store.user || forbidden.value)) return;
  void loadGovernance();
});

onMounted(() => {
  void loadGovernance();
});

onUnmounted(() => {
  ++loadVersion;
});
</script>

<template>
  <div class="governance-overview-stack" aria-label="平台治理风险与运行总览看板">
    <section class="ops-card governance-panel">
      <div class="ops-card-header insights-header">
        <div class="telemetry-title-group">
          <h2>全站治理态势与跨域风险巡检</h2>
          <span v-if="overview?.generatedAt" class="governance-pill">
            生成时间 {{ dateTime(overview.generatedAt) }}
          </span>
        </div>
        <div class="ops-header-controls">
          <div class="filter-pills" role="group" aria-label="治理统计窗口切换">
            <button
              v-for="d in GOVERNANCE_WINDOWS"
              :key="d"
              type="button"
              :class="{ active: windowDays === d }"
              :disabled="loading || forbidden"
              @click="windowDays = d"
            >
              近{{ d }}天
            </button>
          </div>
          <button
            type="button"
            class="outline-button small"
            :disabled="loading || forbidden"
            @click="loadGovernance"
          >
            <Icon name="refresh" :size="14" />刷新治理
          </button>
        </div>
      </div>

      <div v-if="loading && !overview" class="admin-empty" role="status">
        正在汇总全站近{{ windowDays }}天商户、商品、售后与知识库治理态势…
      </div>

      <div
        v-else-if="error && !overview"
        class="governance-degraded"
        :class="{ 'is-warn': degraded && !forbidden }"
        role="alert"
      >
        <Icon :name="forbidden ? 'shield' : degraded ? 'info' : 'alert'" :size="18" />
        <div>
          <strong>{{
            forbidden
              ? '无权访问平台治理总览'
              : degraded
                ? '平台治理聚合快照暂不可用'
                : '读取平台治理总览失败'
          }}</strong>
          <p>{{ error }}</p>
        </div>
        <button
          v-if="!forbidden"
          type="button"
          class="outline-button small"
          :disabled="loading"
          @click="loadGovernance"
        >
          重试
        </button>
      </div>

      <template v-else-if="overview">
        <div v-if="error" class="governance-inline-warn" role="alert">
          <Icon name="alert" :size="15" />
          <span>最近一次刷新失败（{{ error }}），当前展示上一份治理快照</span>
          <button
            v-if="!forbidden"
            type="button"
            class="outline-button small"
            :disabled="loading"
            @click="loadGovernance"
          >
            重试
          </button>
        </div>

        <div class="insights-health-banner" :class="healthMeta.toneClass" role="status">
          <span class="insights-health-icon" aria-hidden="true">
            <Icon :name="healthMeta.icon" :size="20" />
          </span>
          <div class="insights-health-copy">
            <div class="insights-health-title-row">
              <strong>平台治理状态：{{ healthMeta.label }}</strong>
              <span class="insights-window-tag">近 {{ overview.windowDays }} 天观测窗口</span>
            </div>
            <p>{{ healthMeta.summary }}</p>
          </div>
        </div>

        <div class="obs-kpi-grid gov-kpi-grid">
          <article class="obs-kpi-card gov-kpi-card">
            <span>入驻商户规模</span>
            <strong>{{ overview.totalMerchants }}</strong>
            <small>
              正常营业 {{ overview.activeMerchants }} 家 · 暂停营业
              {{ overview.suspendedMerchants }} 家
            </small>
          </article>

          <article class="obs-kpi-card gov-kpi-card">
            <span>待审入驻申请</span>
            <strong :class="{ 'warn-text': overview.pendingApplications > 0 }">
              {{ overview.pendingApplications }}
            </strong>
            <small>待人工核验校内经营资质</small>
          </article>

          <article class="obs-kpi-card gov-kpi-card">
            <span>上架商品 / 总商品</span>
            <strong>{{ overview.publishedProducts }} / {{ overview.totalProducts }}</strong>
            <small>
              在售商品 {{ overview.publishedProducts }} 件 · 全站商品
              {{ overview.totalProducts }} 件
            </small>
          </article>

          <article class="obs-kpi-card gov-kpi-card">
            <span>待平台介入售后</span>
            <strong :class="{ 'red-text': overview.platformReviewAfterSales > 0 }">
              {{ overview.platformReviewAfterSales }}
            </strong>
            <small>未闭环售后工单共 {{ overview.openAfterSales }} 单</small>
          </article>

          <article class="obs-kpi-card gov-kpi-card">
            <span>知识库索引失败</span>
            <strong :class="{ 'red-text': overview.failedKnowledgeDocs > 0 }">
              {{ overview.failedKnowledgeDocs }}
            </strong>
            <small>
              索引失败 {{ overview.failedKnowledgeDocs }} 篇 · 进行中
              {{ overview.indexingKnowledgeDocs }} 篇
            </small>
          </article>

          <article class="obs-kpi-card gov-kpi-card">
            <span>风险预警汇总</span>
            <strong :class="{ 'red-text': highSeverityCount > 0 }">
              {{ overview.riskAlerts.length }}
            </strong>
            <small>
              高危项 {{ highSeverityCount }} 个 · 行动建议 {{ overview.actionHints.length }} 条
            </small>
          </article>
        </div>
      </template>
    </section>

    <template v-if="overview">
      <section class="ops-card governance-panel">
        <div class="ops-card-header">
          <div>
            <h2>风险预警优先级清单</h2>
            <span>共 {{ overview.riskAlerts.length }} 项活跃风险信号</span>
          </div>
          <div class="ops-header-controls">
            <button
              v-if="overview.platformReviewAfterSales > 0"
              type="button"
              class="outline-button small"
              @click="navigateToTarget('/admin/disputes')"
            >
              前往争议处理 ({{ overview.platformReviewAfterSales }})
            </button>
            <button
              v-if="overview.pendingApplications > 0"
              type="button"
              class="outline-button small"
              @click="navigateToTarget('/admin/applications')"
            >
              前往商户审核 ({{ overview.pendingApplications }})
            </button>
          </div>
        </div>

        <div v-if="overview.riskAlerts.length" class="gov-alert-list">
          <article
            v-for="alert in overview.riskAlerts"
            :key="alert.code + ':' + alert.targetRoute"
            class="gov-alert-item"
          >
            <div class="gov-alert-main">
              <div class="gov-alert-title-row">
                <span
                  class="status-tag"
                  :class="resolveGovernanceSeverityMeta(alert.severity).badgeClass"
                >
                  {{ resolveGovernanceSeverityMeta(alert.severity).label }}
                </span>
                <strong>{{ alert.title }}</strong>
                <span class="gov-alert-count">{{ alert.count }} 项</span>
                <code class="mono-chip muted">{{ alert.code }}</code>
              </div>
              <p>{{ alert.detail }}</p>
            </div>
            <button
              type="button"
              class="outline-button small gov-alert-action"
              @click="navigateToTarget(alert.targetRoute)"
            >
              前往处置 <Icon name="chevronRight" :size="13" />
            </button>
          </article>
        </div>
        <div v-else class="admin-empty">
          <Icon name="circleCheck" :size="20" />
          <span>当前统计窗口内未检出异常积压或风险预警</span>
        </div>
      </section>

      <section class="ops-card governance-panel">
        <div class="ops-card-header">
          <div>
            <h2>平台治理行动建议</h2>
            <span>共 {{ overview.actionHints.length }} 条处置指引</span>
          </div>
        </div>

        <ul v-if="overview.actionHints.length" class="insights-hint-list">
          <li v-for="(hint, idx) in overview.actionHints" :key="idx" class="insights-hint-item">
            <span class="insights-hint-bullet" aria-hidden="true">{{ idx + 1 }}</span>
            <span>{{ hint }}</span>
          </li>
        </ul>
        <div v-else class="admin-empty">
          <Icon name="circleCheck" :size="20" />
          <span>当前平台各项治理指标平稳，暂无额外处置建议</span>
        </div>
      </section>
    </template>
  </div>
</template>
